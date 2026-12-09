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
 * change first. If the state can't be saved (storage full or blocked), this tab keeps working from its
 * in-memory copy. Accepted changes are compacted to the latest value per field, so the list stays bounded. A change the server rejects as
 * malformed (400, 413, 422) is dropped; any other failure leaves it queued and retries with a growing delay.
 * Once the outbox is empty the store fetches the server state, which also brings in other devices' changes.
 */
import { useSyncExternalStore } from "react";
import { z } from "zod";
import { ChapterId, CoverKey, Slug } from "../shared/schema.ts";
import {
  DEFAULT_SETTINGS,
  MAX_BATCH,
  ReadState,
  SYNC_PATH,
  SettingsPatch,
  SyncState,
  syncPaths,
  type Settings,
} from "../shared/sync.ts";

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
  settings: Settings;
  /** Chosen cover per novel slug. */
  covers: Readonly<Record<string, string>>;
  /** Current chapter id per novel slug. */
  current: Readonly<Record<string, string>>;
  /** Read marks per novel slug, then chapter id. Chapters never marked are absent. */
  read: Readonly<Record<string, Readonly<Record<string, ReadState>>>>;
}

const STORAGE_KEY = "novel-reader:sync";
const SEND_LOCK = "novel-reader:send";
const STATE_LOCK = "novel-reader:state";
const MIN_RETRY = 2_000;
const MAX_RETRY = 60_000;
/**
 * Changes older than this are dropped instead of sent. The server remembers applied mutation ids for longer
 * (60 days), so a change it already applied can never be replayed over newer state after it forgets the id.
 */
const MAX_CHANGE_AGE = 30 * 24 * 60 * 60 * 1000;

const empty = (): Saved => ({
  v: 1,
  snapshot: { settings: null, covers: [], current: [], read: [] },
  acked: [],
  outbox: [],
});

type SendResult = "ok" | "drop" | "retry";
type KeyValueStorage = Pick<Storage, "getItem" | "setItem">;

export interface StoreOptions {
  fetch?: typeof fetch;
  /** Shared saved state; null keeps it in memory only. */
  storage?: KeyValueStorage | null;
  newId?: () => string;
  /** Runs `task` while holding the named cross-tab lock and returns its result. */
  withLock?: <T>(name: string, task: () => Promise<T>) => Promise<T>;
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
  private memory: Saved = empty();
  /**
   * Changes this tab couldn't save (storage full or blocked), in order. They are replayed over the latest
   * saved state on every read, so they survive alongside other tabs' changes until a save succeeds.
   */
  private journal: ((saved: Saved) => void)[] = [];
  /**
   * The latest pulled server state, kept in this tab when it couldn't be saved. It is laid over the saved
   * state only while the saved snapshot is still the one this pull replaced (`base`, its JSON); once another
   * tab saves a different snapshot, that one is newer and this copy is dropped.
   */
  private unsavedPull: { base: string; snapshot: SyncState; included: ReadonlySet<string> } | null = null;
  /** Changes made in this tab that are waiting for the state lock to be saved. */
  private pending: Mutation[] = [];
  private view: View;
  private readonly listeners = new Set<() => void>();
  /** Chapters marked unread by hand during this session (`slug/id`); automatic read marks skip them. */
  private readonly keptUnread = new Set<string>();
  private readonly fetchImpl: typeof fetch;
  private readonly storage: KeyValueStorage | null;
  private readonly newId: () => string;
  private readonly withLock: <T>(name: string, task: () => Promise<T>) => Promise<T>;

  constructor(options: StoreOptions = {}) {
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.withLock = options.withLock ?? webLock;
    this.view = compute(this.load(), []);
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
    void this.withLock(STATE_LOCK, () => {
      const batch = this.pending;
      this.pending = [];
      this.write((saved) => {
        saved.outbox.push(...batch);
      });
      return Promise.resolve();
    }).then(() => this.sync());
  }

  // -------------------------------------------------------------------------------------------------------
  // Saved state

  private load(): Saved {
    const saved = this.loadStored();
    const pull = this.unsavedPull;
    const pullApplies = pull !== null && JSON.stringify(saved.snapshot) === pull.base;
    if (pull && !pullApplies) this.unsavedPull = null;
    for (const change of this.journal) change(saved);
    // Applied after the journal so accepted changes the pull already includes are cleared from `acked`.
    if (pull && pullApplies) {
      saved.snapshot = pull.snapshot;
      saved.acked = saved.acked.filter((m) => !pull.included.has(m.id));
    }
    return saved;
  }

