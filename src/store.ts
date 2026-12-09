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
 * Every change to the saved state re-reads it first and writes it back in the same task, so tabs add to one
 * shared outbox instead of overwriting each other's; other tabs pick the change up from the `storage` event.
 * Only one tab sends at a time (a Web Lock), always the oldest change first. A change the server rejects as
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

const Mutation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("settings"), id: z.string(), patch: SettingsPatch }),
  z.object({ kind: z.literal("cover"), id: z.string(), slug: Slug, cover: CoverKey }),
  z.object({ kind: z.literal("current"), id: z.string(), slug: Slug, chapter: ChapterId }),
  z.object({
    kind: z.literal("read"),
    id: z.string(),
    slug: Slug,
    changes: z.array(z.object({ id: ChapterId, state: ReadState })).max(MAX_BATCH),
  }),
]);
type Mutation = z.infer<typeof Mutation>;

const Saved = z.object({
  v: z.literal(1),
  snapshot: SyncState,
  acked: z.array(Mutation).max(10_000),
  outbox: z.array(Mutation).max(10_000),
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
const LOCK_NAME = "novel-reader:sync";
const MIN_RETRY = 2_000;
const MAX_RETRY = 60_000;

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
  /** Runs `task` while holding the cross-tab sync lock and returns its result. */
  withLock?: (task: () => Promise<boolean>) => Promise<boolean>;
}

function webLock(task: () => Promise<boolean>): Promise<boolean> {
  if (typeof navigator !== "undefined" && "locks" in navigator)
    return navigator.locks.request(LOCK_NAME, task);
  return task();
}

export class SyncStore {
  private draining = false;
  /** Counts sync requests that arrived while one was already running. */
  private requestsWhileBusy = 0;
  private retryDelay = MIN_RETRY;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private memory: Saved = empty();
  private view: View;
  private readonly listeners = new Set<() => void>();
  /** Chapters marked unread by hand during this session (`slug/id`); automatic read marks skip them. */
  private readonly keptUnread = new Set<string>();
  private readonly fetchImpl: typeof fetch;
  private readonly storage: KeyValueStorage | null;
  private readonly newId: () => string;
  private readonly withLock: (task: () => Promise<boolean>) => Promise<boolean>;

  constructor(options: StoreOptions = {}) {
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.storage = options.storage === undefined ? safeLocalStorage() : options.storage;
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.withLock = options.withLock ?? webLock;
    this.view = compute(this.load());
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
    if (batches.length)
      this.update((saved) => {
        saved.outbox.push(...batches);
      });
  }

  /** Marks a chapter read on reaching its end, unless it was marked unread by hand this session. */
  autoMarkRead(slug: string, id: string): void {
    if (this.keptUnread.has(`${slug}/${id}`) || this.view.read[slug]?.[id] === "read") return;
    this.queue({ kind: "read", id: this.newId(), slug, changes: [{ id, state: "read" }] });
  }

  /**
   * Adds a change to the outbox. When the newest queued change is of the same kind for the same novel, the
   * two are merged instead (settings patches combine; a cover or current chapter replaces the older one).
   * The oldest entry is never merged into, because it may be on its way to the server.
   */
  private queue(mutation: Mutation): void {
    this.update((saved) => {
      const last = saved.outbox.length > 1 ? saved.outbox[saved.outbox.length - 1] : undefined;
      if (last && last.kind === "settings" && mutation.kind === "settings")
        last.patch = { ...last.patch, ...mutation.patch };
      else if (
        last &&
        (mutation.kind === "cover" || mutation.kind === "current") &&
        last.kind === mutation.kind &&
        last.slug === mutation.slug
      )
        saved.outbox[saved.outbox.length - 1] = mutation;
      else saved.outbox.push(mutation);
    });
  }

  // -------------------------------------------------------------------------------------------------------
  // Saved state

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

  /** Re-reads the saved state, changes it and writes it back in one task, then refreshes the view. */
  private update(change: (saved: Saved) => void, sync = true): void {
    const saved = this.load();
    change(saved);
    if (this.storage) {
      try {
        this.storage.setItem(STORAGE_KEY, JSON.stringify(saved));
      } catch {
        // Storage is full or blocked: the change still shows in this tab until the next reload.
        console.warn("Couldn't save the reading state");
      }
    } else this.memory = saved;
    this.refresh(saved);
    if (sync) void this.sync();
  }

  /** Recomputes the view from the saved state (also called when another tab changed it). */
  refresh(saved: Saved = this.load()): void {
    this.view = compute(saved);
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
      ok = await this.withLock(() => this.drain());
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
      const result = await this.send(sent);
      if (result === "retry") return false;
      if (result === "drop") console.warn("Sync change rejected and dropped", sent);
      this.update((saved) => {
        saved.outbox = saved.outbox.filter((m) => m.id !== sent.id);
        if (result === "ok") saved.acked.push(sent);
      }, false);
    }
    // Accepted changes recorded before this request are in the state it returns.
    const included = new Set(this.load().acked.map((m) => m.id));
    const state = await this.pull();
    if (!state) return false;
    this.update((saved) => {
      saved.snapshot = state;
      saved.acked = saved.acked.filter((m) => !included.has(m.id));
    }, false);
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

function compute(saved: Saved): View {
  const s = saved.snapshot;
  let settings: Settings = s.settings?.value ?? DEFAULT_SETTINGS;
  const covers: Record<string, string> = {};
  const current: Record<string, string> = {};
  const read: Record<string, Record<string, ReadState>> = {};
  for (const c of s.covers) covers[c.slug] = c.cover;
  for (const c of s.current) current[c.slug] = c.chapter;
  for (const r of s.read) (read[r.slug] ??= {})[r.id] = r.state;
  for (const m of [...saved.acked, ...saved.outbox]) {
    if (m.kind === "settings") settings = applyPatch(settings, m.patch);
    else if (m.kind === "cover") covers[m.slug] = m.cover;
    else if (m.kind === "current") current[m.slug] = m.chapter;
    else for (const change of m.changes) (read[m.slug] ??= {})[change.id] = change.state;
  }
  return { settings, covers, current, read };
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export const store = new SyncStore();

/** The current reading state, re-rendering when it changes. */
export function useView(): View {
  return useSyncExternalStore(store.subscribe, store.getView);
}
