/**
 * Reading state (settings, chosen covers, current chapters, read marks) kept on this device and synced
 * with the Worker.
 *
 * Saved in localStorage and shared by every tab of the app:
 * - `snapshot`: the state last received from `GET /api/state`;
 * - `acked`: changes the server has accepted since that snapshot was fetched;
 * - `outbox`: changes made here that the server hasn't accepted yet, oldest first.
 * What the app shows is the snapshot with `acked` and then `outbox` applied on top. A change therefore
 * appears at once, survives a reload while offline, and stays visible after the server accepts it until a
 * fresh snapshot (which includes it) replaces it.
 *
 * Every write to the saved state happens while holding a short cross-tab Web Lock and re-reads the state
 * first, so tabs add to one shared outbox instead of overwriting each other's; other tabs pick the change
 * up from the `storage` event. A new change shows at once from memory while it waits for that lock. Network
 * requests never run under that lock. A second lock lets only one tab send at a time, always the oldest
 * change first. If a new change can't be saved (storage full or blocked), it stays in this tab's pending
 * list, which the view already shows, and every later save, sync, retry or wake tries again; it is sent
 * once it is saved. Accepted changes are compacted to the latest value per field, so the list stays
 * bounded. A change the server rejects as
 * malformed (400, 413, 422) is dropped; any other failure leaves it queued and retries with a growing delay.
 * Once the outbox is empty the store fetches the server state, which also brings in other devices' changes.
 *
 * Requests use `redirect: "manual"`. With an expired sign-in session, Cloudflare Access redirects API requests
 * to its sign-in page; that redirect (or a 401) is reported as an expired session, so the app offers "Sign in
 * again". The Worker's owner denial (a 403 with `{ "error": "forbidden" }`) records the sticky denial flag
 * (src/state/denial.ts); any other 403, such as the `cross_origin` check, is a plain failure. Either way the
 * change stays queued like any other failure. A network failure is reported as offline.
 *
 * While the account is denied, or the denial record is still unknown (`isBlocked`), nothing is sent or
 * pulled: `sync` checks before taking the send lock, and `drain` before every send and pull, so a denial seen
 * mid-drain stops it with the outbox intact. Syncing resumes once that clears. A 2xx clears the flag only if
 * no denial was recorded since that request was sent.
 *
 * The saved state belongs to one account: the one named by `scope`, the opaque id the Worker sends in the
 * `x-sync-scope` header (shared/sync.ts). Every request names that scope, and the Worker refuses one for
 * another account with 409 and names the signed-in account instead, so a change queued here is never applied
 * to anyone else's state. When a response names a different account (someone else signed in on this browser),
 * the saved copy and this tab's unsaved changes are discarded and syncing starts over for that account. State
 * saved before accounts were named has no `scope` and is the owner's; a browser with nothing saved yet has a
 * null scope, and adopts the first account named, keeping what was done meanwhile.
 *
 * Every push and pull has its own deadline (`SYNC_TIMEOUT_MS`) covering the response, the refusal check
 * (which reads a 403's body) and the body, so a stalled connection can't hold the send lock forever. A
 * timed-out push goes through the usual retry path with the outbox head kept as it is, mutation id included. The push may have been applied with only its
 * response lost; that is safe, because the Worker applies a mutation and records its id in one transaction
 * and answers a repeated id with success, so the retry is acknowledged without being applied twice.
 */
import { useSyncExternalStore } from "react";
import { z } from "zod";
import { CLIENT_VERSION_HEADER } from "@/shared/clientVersion.ts";
import { ChapterId, CoverKey, Slug } from "@/shared/schema.ts";
import {
  DEFAULT_SETTINGS,
  MAX_BATCH,
  ReadState,
  SYNC_PATH,
  SYNC_SCOPE_HEADER,
  SettingsPatch,
  SyncState,
  syncPaths,
  type Settings,
} from "@/shared/sync.ts";
import { DeadlineError, withDeadline } from "@/src/lib/deadline.ts";
import { API_HEADERS, refusalOf } from "@/src/lib/refusal.ts";
import { APP_VERSION } from "@/src/lib/version.ts";
import { holdForcedReloadWhile, requireUpdate } from "@/src/offline/updates.ts";
import { isNetworkFailure, reportAuthenticated, reportConnection } from "@/src/state/connection.ts";
import { getDenial, type DenialStamp } from "@/src/state/denial.ts";

