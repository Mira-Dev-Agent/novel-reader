/**
 * Reading state (settings, chosen covers, current chapters, read marks) kept on this device and synced
 * with the Worker.
 *
 * Saved in localStorage and shared by every tab of the app:
 * - `snapshot`: the state last received from `GET /api/sync`;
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
 * Reading state is per account. The Worker names the signed-in account's state with an opaque scope id (the
 * `x-sync-scope` header, shared/sync.ts) and the saved state above is kept per scope: the owner's under
 * `novel-reader:sync` (where it always was), any other account's under `novel-reader:sync:<scope>`. The scope
 * in use is saved too (`novel-reader:sync-scope`), shared by every tab. Each request sends the scope it
 * expects; the Worker refuses a mismatch with 409 and names the signed-in scope, and the store then switches
 * to that scope's saved state, leaving the other account's snapshot and queued changes untouched for when it
 * signs in again. Every change carries the scope it was queued for and goes to `/api/state`, which a Worker
 * older than per-account state doesn't serve, so a queue saved for one account is never applied for another.
 * A push counts as accepted only when the answer names the same scope.
 *
 * Nothing saved is shown, and no change is saved, until the account is known: on start (and again before
 * sending after a sign-in renewal) the store asks `/api/me`, whose scope header names the signed-in account.
 * Changes made meanwhile are shown from memory and saved once it answers. Only when it can't be reached
 * (offline) or the sign-in expired does the store use the last account confirmed on this browser, so offline
 * reading keeps working, and it checks again before it sends anything. A server that answers without naming
 * the account (an error, or an older Worker) leaves the account unknown until a later check or sync response
 * names it, because the person signed in now may not be the one last confirmed. Saves and pulls address the scope their request was
 * for, so another tab switching accounts mid-request can't write one account's result into another's copy.
 *
 * Every push and pull has its own deadline (`SYNC_TIMEOUT_MS`) covering the response, the refusal check
 * (which reads a 403's body) and the body, so a stalled connection can't hold the send lock forever. A
 * timed-out push goes through the usual retry path with the outbox head kept as it is, mutation id included. The push may have been applied with only its
 * response lost; that is safe, because the Worker applies a mutation and records its id in one transaction
 * and answers a repeated id with success, so the retry is acknowledged without being applied twice.
 */
import { useSyncExternalStore } from "react";
import { z } from "zod";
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
import { isNetworkFailure, reportAuthenticated, reportConnection } from "@/src/state/connection.ts";
import { PROBE_PATH, getDenial, type DenialStamp } from "@/src/state/denial.ts";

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
  snapshot: SyncState,
  acked: z.array(Mutation),
  outbox: z.array(Mutation),
});
type Saved = z.infer<typeof Saved>;

export interface View {
  /** Whether the account is known; until then the view holds only this tab's unsaved changes. */
  settled: boolean;
  settings: Settings;
  /** Chosen cover per novel slug. */
  covers: Readonly<Record<string, string>>;
  /** Current chapter id per novel slug. */
  current: Readonly<Record<string, string>>;
  /** Read marks per novel slug, then chapter id. Chapters never marked are absent. */
  read: Readonly<Record<string, Readonly<Record<string, ReadState>>>>;
}

const STORAGE_KEY = "novel-reader:sync";
/** The scope id of the account whose state is shown and synced. */
const SCOPE_KEY = "novel-reader:sync-scope";
/** The owner's scope id; its state keeps the original storage key. */
const OWNER_SCOPE = "owner";
/** Scope switches allowed in one drain, so two accounts' tabs fighting over one browser can't loop. */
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