  private loadStored(): Saved {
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
   * state lock, so no other tab writes in between. A change that can't be saved is journalled and replayed
   * on later reads unless `journal` is false. Returns whether the state was saved.
   */
  private write(change: (saved: Saved) => void, journal = true): boolean {
    const saved = this.load();
    change(saved);
    if (this.storage) {
      try {
        this.storage.setItem(STORAGE_KEY, JSON.stringify(saved));
        // The saved state now includes every journalled change and any unsaved pull.
        this.journal = [];
        this.unsavedPull = null;
      } catch {
        // Storage is full or blocked: remember the change so it is replayed on later reads.
        console.warn("Couldn't save the reading state");
        if (journal) this.journal.push(change);
        this.refresh(saved);
        return false;
      }
    } else this.memory = saved;
    this.refresh(saved);
    return true;
  }

  /** Runs `change` on the saved state while holding the state lock. */
  private locked(change: (saved: Saved) => void, journal = true): Promise<void> {
    return this.withLock(STATE_LOCK, () => {
      this.write(change, journal);
      return Promise.resolve();
    });
  }

  /** Recomputes the view from the saved state (also called when another tab changed it). */
  refresh(saved: Saved = this.load()): void {
    this.view = compute(saved, this.pending);
    for (const listener of this.listeners) listener();
  }

  // -------------------------------------------------------------------------------------------------------
  // Sync

  /** Sends queued changes, then fetches the server state. Safe to call at any time. */
  async sync(): Promise<void> {
    if (this.draining) {
      this.requestsWhileBusy += 1;
      return;
    }
    this.draining = true;
    const requestsBefore = this.requestsWhileBusy;
    this.clearRetry();
    let ok: boolean;
    try {
      ok = await this.withLock(SEND_LOCK, () => this.drain());
    } finally {
      this.draining = false;
    }
    if (!ok) {
      this.scheduleRetry();
      return;
    }
    this.retryDelay = MIN_RETRY;
    // Changes queued while the pull was in flight are sent straight away.
    if (this.requestsWhileBusy !== requestsBefore || this.load().outbox.length) void this.sync();
  }

  /** Sends the outbox oldest first, then pulls; false when something must be retried later. */
  private async drain(): Promise<boolean> {
    for (let head = this.load().outbox[0]; head; head = this.load().outbox[0]) {
      const sent = head;
      const expired = sent.at !== undefined && Date.now() - sent.at > MAX_CHANGE_AGE;
      const result = expired ? "drop" : await this.send(sent);
      if (result === "retry") return false;
      if (result === "drop") console.warn("Sync change rejected and dropped", sent);
      await this.locked((saved) => {
        saved.outbox = saved.outbox.filter((m) => m.id !== sent.id);
        if (result === "ok") saved.acked = compact([...saved.acked, sent]);
      });
    }
    // Accepted changes recorded before this request are in the state it returns.
    const included = new Set(this.load().acked.map((m) => m.id));
    const state = await this.pull();
    if (!state) return false;
    // A pulled snapshot isn't journalled: replaying it later could overwrite a newer snapshot another tab
    // saved. If it can't be saved, this tab keeps it as `unsavedPull` until the saved snapshot changes.
    await this.withLock(STATE_LOCK, () => {
      const base = JSON.stringify(this.loadStored().snapshot);
      const saved = this.write((s) => {
        s.snapshot = state;
        s.acked = s.acked.filter((m) => !included.has(m.id));
      }, false);
      if (!saved) {
        this.unsavedPull = { base, snapshot: state, included };
        this.refresh();
      }
      return Promise.resolve();
    });
    return true;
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
    try {
      const response = await this.fetchImpl(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.ok) return "ok";
      return [400, 413, 422].includes(response.status) ? "drop" : "retry";
    } catch {
      return "retry";
    }
  }

  private async pull(): Promise<SyncState | null> {
    try {
      const response = await this.fetchImpl(SYNC_PATH, { headers: { accept: "application/json" } });
      if (!response.ok) return null;
      const parsed = SyncState.safeParse(await response.json());
      if (parsed.success) return parsed.data;
      console.warn("Sync state failed its check", parsed.error.issues.slice(0, 5));
      return null;
    } catch {
      return null;
    }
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
    document.addEventListener("visibilitychange", wake);
    addEventListener("online", wake);
    addEventListener("storage", onStorage);
    void this.sync();
    return () => {
      document.removeEventListener("visibilitychange", wake);
      removeEventListener("online", wake);
      removeEventListener("storage", onStorage);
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