/** When the change was made on this device (milliseconds); absent in older entries. */
const Stamp = z.number().optional();

const Mutation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("settings"), id: z.string(), at: Stamp, patch: SettingsPatch }),
  z.object({ kind: z.literal("cover"), id: z.string(), at: Stamp, slug: Slug, cover: CoverKey }),
  z.object({ kind: z.literal("current"), id: z.string(), at: Stamp, slug: Slug, chapter: ChapterId }),
  z.object({
    kind: z.literal("read"),
    id: z.string(),
    at: Stamp,
    slug: Slug,
    changes: z.array(z.object({ id: ChapterId, state: ReadState })),
  }),
]);
type Mutation = z.infer<typeof Mutation>;

const Saved = z.object({
  v: z.literal(1),
  /** The account this copy belongs to; absent in state saved before accounts were named (the owner's). */
  scope: z.string().nullable().optional(),
  snapshot: SyncState,
  acked: z.array(Mutation),
  outbox: z.array(Mutation),
});
type Saved = z.infer<typeof Saved>;

export interface View {
  settings: Settings;
  /** Chosen cover per novel slug. */
  covers: Readonly<Record<string, string>>;
  /** Current chapter id per novel slug. */
  current: Readonly<Record<string, string>>;
  /** Read marks per novel slug, then chapter id. Chapters never marked are absent. */
  read: Readonly<Record<string, Readonly<Record<string, ReadState>>>>;
}

const STORAGE_KEY = "novel-reader:sync";
/** The owner's scope id, for state saved before accounts were named. */
const OWNER_SCOPE = "owner";
/** Account switches allowed in one drain. */
const MAX_SWITCHES = 2;
const SEND_LOCK = "novel-reader:send";
const STATE_LOCK = "novel-reader:state";
/** How long one push or pull, body included, may take before it is retried later. */
export const SYNC_TIMEOUT_MS = 15_000;
const MIN_RETRY = 2_000;
const MAX_RETRY = 60_000;
/**
 * Changes older than this are dropped instead of sent, so a change queued on a device that was offline for
 * a long time doesn't overwrite what was done since. Replays are prevented separately: the server keeps
 * every applied mutation id and ignores a repeated one.
 */
const MAX_CHANGE_AGE = 30 * 24 * 60 * 60 * 1000;

const empty = (scope: string | null = null): Saved => ({
  v: 1,
  scope,
  snapshot: { settings: null, covers: [], current: [], read: [] },
  acked: [],
  outbox: [],
});

type SendResult = "ok" | "drop" | "retry" | "switched";

/** A sync response as classified inside its deadline. */
interface Answer {
  status: number;
  ok: boolean;
  refusal: Awaited<ReturnType<typeof refusalOf>>;
  /** The signed-in account, from the response's scope header; null when absent. */
  scope: string | null;
}
type KeyValueStorage = Pick<Storage, "getItem" | "setItem">;

export interface StoreOptions {
  fetch?: typeof fetch;
  /** Shared saved state; null keeps it in memory only. */
  storage?: KeyValueStorage | null;
  newId?: () => string;
  /** Runs `task` while holding the named cross-tab lock and returns its result. */
  withLock?: <T>(name: string, task: () => Promise<T>) => Promise<T>;
  /** Deadline for each push and pull; `SYNC_TIMEOUT_MS` by default. */
  timeoutMs?: number;
  /** Called when the Worker refuses this app version as too old; `requireUpdate` by default. */
  onUpdateRequired?: () => void;
}

function webLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && "locks" in navigator) return navigator.locks.request(name, task);
  return task();
}