const empty = (): Saved => ({
  v: 1,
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
  /** The signed-in account's scope, from the response header; null when absent. */
  scope: string | null;
}
type KeyValueStorage = Pick<Storage, "getItem" | "setItem">;

/** A change made in this tab and not saved yet (see `SyncStore.pending`). */
interface Pending {
  m: Mutation;
  /** The account the change is for; null while the account isn't known. */
  scope: string | null;
  /** The generation it was made in. */
  generation: number;
  /**
   * Bound to the shown account when it was made, but not yet checked against the shared saved scope under
   * the state lock (`savePending`), so the binding is only provisional until then.
   */
  provisional?: boolean;
  /**
   * The id of the shared saved scope record (null when there was none) when the change was made, after
   * catching up with it. `savePending` keeps a provisional binding only if the record is still the same:
   * otherwise another tab confirmed an account in between and whose change it was can't be told.
   */
  seen?: string | null;
}

/**
 * The shared saved scope: the account plus an id unique to each write, so a tab can tell that another tab
 * confirmed an account since it last looked even when the account is the same as before (a switch away and
 * back). It is only written while holding the state lock, by a tab that has just re-read it (`catchUp`).
 */
interface ScopeRecord {
  scope: string;
  id: string;
}

export interface StoreOptions {
  fetch?: typeof fetch;
  /** Shared saved state; null keeps it in memory only. */
  storage?: KeyValueStorage | null;
  newId?: () => string;
  /** Runs `task` while holding the named cross-tab lock and returns its result. */
  withLock?: <T>(name: string, task: () => Promise<T>) => Promise<T>;
  /** Deadline for each push and pull; `SYNC_TIMEOUT_MS` by default. */
  timeoutMs?: number;
  /**
   * The signed-in account's scope, null when it can't be told, or a failure for the store to report (only
   * if the answer is still current); asks `/api/me` by default. Only an "offline" or "session" failure lets
   * the store fall back to the last confirmed account (`mayAssume`).
   */
  identify?: () => Promise<Identity>;
}

/** An account check's outcome: a scope, nothing known, or a failure to report like a sync request's. */
export type Identity = string | null | { failure: "session" | "denied" | "offline" | "online" };

/**
 * Whether an account check that named no account still lets the store show the last account confirmed on
 * this browser: only when the server couldn't be reached or the sign-in expired. In both cases nobody newer
 * can have been confirmed through this browser, and offline reading must keep working. A server that was
 * reached but named no account (an error status, or an answer without the scope header), and an unexplained
 * failure, give no grounds to assume who is signed in, so the account stays unknown.
 */
function mayAssume(identity: Identity): boolean {
  return (
    identity !== null &&
    typeof identity === "object" &&
    (identity.failure === "offline" || identity.failure === "session")
  );
}

/**
 * Asks `/api/me` for the signed-in account's scope. Otherwise it returns what went wrong (offline, an expired
 * sign-in, a denial, or an answer that names no scope, as from a Worker that doesn't name scopes), which the
 * store reports only if the check is still current.
 */
async function identifyScope(): Promise<Identity> {
  try {
    const answer = await withDeadline(SYNC_TIMEOUT_MS, undefined, async (signal) => {
      const response = await fetch(PROBE_PATH, {
        headers: { accept: "application/json" },
        credentials: "same-origin",
        redirect: "manual",
        cache: "no-store",
        signal,
      });
      const refusal = await refusalOf(response);
      return { refusal, ok: response.status === 200, scope: response.headers.get(SYNC_SCOPE_HEADER) };
    });
    if (answer.refusal === "session" || answer.refusal === "denied") return { failure: answer.refusal };
    if (answer.ok && answer.refusal === null && answer.scope) return answer.scope;
    return { failure: "online" };
  } catch (error) {
    return isNetworkFailure(error) || error instanceof DeadlineError ? { failure: "offline" } : null;
  }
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
  /** The state per scope when there is no shared storage. */
  private readonly memory = new Map<string, Saved>();
  /** The scope whose state is shown and synced; see the file comment. */
  private scope: string;
  /**
   * The shared saved scope record as this tab last saw or wrote it. A different record in storage means
   * another tab confirmed an account (or removed the record) since; `catchUp` acts on that before any answer
   * is used, because the storage event announcing it may arrive only after an answer this tab is handling.
   */
  private knownStored: ScopeRecord | null;
  /** Whether the scope to show is settled (confirmed, or the last confirmed one when that can't be asked). */
  private resolved = false;
  /** Whether the scope must be asked again before anything is sent. */
  private needsCheck = true;
  /** Scope switches left in the current drain; negative once a refusal came after it ran out. */
  private switchBudget = MAX_SWITCHES;
  /** The `/api/me` check running now, shared by callers. */
  private identifying: Promise<void> | null = null;
  private readonly identify: () => Promise<Identity>;
  /**
   * Changes made in this tab that aren't saved yet: waiting for the state lock, or kept after a failed save
   * until a save works. Each carries the scope it was made under, or null when it was made while the account
   * wasn't known (it is bound to the account once that is known, or dropped if the sign-in changes first). Those for the shown scope, and unbound
   * ones, are shown on top of the saved state.
   */
  private pending: Pending[] = [];
  /**
   * Counts identity transitions: sign-in renewals (`wake`) and account switches seen from another tab
   * (`follow`). Checks and requests started before the latest one belong to an earlier sign-in, so their
   * answers and failures are ignored. Unbound changes (scope null) belong to the generation they were made
   * in and are dropped when it ends (`supersede`), because nothing can tell whose they were.
   */
  private generation = 0;
  /**
   * Orders every account check, push and pull by when it was sent. `confirmedAt` is the order of the request
   * whose answer last confirmed the account. An answer to a request sent before that one was sent with what
   * may be an earlier sign-in's cookie, so it can't confirm, switch or report anything; a later request's
   * answer always can, even if an earlier one arrived after it was sent.
   */
  private order = 0;
  private confirmedAt = -1;
  /**
   * The order of the request whose connection or session outcome was last reported. An outcome of a
   * request sent before that one is older news, so it isn't published over the newer one; for example an
   * older pull's success can't clear an expired session a later check found.
   */
  private reportedAt = -1;
  /** After a renewal, until a response names the signed-in account: nothing saved is shown or bound. */
  private renewing = false;
  private view: View;
  private readonly listeners = new Set<() => void>();
  /**
   * Chapters marked unread by hand during this session (`slug/id`), each with the id of its unread change
   * and, once that change is saved, the account it was saved for. A mark protects the chapter from automatic
   * read marks only for the account its change belongs to (`protects`): while the change is pending its
   * binding is read from the pending entry, so the mark follows it through confirmation, and it is removed
   * when the change is dropped.
   */
  private readonly keptUnread = new Map<string, { id: string; scope: string | null }>();
  /** Automatic read marks asked for while the account wasn't known; decided once it is (`runDeferred`). */
  private readonly deferredAuto = new Set<string>();
  private readonly fetchImpl: typeof fetch;
  /** Storage shared with other tabs, or null when there is none. */
  private readonly storage: KeyValueStorage | null;
  private readonly newId: () => string;
  private readonly withLock: <T>(name: string, task: () => Promise<T>) => Promise<T>;
  private readonly timeoutMs: number;

  constructor(options: StoreOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? SYNC_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.withLock = options.withLock ?? webLock;
    this.identify = options.identify ?? identifyScope;
    this.knownStored = this.storedRecord();
    this.scope = this.knownStored?.scope ?? OWNER_SCOPE;
    // Nothing saved is shown until the account is known (`resolve`).
    this.view = { ...compute(empty(), []), settled: false };
  }

  /** Settles once the account whose saved state to show is known (see the file comment). */
  ready(): Promise<void> {
    return this.resolve();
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
    this.catchUp();
    this.queue({ kind: "settings", id: this.newId(), patch });
  }

  setCover(slug: string, cover: string): void {
    // Another tab's saved confirmation is followed first, so the checks below look at the right account.
    this.catchUp();
    if (this.view.covers[slug] === cover) return;
    this.queue({ kind: "cover", id: this.newId(), slug, cover });
  }

  setCurrent(slug: string, chapter: string): void {
    // Another tab's saved confirmation is followed first, so the checks below look at the right account.
    this.catchUp();
    if (this.view.current[slug] === chapter) return;
    this.queue({ kind: "current", id: this.newId(), slug, chapter });
  }

  /**
   * Marks chapters read or unread by hand. Every chapter is sent, even one that already shows that state
   * here: this device's view may be out of date, and the hand-made change should win.
   */
  setRead(slug: string, ids: readonly string[], state: ReadState): void {
    // Another tab's saved confirmation is followed first, so the change is bound to the right account.
    this.catchUp();
    const batches: Mutation[] = [];
    for (let start = 0; start < ids.length; start += MAX_BATCH) {
      const chunk = ids.slice(start, start + MAX_BATCH);
      const batch: Mutation = {
        kind: "read",
        id: this.newId(),
        slug,
        changes: chunk.map((id) => ({ id, state })),
      };
      batches.push(batch);
      for (const id of chunk) {
        if (state === "unread") this.keptUnread.set(`${slug}/${id}`, { id: batch.id, scope: null });
        else this.keptUnread.delete(`${slug}/${id}`);
      }
    }
    if (batches.length) this.add(batches);
  }

  /** Marks a chapter read on reaching its end, unless it was marked unread by hand this session. */
  autoMarkRead(slug: string, id: string): void {
    // Another tab's saved confirmation is followed first, so the checks below look at the right account.
    this.catchUp();
    // Whose hand-made marks apply depends on the account, so the decision waits until it is known.
    if (!this.resolved) {
      this.deferredAuto.add(`${slug}/${id}`);
      return;
    }
    if (this.protects(`${slug}/${id}`) || this.view.read[slug]?.[id] === "read") return;
    this.queue({ kind: "read", id: this.newId(), slug, changes: [{ id, state: "read" }] });
  }

  private queue(mutation: Mutation): void {
    this.add([mutation]);
  }

  /** Shows changes at once, then saves them to the shared outbox under the state lock and syncs. */
  private add(mutations: Mutation[]): void {
    const now = Date.now();
    // The calling change method has already caught up with the saved scope record (once, so its own checks
    // and this binding use the same record); the change is bound to that account and remembers the record.
    const scope = this.resolved ? this.scope : null;
    const generation = this.generation;
    const seen = this.knownStored?.id ?? null;
    this.pending.push(
      ...mutations.map((m) => ({
        m: { ...m, at: m.at ?? now },
        scope,
        generation,
        provisional: scope !== null,
        seen,
      })),
    );
    this.refresh();
    void this.savePending().then(() => this.sync());
  }

  /**
   * Moves pending changes into the shared outbox under the state lock. If the save fails they stay pending,
   * in order and ahead of any changes made since, for the next attempt.
   */
  private savePending(): Promise<void> {
    return this.withLock(STATE_LOCK, () => {
      // Another tab's confirmation not yet seen here is followed first, and provisional changes are checked
      // against the record below.
      this.catchUp();
      // Read inside the lock: each change goes to the scope it was made under; an unbound one is bound to
      // the shown scope only if the account is known by now, otherwise it waits (it is bound by `confirm`, or
      // dropped by `supersede` if the generation ends first).
      const failed: typeof this.pending = [];
      const waiting: typeof this.pending = [];
      const byScope = new Map<string, Mutation[]>();
      const seenNow = this.knownStored?.id ?? null;
      const ambiguous: typeof this.pending = [];
      for (const entry of this.pending) {
        // A provisional binding stands only if the saved scope record is the one seen when the change was
        // made; if another tab wrote it since (even naming the same account again, after a switch away and
        // back), the change may have been made under another account and is dropped.
        if (entry.provisional && this.storage && entry.seen !== seenNow) {
          ambiguous.push(entry);
          continue;
        }
        // Checked against the saved scope above: the binding is final from here on.
        entry.provisional = false;
        // Unbound changes are bound by `confirm`; only an assumed (never renewed) start binds them here.
        const scope =
          entry.scope ??
          (this.resolved && !this.renewing && entry.generation === this.generation ? this.scope : null);
        if (scope === null) waiting.push(entry);
        else byScope.set(scope, [...(byScope.get(scope) ?? []), entry.m]);
      }
      if (ambiguous.length) {
        console.warn(
          "Dropped changes made while another tab was switching accounts",
          ambiguous.map((p) => p.m),
        );
        this.forgetMarks(new Set(ambiguous.map((p) => p.m.id)));
        this.refresh();
      }
      this.pending = [];
      for (const [scope, batch] of byScope)
        if (
          !this.write((saved) => {
            saved.outbox.push(...batch);
          }, scope)
        )
          failed.push(...batch.map((m) => ({ m, scope, generation: this.generation })));
        else this.savedMarks(new Set(batch.map((m) => m.id)), scope);
      this.pending = [...failed, ...waiting, ...this.pending];
      if (failed.length) this.refresh();
      return Promise.resolve();
    });
  }

  // -------------------------------------------------------------------------------------------------------
  // Saved state

  /** The storage key of the current scope's saved state. */
  private storageKey(): string {
    return this.keyFor(this.scope);
  }

  private keyFor(scope: string): string {
    return scope === OWNER_SCOPE ? STORAGE_KEY : `${STORAGE_KEY}:${scope}`;
  }

  /**
   * The scope record saved by this or another tab, or null when none is saved or it can't be read. A bare
   * scope id (the form written before records had ids) reads as that scope with a fixed id.
   */
  private storedRecord(): ScopeRecord | null {
    let raw: string | null | undefined;
    try {
      raw = this.storage?.getItem(SCOPE_KEY);
    } catch {
      return null;
    }
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "scope" in parsed &&
        "id" in parsed &&
        typeof parsed.scope === "string" &&
        typeof parsed.id === "string" &&
        parsed.scope
      )
        return { scope: parsed.scope, id: parsed.id };
    } catch {
      // Not JSON: a bare scope id.
    }
    return { scope: raw, id: "" };
  }

  /**
   * Shows and syncs `next`'s saved state from now on, and saves it as the scope for every tab.
   */
  private switchScope(next: string): void {
    // Called only from `confirm`, inside the state lock right after `catchUp` found the saved record
    // unchanged, so `knownStored` is what storage holds and no other tab writes before this does. The record
    // is written whenever it doesn't name `next`: on a switch, when it was removed, and when an earlier
    // write failed (storage full), so a later start (offline included) shows this account.
    if (this.storage && this.knownStored?.scope !== next) {
      const record = { scope: next, id: this.newId() };
      try {
        this.storage.setItem(SCOPE_KEY, JSON.stringify(record));
        // Provisional changes for `next` made under the record this write replaces were made under this
        // account, and no other tab wrote in between (the lock is held), so they now count as made under
        // the new record and aren't dropped as ambiguous.
        const replaced = this.knownStored?.id ?? null;
        for (const entry of this.pending)
          if (entry.provisional && entry.scope === next && entry.seen === replaced) entry.seen = record.id;
        this.knownStored = record;
      } catch {
        // Written again at the next confirmation.
      }
    }
    if (next === this.scope) return;
    // Unsaved changes keep the scope they were made under and are saved there, not for this account.
    this.scope = next;
    this.refresh();
  }

  /**
   * Settles which account's saved state to show (see the file comment). A confirmed answer switches to that
   * account, keeping changes made before it answered (they were made by the signed-in person); otherwise the
   * last confirmed account is used and asked again before the next send.
   */
  private resolve(): Promise<void> {
    if (this.resolved && !this.needsCheck) return Promise.resolve();
    if (this.identifying) return this.identifying;
    const generation = this.generation;
    const order = ++this.order;
    const check: Promise<void> = this.identify()
      .then((identity) =>
        this.underStateLock(() => {
          this.identified(identity, generation, order);
        }),
      )
      .finally(() => {
        if (this.identifying === check) this.identifying = null;
      });
    this.identifying = check;
    return check;
  }

  /**
   * Runs `task` holding the state lock, the lock every write of the saved scope record takes. Answers are
   * handled inside it, so re-reading the record (`catchUp`), deciding and writing it can't interleave with
   * another tab's confirmation. `task` must not take the state lock itself.
   */
  private underStateLock<T>(task: () => T): Promise<T> {
    return this.withLock(STATE_LOCK, () => Promise.resolve(task()));
  }

  /**
   * Whether this browser has confirmed an account before: a saved scope record, or the owner's saved state
   * from before records existed. Without either there is no last confirmed account to fall back to, and
   * assuming the owner's default scope would bind whoever is using the browser to the owner's state.
   */
  private confirmedBefore(): boolean {
    if (this.knownStored !== null) return true;
    try {
      return Boolean(this.storage?.getItem(STORAGE_KEY));
    } catch {
      return false;
    }
  }

  /** Handles an account check's answer (inside the state lock). */
  private identified(identity: Identity, generation: number, order: number): void {
    // A check started before a renewal, or sent before the request whose answer last confirmed the
    // account, says nothing about the account signed in now.
    // Another tab's confirmation not yet seen here starts a new generation first (`catchUp`).
    this.catchUp();
    if (generation !== this.generation || order < this.confirmedAt) return;
    const scope = typeof identity === "string" ? identity : null;
    // Any answer is the newest news so far unless a later request's outcome was already reported; a named
    // account is recorded as reported too, so an older failure can't be published over it afterwards.
    // A denial is always recorded: it is a sticky refusal with its own ordering (the denial stamp), and a
    // newer connection report (such as offline) says nothing against it.
    const failure = identity !== null && typeof identity === "object" ? identity.failure : null;
    if (failure === "denied") void getDenial().reportDenied();
    else if (identity !== null && this.reportable(order) && failure !== null) reportConnection(failure);
    if (scope) this.confirm(scope, order);
    // Without an answer the last confirmed account is assumed at start, only when the server couldn't be
    // reached or the sign-in expired (`mayAssume`), and never after a renewal.
    else if (!this.renewing && mayAssume(identity) && this.confirmedBefore()) {
      this.resolved = true;
      queueMicrotask(() => {
        this.runDeferred();
      });
    }
    this.refresh();
  }

  /**
   * The answer to request `order` named the signed-in account: show and bind to it from now on. Checks and
   * requests sent before that request can no longer confirm anything (`confirmedAt`); those sent after it
   * still can, so a newer sign-in's answer is never discarded because an older one arrived first.
   */
  // Runs inside the state lock (answers are handled under it), so its write of the saved scope record can't
  // interleave with another tab's.
  private confirm(scope: string, order: number): void {
    // Changes made in this generation while the account wasn't known are this account's, bound at once so a
    // later switch can't carry them elsewhere. (Unbound changes of earlier generations were already dropped.)
    for (const entry of this.pending)
      if (entry.scope === null && entry.generation === this.generation) entry.scope = scope;
    this.confirmedAt = Math.max(this.confirmedAt, order);
    this.switchScope(scope);
    this.needsCheck = false;
    this.renewing = false;
    this.resolved = true;
    this.refresh();
    // Run after the answer's handling (and outside the state lock) once the account is known.
    queueMicrotask(() => {
      this.runDeferred();
    });
  }

  /**
   * A push or pull answer named the scope it was sent for. While the account still needs checking this
   * confirms it. Once it is settled on that same scope the answer only records its order, so an account
   * check sent earlier can't switch the account afterwards; nothing is written to the shared scope (another
   * tab may have confirmed a newer account there) and the view isn't recomputed.
   */
  private observe(scope: string, order: number): void {
    // Also confirmed when the saved scope record doesn't name the account (an earlier write failed), so an
    // ordinary sync repairs it; `confirm` writes it again.
    if (
      this.needsCheck ||
      !this.resolved ||
      scope !== this.scope ||
      (this.storage !== null && this.knownStored?.scope !== scope)
    )
      this.confirm(scope, order);
    else this.confirmedAt = Math.max(this.confirmedAt, order);
  }

  private load(scope = this.scope): Saved {
    if (!this.storage) return structuredClone(this.memory.get(scope) ?? empty());
    try {
      const raw = this.storage.getItem(this.keyFor(scope));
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
  private write(change: (saved: Saved) => void, scope = this.scope): boolean {
    const saved = this.load(scope);
    change(saved);
    if (this.storage) {
      try {
        this.storage.setItem(this.keyFor(scope), JSON.stringify(saved));
      } catch {
        console.warn("Couldn't save the reading state");
        return false;
      }
    } else this.memory.set(scope, saved);
    // A write for a scope no longer shown (another tab switched meanwhile) doesn't touch the view.
    if (scope === this.scope) this.refresh(saved);
    return true;
  }

  /**
   * Runs `change` on `scope`'s saved state while holding the state lock; false when it couldn't be saved. The
   * scope is the one the request was for, not whichever is current when the lock is granted.
   */
  private locked(change: (saved: Saved) => void, scope: string): Promise<boolean> {
    return this.withLock(STATE_LOCK, () => Promise.resolve(this.write(change, scope)));
  }

  /** Recomputes the view from the saved state (also called when another tab changed it). */
  refresh(saved: Saved = this.load()): void {
    // Unsettled, only this generation's unbound changes show; nothing bound to an account does.
    const current = (p: (typeof this.pending)[number]) =>
      p.scope === null && p.generation === this.generation;
    // A provisional change whose saved scope record has changed since it was made will be dropped
    // (`savePending`), so it isn't shown meanwhile.
    const doomed = (p: (typeof this.pending)[number]) =>
      p.provisional === true && this.storage !== null && p.seen !== (this.knownStored?.id ?? null);
    const shown = this.pending
      .filter((p) => !doomed(p) && (current(p) || (this.resolved && p.scope === this.scope)))
      .map((p) => p.m);
    this.view = { ...compute(this.resolved ? saved : empty(), shown), settled: this.resolved };
    for (const listener of this.listeners) listener();
  }

  // -------------------------------------------------------------------------------------------------------
  // Sync

  /** Sends queued changes, then fetches the server state. Safe to call at any time. */
  async sync(): Promise<void> {
    const denial = getDenial();
    await denial.ready();
    // While denied, or while the denial record is unknown, no request goes out, the account check included.
    // The account then stays as it is: an unknown account stays unknown (nothing saved is shown), because
    // a blocked check says nothing about who is signed in.
    if (!denial.isBlocked()) await this.resolve();
    // Changes a failed save left pending are saved first, whatever the network is doing, even while an
    // earlier sync is still waiting on a request.
    await this.savePending();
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
    // After a renewal (or with the account only assumed) it is asked again before anything is sent.
    // Every request names its scope and the Worker refuses another account's, so sends don't wait for the
    // account check; its answer (or a 409) settles which account's queue is current.
    this.switchBudget = MAX_SWITCHES;
    for (let head = this.load().outbox[0]; head; head = this.load().outbox[0]) {
      if (getDenial().isBlocked()) return false;
      const sent = head;
      const scope = this.scope;
      const expired = sent.at !== undefined && Date.now() - sent.at > MAX_CHANGE_AGE;
      const result = expired ? "drop" : await this.send(sent);
      if (result === "retry") return false;
      // The signed-in account changed: the loop goes on with that account's own outbox.
      if (result === "switched") {
        if (this.switchBudget < 0) return false;
        continue;
      }
      if (result === "drop") console.warn("Sync change rejected and dropped", sent);
      const recorded = await this.locked((saved) => {
        saved.outbox = saved.outbox.filter((m) => m.id !== sent.id);
        if (result === "ok") saved.acked = compact([...saved.acked, sent]);
      }, scope);
      // The change stays queued; resending it later is harmless because the server applies each id once.
      if (!recorded) return false;
    }
    // Accepted changes recorded before this request are in the state it returns.
    const scope = this.scope;
    const included = new Set(this.load(scope).acked.map((m) => m.id));
    if (getDenial().isBlocked()) return false;
    const state = await this.pull();
    // A switch here means the outbox just sent may not be this account's; the next sync starts over.
    if (!state || state === "switched") return false;
    // If this can't be saved the stored snapshot and acked list stay as they were, still consistent with
    // each other, and the next pull tries again.
    return this.locked((saved) => {
      saved.snapshot = state;
      saved.acked = saved.acked.filter((m) => !included.has(m.id));
    }, scope);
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
    const scope = this.scope;
    const generation = this.generation;
    const order = ++this.order;
    let answer: Answer;
    try {
      // The refusal check reads a 403's body, so it runs inside the deadline too: a body that stalls after
      // the headers fails the push like a stalled response, and can't hold the send lock. A successful push
      // is a 204 with no body to read.
      answer = await withDeadline(this.timeoutMs, undefined, async (signal) => {
        const response = await this.fetchImpl(path, {
          method,
          headers: { ...API_HEADERS, "content-type": "application/json", [SYNC_SCOPE_HEADER]: scope },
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
      return this.underStateLock(() => {
        this.failed(error, generation, order);
        return "retry" as const;
      });
    }
    const got = answer;
    return this.underStateLock(() => this.pushed(got, scope, generation, order, seen));
  }

  /** Handles a push's answer (inside the state lock). */
  private pushed(
    answer: Answer,
    scope: string,
    generation: number,
    order: number,
    seen: DenialStamp,
  ): SendResult {
    // An answer to a request from before a renewal, or from before another tab's confirmation (`catchUp`),
    // is about an earlier sign-in: neither reported nor used.
    this.catchUp();
    if (generation !== this.generation) return "retry";
    // Sent before the latest confirmation: the change counts as accepted only if the answer names the scope
    // it was sent for (the server applied it there), but the answer confirms, switches and reports nothing.
    if (order < this.confirmedAt)
      return answer.ok && answer.refusal === null && answer.scope === scope ? "ok" : "retry";
    if (!this.report(answer, seen, order)) return "retry";
    if (this.scopeChanged(answer, order)) return "switched";
    // Accepted only when the answer is for the scope the change was sent for, which also names the account.
    if (answer.ok && answer.scope === scope) {
      // A success naming the scope confirms the account: after a renewal, after an account check that
      // couldn't name it, when it was only assumed, and also when it is already settled, so that an account
      // check sent before this push can't switch the account afterwards.
      this.observe(scope, order);
      return "ok";
    }
    if (answer.ok) return "retry";
    return [400, 413, 422].includes(answer.status) ? "drop" : "retry";
  }

  /**
   * Handles the Worker's scope refusal (409 naming the signed-in scope): switches to that scope while this
   * drain's allowance lasts, and returns true either way (the request wasn't applied).
   */
  private scopeChanged(answer: Answer, order: number): boolean {
    if (answer.status !== 409 || !answer.scope) return false;
    if (this.switchBudget <= 0) {
      this.switchBudget = -1;
      return true;
    }
    this.switchBudget -= 1;
    // The refusal names the signed-in account, so it settles a renewal too.
    this.confirm(answer.scope, order);
    return true;
  }

  private async pull(): Promise<SyncState | "switched" | null> {
    const seen = getDenial().stamp();
    const scope = this.scope;
    const generation = this.generation;
    const order = ++this.order;
    let answer: Answer & { body: unknown };
    try {
      // The refusal check and the body are both read inside the deadline, so a response whose body stalls
      // is retried as well.
      answer = await withDeadline(this.timeoutMs, undefined, async (signal) => {
        const response = await this.fetchImpl(SYNC_PATH, {
          headers: { ...API_HEADERS, accept: "application/json", [SYNC_SCOPE_HEADER]: scope },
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
      return this.underStateLock(() => {
        this.failed(error, generation, order);
        return null;
      });
    }
    const got = answer;
    return this.underStateLock(() => this.pulled(got, scope, generation, order, seen));
  }

  /** Handles a pull's answer (inside the state lock). */
  private pulled(
    answer: Answer & { body: unknown },
    scope: string,
    generation: number,
    order: number,
    seen: DenialStamp,
  ): SyncState | "switched" | null {
    this.catchUp();
    if (generation !== this.generation) return null;
    // Sent before the latest confirmation: its state is still that scope's and may be saved for it, but the
    // answer confirms, switches and reports nothing.
    const stale = order < this.confirmedAt;
    if (stale ? answer.refusal !== null : !this.report(answer, seen, order)) return null;
    if (!stale && this.scopeChanged(answer, order)) return "switched";
    // A state for a scope other than the one asked for is never saved under this scope's key.
    if (!answer.ok || answer.scope !== scope) return null;
    // As for a push: every current success records its order, settled account or not.
    if (!stale) this.observe(scope, order);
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
  private report(answer: Answer, seen: DenialStamp, order: number): boolean {
    // A later request's outcome was already reported: this one is only classified, not published.
    const publish = this.reportable(order);
    if (answer.refusal === "session") {
      if (publish) reportConnection("session");
      return false;
    }
    // Recorded even when a newer request's outcome was reported: see the denial note in `resolve`.
    if (answer.refusal === "denied") {
      void getDenial().reportDenied();
      return false;
    }
    if (publish) reportConnection("online");
    // Another 403, or one whose body couldn't be read: the change stays queued and is retried.
    if (answer.refusal === "refused" || answer.refusal === "unreadable") return false;
    if (answer.ok && publish) {
      // A 2xx comes only after the Worker checked the Access token: the sign-in works.
      reportAuthenticated();
      void getDenial().confirmAuthorised(seen);
    }
    return true;
  }

  /**
   * Reports a push's or pull's network failure or timeout as offline if it is still current (inside the
   * state lock, like answers, so another tab's confirmation can't land between the check and the report).
   */
  private failed(error: unknown, generation: number, order: number): void {
    if (
      this.current(generation, order) &&
      (isNetworkFailure(error) || error instanceof DeadlineError) &&
      this.reportable(order)
    )
      reportConnection("offline");
  }

  /** Whether a request's failure may still be reported: same generation, not sent before the latest confirmation. */
  private current(generation: number, order: number): boolean {
    this.catchUp();
    return generation === this.generation && order >= this.confirmedAt;
  }

  /** Whether request `order`'s outcome is the newest to report; if so it is recorded as reported. */
  private reportable(order: number): boolean {
    if (order < this.reportedAt) return false;
    this.reportedAt = order;
    return true;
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
    // A renewed sign-in may be another account's. Changes made so far keep the scope they were made under;
    // until a response names the account, nothing saved is shown and new changes stay unbound. Checks and
    // requests already running belong to the earlier sign-in and are ignored.
    this.supersede();
    this.renewing = true;
    this.resolved = false;
    this.needsCheck = true;
    this.refresh();
    return this.sync();
  }

  /**
   * Starts a new generation: checks and requests already running are ignored from now on, and this tab's
   * unbound changes are dropped. Those were made while the account wasn't known and the sign-in has changed
   * since, so they can't be bound to anyone safely; keeping them would also leave `pending` non-empty for
   * good, and every drain would count as unfinished and retry forever. Changes already bound keep their
   * scope and are saved and sent for that account.
   */
  private supersede(): void {
    this.generation += 1;
    this.identifying = null;
    const dropped = this.pending.filter((p) => p.scope === null);
    if (dropped.length)
      console.warn(
        "Dropped changes made before the signed-in account was known",
        dropped.map((p) => p.m),
      );
    this.pending = this.pending.filter((p) => p.scope !== null);
    this.forgetMarks(new Set(dropped.map((p) => p.m.id)));
    // Automatic read marks asked for under the earlier sign-in aren't applied to whoever is signed in now.
    this.deferredAuto.clear();
  }

  /** Follows another tab's change to the saved state; `key` is the changed key, null when all were cleared. */
  private storageChanged(key: string | null): void {
    if ((key === SCOPE_KEY || key === null) && this.catchUp()) return;
    if (key === this.storageKey() || key === SCOPE_KEY || key === null) this.refresh();
  }

  /**
   * Acts on a change another tab made to the shared saved scope since this tab last saw it; true if there
   * was one. Called from the storage event and, because that event can arrive late, before every answer is
   * used. A removed (or unreadable) scope means nobody confirmed an account, so this tab asks again showing
   * nothing saved, as after a renewal. A saved scope, even the one shown here, means another tab confirmed
   * that account after this tab last looked, so it is followed (`follow`). Either way checks and requests
   * already running start a new generation and their answers are ignored.
   */
  private catchUp(): boolean {
    // Without shared storage no other tab can change anything.
    if (!this.storage) return false;
    const stored = this.storedRecord();
    if (stored?.scope === this.knownStored?.scope && stored?.id === this.knownStored?.id) return false;
    this.knownStored = stored;
    if (stored === null) void this.wake();
    else this.follow(stored.scope);
    return true;
  }

  /**
   * Whether chapter `key` has a hand-made unread mark for the shown account. A pending change's binding is
   * read from its entry: unbound (this generation) counts as the account being confirmed now, a provisional
   * one whose saved record changed doesn't count (it will be dropped). A saved change counts for the account
   * it was saved for.
   */
  private protects(key: string): boolean {
    const mark = this.keptUnread.get(key);
    if (!mark) return false;
    const entry = this.pending.find((p) => p.m.id === mark.id);
    if (!entry) return mark.scope !== null && mark.scope === this.scope;
    if (entry.scope === null) return entry.generation === this.generation;
    if (entry.provisional && this.storage !== null && entry.seen !== (this.knownStored?.id ?? null))
      return false;
    return entry.scope === this.scope;
  }

  /** Records the account the changes `ids` were saved for, on their hand-made marks. */
  private savedMarks(ids: ReadonlySet<string>, scope: string): void {
    for (const mark of this.keptUnread.values()) if (ids.has(mark.id)) mark.scope = scope;
  }

  /** Removes the hand-made marks whose changes `ids` were dropped. */
  private forgetMarks(ids: ReadonlySet<string>): void {
    for (const [key, mark] of this.keptUnread) if (ids.has(mark.id)) this.keptUnread.delete(key);
  }

  /** Decides the automatic read marks deferred while the account wasn't known, now that it is. */
  private runDeferred(): void {
    if (!this.resolved || !this.deferredAuto.size) return;
    const keys = [...this.deferredAuto];
    this.deferredAuto.clear();
    for (const key of keys) {
      const cut = key.indexOf("/");
      this.autoMarkRead(key.slice(0, cut), key.slice(cut + 1));
    }
  }

  /**
   * Another tab switched the shown account to `next`. That tab saves a scope only after a response named it,
   * so it is shown here at once (unless this tab is renewing its own sign-in, which waits for its own answer).
   * This is still an identity transition for this tab: its running check and requests were for the earlier
   * account, so a late answer naming it can't switch every tab back, and a late refusal can't be counted
   * against the new one. The account is checked again before this tab sends anything.
   */
  private follow(next: string): void {
    // Provisionally bound changes are left to `savePending`, which keeps them only if the saved record is
    // still the one they were made under.
    this.supersede();
    this.scope = next;
    if (!this.renewing) this.resolved = true;
    this.needsCheck = true;
    this.refresh();
    void this.sync();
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
      this.storageChanged(e.key);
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

function compute(saved: Saved, pending: readonly Mutation[]): Omit<View, "settled"> {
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