export class SyncStore {
  private draining = false;
  /** Counts sync requests that arrived while one was already running. */
  private requestsWhileBusy = 0;
  private retryDelay = MIN_RETRY;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The state when there is no shared storage. */
  private memory: Saved = empty();
  /**
   * Changes made in this tab that aren't saved yet: waiting for the state lock, or kept after a failed save
   * until a save works. They are shown on top of the saved state.
   */
  private pending: Mutation[] = [];
  private view: View;
  private readonly listeners = new Set<() => void>();
  /** Chapters marked unread by hand during this session (`slug/id`); automatic read marks skip them. */
  private readonly keptUnread = new Set<string>();
  /** Account switches made in the current drain (`MAX_SWITCHES` at most). */
  private switches = 0;
  /** The account of the copy last shown here, so a switch made by another tab is noticed. */
  private shownScope: string | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly onUpdateRequired: () => void;
  /** Storage shared with other tabs, or null when there is none. */
  private readonly storage: KeyValueStorage | null;
  private readonly newId: () => string;
  private readonly withLock: <T>(name: string, task: () => Promise<T>) => Promise<T>;
  private readonly timeoutMs: number;

  constructor(options: StoreOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? SYNC_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.onUpdateRequired = options.onUpdateRequired ?? requireUpdate;
    if (!options.onUpdateRequired) holdForcedReloadWhile(() => this.hasUnsaved());
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.withLock = options.withLock ?? webLock;
    const saved = this.load();
    this.shownScope = SyncStore.scopeOf(saved);
    this.view = compute(saved, []);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getView = (): View => this.view;

  // -------------------------------------------------------------------------------------------------------
  // Changes

  setSettings(patch: SettingsPatch): void {
    if (!Object.keys(patch).length) return;
    this.queue({ kind: "settings", id: this.newId(), patch });
  }

  setCover(slug: string, cover: string): void {
    if (this.view.covers[slug] === cover) return;
    this.queue({ kind: "cover", id: this.newId(), slug, cover });
  }

  setCurrent(slug: string, chapter: string): void {
    if (this.view.current[slug] === chapter) return;
    this.queue({ kind: "current", id: this.newId(), slug, chapter });
  }

  /**
   * Marks chapters read or unread by hand. Every chapter is sent, even one that already shows that state
   * here: this device's view may be out of date, and the hand-made change should win.
   */
  setRead(slug: string, ids: readonly string[], state: ReadState): void {
    for (const id of ids) {
      if (state === "unread") this.keptUnread.add(`${slug}/${id}`);
      else this.keptUnread.delete(`${slug}/${id}`);
    }
    const batches: Mutation[] = [];
    for (let start = 0; start < ids.length; start += MAX_BATCH) {
      const changes = ids.slice(start, start + MAX_BATCH).map((id) => ({ id, state }));
      batches.push({ kind: "read", id: this.newId(), slug, changes });
    }
    if (batches.length) this.add(batches);
  }

  /** Marks a chapter read on reaching its end, unless it was marked unread by hand this session. */
  autoMarkRead(slug: string, id: string): void {
    if (this.keptUnread.has(`${slug}/${id}`) || this.view.read[slug]?.[id] === "read") return;
    this.queue({ kind: "read", id: this.newId(), slug, changes: [{ id, state: "read" }] });
  }

  private queue(mutation: Mutation): void {
    this.add([mutation]);
  }

  /** Shows changes at once, then saves them to the shared outbox under the state lock and syncs. */
  private add(mutations: Mutation[]): void {
    const now = Date.now();
    this.pending.push(...mutations.map((m) => ({ ...m, at: m.at ?? now })));
    this.refresh();
    void this.savePending().then(() => this.sync());
  }

  /**
   * Moves pending changes into the shared outbox under the state lock. If the save fails they stay pending,
   * in order and ahead of any changes made since, for the next attempt.
   */
  private savePending(): Promise<void> {
    return this.withLock(STATE_LOCK, () => {
      // Another tab may have switched the copy to a different account before this tab heard of it; refreshing
      // first drops the changes made for the previous account instead of queueing them on the new one.
      if (this.pending.length) this.refresh();
      const batch = this.pending;
      if (batch.length) {
        this.pending = [];
        if (
          !this.write((saved) => {
            saved.outbox.push(...batch);
          })
        ) {
          this.pending = [...batch, ...this.pending];
          this.refresh();
        }
      }
      return Promise.resolve();
    });
  }

  // -------------------------------------------------------------------------------------------------------
  // Saved state

  /** The account the saved copy belongs to: absent means the owner's, null means not known yet. */
  private static scopeOf(saved: Saved): string | null {
    return saved.scope === undefined ? OWNER_SCOPE : saved.scope;
  }

  private load(): Saved {
    if (!this.storage) return structuredClone(this.memory);
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return empty();
      const parsed = Saved.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : empty();
    } catch {
      // Unreadable saved state starts from empty; the server state replaces it on the next pull.
      return empty();
    }
  }

  /**
   * Re-reads the saved state, changes it and writes it back, then refreshes the view. Callers hold the
   * state lock, so no other tab writes in between. Returns false, changing nothing, when the state can't be
   * saved; callers decide whether to retry.
   */
  private write(change: (saved: Saved) => void): boolean {
    const saved = this.load();
    change(saved);
    if (this.storage) {
      try {
        this.storage.setItem(STORAGE_KEY, JSON.stringify(saved));
      } catch {
        console.warn("Couldn't save the reading state");
        return false;
      }
    } else this.memory = saved;
    this.refresh(saved);
    return true;
  }

  /** Runs `change` on the saved state while holding the state lock; false when it couldn't be saved. */
  private locked(change: (saved: Saved) => void): Promise<boolean> {
    return this.withLock(STATE_LOCK, () => Promise.resolve(this.write(change)));
  }

  /** Recomputes the view from the saved state (also called when another tab changed it). */
  refresh(saved: Saved = this.load()): void {
    // Another tab switched the copy to a different account: this tab's unsaved changes were made for the
    // previous one and are discarded, like that account's saved copy.
    const scope = SyncStore.scopeOf(saved);
    if (this.shownScope !== null && scope !== null && scope !== this.shownScope) this.forget();
    this.shownScope = scope;
    this.view = compute(saved, this.pending);
    for (const listener of this.listeners) listener();
  }

  /** Drops this tab's unsaved changes and session marks, which belong to the account no longer shown. */
  private forget(): void {
    if (this.pending.length) console.warn("Discarded unsaved changes of the previous account", this.pending);
    this.pending = [];
    this.keptUnread.clear();
  }

  /**
   * A response named `next` as the signed-in account while the saved copy is `asked`'s. A copy whose account
   * isn't known yet (nothing was saved before) is adopted with what was done meanwhile; another account's copy
   * is replaced by an empty one for `next`, and the next pull fills it. Changes are made under the state lock
   * against the copy as it is now, so a switch another tab already made isn't repeated.
   */
  private switchTo(next: string, asked: string | null): Promise<boolean> {
    return this.locked((saved) => {
      const current = SyncStore.scopeOf(saved);
      if (current === next || current !== asked) return;
      if (current === null) {
        saved.scope = next;
        return;
      }
      console.warn("Another account signed in; starting over with its reading state");
      this.forget();
      Object.assign(saved, empty(next));
    });
  }

  // -------------------------------------------------------------------------------------------------------
  // Sync

  /** Sends queued changes, then fetches the server state. Safe to call at any time. */
  async sync(): Promise<void> {
    // Changes a failed save left pending are saved first, whatever the network is doing, even while an
    // earlier sync is still waiting on a request.
    await this.savePending();
    const denial = getDenial();
    await denial.ready();
    // Denied, or the denial record unknown: nothing is sent and no retry is scheduled; `start` syncs again
    // once that clears.
    if (denial.isBlocked()) return;
    if (this.draining) {
      this.requestsWhileBusy += 1;
      return;
    }
    this.draining = true;
    const requestsBefore = this.requestsWhileBusy;
    this.clearRetry();
    let ok: boolean;
    try {
      ok = (await this.withLock(SEND_LOCK, () => this.drain())) && !this.pending.length;
    } finally {
      this.draining = false;
    }
    if (!ok) {
      if (!getDenial().isBlocked()) this.scheduleRetry();
      return;
    }
    this.retryDelay = MIN_RETRY;
    // Changes queued while the pull was in flight are sent straight away.
    if (this.requestsWhileBusy !== requestsBefore || this.load().outbox.length) void this.sync();
  }

  /** Sends the outbox oldest first, then pulls; false when something must be retried later. */
  private async drain(): Promise<boolean> {
    this.switches = 0;
    return this.drainFrom();
  }

  private async drainFrom(): Promise<boolean> {
    for (let head = this.load().outbox[0]; head; head = this.load().outbox[0]) {
      if (getDenial().isBlocked()) return false;
      const sent = head;
      const expired = sent.at !== undefined && Date.now() - sent.at > MAX_CHANGE_AGE;
      const result = expired ? "drop" : await this.send(sent);
      if (result === "retry") return false;
      // Another account is signed in: its copy (now empty) is synced from the start.
      if (result === "switched") continue;
      if (result === "drop") console.warn("Sync change rejected and dropped", sent);
      const recorded = await this.locked((saved) => {
        saved.outbox = saved.outbox.filter((m) => m.id !== sent.id);
        if (result === "ok") saved.acked = compact([...saved.acked, sent]);
      });
      // The change stays queued; resending it later is harmless because the server applies each id once.
      if (!recorded) return false;
    }
    // Accepted changes recorded before this request are in the state it returns.
    const included = new Set(this.load().acked.map((m) => m.id));
    if (getDenial().isBlocked()) return false;
    const asked = SyncStore.scopeOf(this.load());
    const state = await this.pull(asked);
    if (state === "switched") return this.drainFrom();
    if (!state) return false;
    // If this can't be saved the stored snapshot and acked list stay as they were, still consistent with
    // each other, and the next pull tries again.
    return this.locked((saved) => {
      // The copy switched account while the pull was out: its state isn't saved into the other copy.
      if (SyncStore.scopeOf(saved) !== asked) return;
      saved.snapshot = state;
      saved.acked = saved.acked.filter((m) => !included.has(m.id));
    });
  }

  private async send(m: Mutation): Promise<SendResult> {
    const [method, path, body] =
      m.kind === "settings"
        ? ["PATCH", syncPaths.settings, { mutationId: m.id, patch: m.patch }]
        : m.kind === "cover"
          ? ["PUT", syncPaths.cover(m.slug), { mutationId: m.id, cover: m.cover }]
          : m.kind === "current"
            ? ["PUT", syncPaths.current(m.slug), { mutationId: m.id, chapter: m.chapter }]
            : ["POST", syncPaths.read(m.slug), { mutationId: m.id, changes: m.changes }];
    const seen = getDenial().stamp();
    const asked = SyncStore.scopeOf(this.load());
    let answer: Answer;
    try {
      // The refusal check reads a 403's body, so it runs inside the deadline too: a body that stalls after
      // the headers fails the push like a stalled response, and can't hold the send lock. A successful push
      // is a 204 with no body to read.
      answer = await withDeadline(this.timeoutMs, undefined, async (signal) => {
        const response = await this.fetchImpl(path, {
          method,
          headers: { ...API_HEADERS, "content-type": "application/json", ...stateHeaders(asked) },
          body: JSON.stringify(body),
          credentials: "same-origin",
          redirect: "manual",
          signal,
        });
        return {
          status: response.status,
          ok: response.ok,
          refusal: await refusalOf(response),
          scope: response.headers.get(SYNC_SCOPE_HEADER),
        };
      });
    } catch (error) {
      if (isNetworkFailure(error) || error instanceof DeadlineError) reportConnection("offline");
      return "retry";
    }
    if (!this.report(answer, seen)) return "retry";
    if (this.outdated(answer)) return "retry";
    const switched = await this.switched(answer, asked);
    if (switched !== "no") return switched === "yes" ? "switched" : "retry";
    // Accepted only when the answer names the account the change was sent for.
    if (answer.ok) return answer.scope === asked ? "ok" : "retry";
    return [400, 413, 422].includes(answer.status) ? "drop" : "retry";
  }

  private async pull(asked: string | null): Promise<SyncState | "switched" | null> {
    const seen = getDenial().stamp();
    let answer: Answer & { body: unknown };
    try {
      // The refusal check and the body are both read inside the deadline, so a response whose body stalls
      // is retried as well.
      answer = await withDeadline(this.timeoutMs, undefined, async (signal) => {
        const response = await this.fetchImpl(SYNC_PATH, {
          headers: { ...API_HEADERS, accept: "application/json", ...stateHeaders(asked) },
          credentials: "same-origin",
          redirect: "manual",
          signal,
        });
        const refusal = await refusalOf(response);
        const body: unknown = refusal === null && response.ok ? await response.json() : undefined;
        return {
          status: response.status,
          ok: response.ok,
          refusal,
          body,
          scope: response.headers.get(SYNC_SCOPE_HEADER),
        };
      });
    } catch (error) {
      if (isNetworkFailure(error) || error instanceof DeadlineError) reportConnection("offline");
      return null;
    }
    if (!this.report(answer, seen)) return null;
    if (this.outdated(answer)) return null;
    const switched = await this.switched(answer, asked);
    if (switched !== "no") return switched === "yes" ? "switched" : null;
    if (!answer.ok || answer.scope !== asked) return null;
    const parsed = SyncState.safeParse(answer.body);
    if (parsed.success) return parsed.data;
    console.warn("Sync state failed its check", parsed.error.issues.slice(0, 5));
    return null;
  }

  /**
   * Reports how the server answered; false when the request was refused (an expired session, the owner
   * denial, which latches the denial flag, or another 403). `seen` is what the page knew about denials when
   * the request was sent, so its success clears the flag only if nothing about denials changed meanwhile.
   * Both change the flag synchronously; their database writes run on their own and aren't waited for, so a
   * slow or failing database can't hold the send lock.
   */
  private report(answer: Answer, seen: DenialStamp): boolean {
    if (answer.refusal === "session") {
      reportConnection("session");
      return false;
    }
    if (answer.refusal === "denied") {
      void getDenial().reportDenied();
      return false;
    }
    reportConnection("online");
    // Another 403, or one whose body couldn't be read: the change stays queued and is retried.
    if (answer.refusal === "refused" || answer.refusal === "unreadable") return false;
    if (answer.ok) {
      // A 2xx comes only after the Worker checked the Access token: the sign-in works.
      reportAuthenticated();
      void getDenial().confirmAuthorised(seen);
    }
    return true;
  }

  /**
   * Whether the Worker refused this app version as too old (426). The change stays queued; the update hook
   * switches to the current build, which sends it again after the reload. A reload would lose changes that
   * exist only in this page, so the hook waits until they are saved; the next refusal after that asks again.
   */
  private outdated(answer: Answer): boolean {
    if (answer.status !== 426) return false;
    if (!this.hasUnsaved()) this.onUpdateRequired();
    return true;
  }

  /** Whether changes exist only in this page: pending after a failed save, or queued without storage. */
  private hasUnsaved(): boolean {
    return this.pending.length > 0 || (!this.storage && this.memory.outbox.length > 0);
  }

  /**
   * Whether the answer names another account than the copy's (a 409 refusal names the signed-in one); if so
   * the copy is switched to it (`switchTo`).
   */
  private async switched(answer: Answer, asked: string | null): Promise<"no" | "yes" | "failed"> {
    if (!answer.scope || answer.scope === asked || !(answer.ok || answer.status === 409)) return "no";
    // The switch is limited per drain, so a browser whose sign-in keeps changing can't keep it busy.
    if (++this.switches > MAX_SWITCHES) return "failed";
    return (await this.switchTo(answer.scope, asked)) ? "yes" : "failed";
  }

  private scheduleRetry(): void {
    this.clearRetry();
    this.retryTimer = setTimeout(() => void this.sync(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /**
   * Drains the existing outbox now instead of at the next scheduled retry, starting the retry delay over; used
   * once the sign-in session has been renewed. Nothing new is queued, and the usual denial and single-drain
   * checks in `sync` still apply.
   */
  wake(): Promise<void> {
    this.retryDelay = MIN_RETRY;
    return this.sync();
  }

  /**
   * Syncs now and again whenever the page becomes visible or the device comes back online, and follows
   * changes other tabs make to the saved state.
   */
  start(): () => void {
    const wake = () => {
      if (document.visibilityState === "visible") {
        this.retryDelay = MIN_RETRY;
        void this.sync();
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY || e.key === null) this.refresh();
    };
    // Syncing paused while denied (or while the denial record is unknown) resumes once that clears.
    const denial = getDenial();
    let wasBlocked = denial.isBlocked();
    const onDenial = () => {
      const blocked = denial.isBlocked();
      if (wasBlocked && !blocked) {
        this.retryDelay = MIN_RETRY;
        void this.sync();
      }
      wasBlocked = blocked;
    };
    const unsubscribe = denial.subscribe(onDenial);
    document.addEventListener("visibilitychange", wake);
    addEventListener("online", wake);
    addEventListener("storage", onStorage);
    void this.sync();
    return () => {
      document.removeEventListener("visibilitychange", wake);
      removeEventListener("online", wake);
      removeEventListener("storage", onStorage);
      unsubscribe();
      this.clearRetry();
    };
  }
}

/** Settings with the patch's fields applied; fields the patch leaves out keep their value. */
export function applyPatch(settings: Settings, patch: SettingsPatch): Settings {
  const next = { ...settings };
  for (const [key, value] of Object.entries(patch) as [
    keyof Settings,
    Settings[keyof Settings] | undefined,
  ][])
    if (value !== undefined) Object.assign(next, { [key]: value });
  return next;
}

/**
 * Accepted changes reduced to their combined effect: one settings patch, the latest cover and current
 * chapter per novel, and one read-mark change per novel with the latest state per chapter. The id kept for
 * each is the newest contributing change's, so a pull clears it only once it includes all of them.
 */
export function compact(acked: readonly Mutation[]): Mutation[] {
  let settingsId: string | null = null;
  let settingsPatch: SettingsPatch = {};
  const singles = new Map<string, Mutation>();
  const reads = new Map<string, { id: string; marks: Map<string, ReadState> }>();
  for (const m of acked) {
    if (m.kind === "settings") {
      settingsId = m.id;
      settingsPatch = { ...settingsPatch, ...m.patch };
    } else if (m.kind === "cover" || m.kind === "current") singles.set(`${m.kind}/${m.slug}`, m);
    else {
      const entry = reads.get(m.slug) ?? { id: m.id, marks: new Map<string, ReadState>() };
      entry.id = m.id;
      for (const change of m.changes) {
        entry.marks.delete(change.id);
        entry.marks.set(change.id, change.state);
      }
      reads.set(m.slug, entry);
    }
  }
  return [
    ...(settingsId ? [{ kind: "settings" as const, id: settingsId, patch: settingsPatch }] : []),
    ...singles.values(),
    ...[...reads].map(([slug, entry]): Mutation => ({
      kind: "read",
      id: entry.id,
      slug,
      changes: [...entry.marks].map(([id, state]) => ({ id, state })),
    })),
  ];
}

/** The scope header naming the copy's account; none while it isn't known (the Worker answers 409 naming it). */
/** Headers every state request carries: the app version, and the account the saved copy belongs to once known. */
function stateHeaders(scope: string | null): Record<string, string> {
  return { [CLIENT_VERSION_HEADER]: APP_VERSION, ...(scope === null ? {} : { [SYNC_SCOPE_HEADER]: scope }) };
}

function compute(saved: Saved, pending: readonly Mutation[]): View {
  const s = saved.snapshot;
  let settings: Settings = s.settings?.value ?? DEFAULT_SETTINGS;
  const covers: Record<string, string> = {};
  const current: Record<string, string> = {};
  const read: Record<string, Record<string, ReadState>> = {};
  for (const c of s.covers) covers[c.slug] = c.cover;
  for (const c of s.current) current[c.slug] = c.chapter;
  for (const r of s.read) (read[r.slug] ??= {})[r.id] = r.state;
  for (const m of [...saved.acked, ...saved.outbox, ...pending]) {
    if (m.kind === "settings") settings = applyPatch(settings, m.patch);
    else if (m.kind === "cover") covers[m.slug] = m.cover;
    else if (m.kind === "current") current[m.slug] = m.chapter;
    else for (const change of m.changes) (read[m.slug] ??= {})[change.id] = change.state;
  }
  return { settings, covers, current, read };
}

/**
 * localStorage, shared by all tabs, when Web Locks can serialize their writes. Without Web Locks, each tab
 * keeps its own state in sessionStorage instead (it still survives a reload of that tab), because unlocked
 * tabs writing one shared record could replace each other's newer state.
 */
function defaultStorage(): Storage | null {
  try {
    const locks = typeof navigator !== "undefined" && "locks" in navigator;
    if (locks) return typeof localStorage === "undefined" ? null : localStorage;
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export const store = new SyncStore();

/** The current reading state, re-rendering when it changes. */
export function useView(): View {
  return useSyncExternalStore(store.subscribe, store.getView);
}
