/**
 * Reading state (settings, chosen covers, current chapters, read marks) kept on this device and synced
 * with the Worker.
 *
 * The store holds two things, both saved in localStorage:
 * - `snapshot`: the state last received from `GET /api/sync`;
 * - `outbox`: changes made here that the server hasn't confirmed yet, oldest first.
 * What the app shows is the snapshot with the outbox applied on top, so a change appears at once, survives a
 * reload while offline, and is replaced by the server's view only after the server has accepted it.
 *
 * Changes are sent one at a time in order. A change the server rejects as malformed (400, 413, 422) is
 * dropped; any other failure leaves it queued and retries with a growing delay. Once the outbox is empty
 * the store fetches the server state again, which also brings in changes made on other devices.
 */
import { useSyncExternalStore } from "react";
import { z } from "zod";
import { ChapterId, CoverKey, Slug } from "../shared/schema.ts";
import {
  DEFAULT_SETTINGS,
  MAX_BATCH,
  ReadState,
  SYNC_PATH,
  Settings,
  SyncState,
  syncPaths,
} from "../shared/sync.ts";

const Mutation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("settings"), id: z.string(), settings: Settings }),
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

const Saved = z.object({ v: z.literal(1), snapshot: SyncState, outbox: z.array(Mutation).max(10_000) });

export interface View {
  settings: Settings;
  /** Chosen cover per novel slug. */
  covers: Readonly<Record<string, string>>;
  /** Current chapter id per novel slug. */
  current: Readonly<Record<string, string>>;
  /** Read marks per novel slug, then chapter id. Chapters never marked are absent. */
  read: Readonly<Record<string, Readonly<Record<string, ReadState>>>>;
}

const EMPTY: SyncState = { settings: null, covers: [], current: [], read: [] };
const STORAGE_KEY = "novel-reader:sync";
const MIN_RETRY = 2_000;
const MAX_RETRY = 60_000;

type SendResult = "ok" | "drop" | "retry";

export interface StoreOptions {
  fetch?: typeof fetch;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  newId?: () => string;
}

export class SyncStore {
  private snapshot: SyncState = EMPTY;
  private outbox: Mutation[] = [];
  /** The mutation being sent; it is never replaced by a newer one while in flight. */
  private sending: Mutation | null = null;
  private draining = false;
  private retryDelay = MIN_RETRY;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private view: View;
  private readonly listeners = new Set<() => void>();
  /** Chapters marked unread by hand during this session (`slug/id`); automatic read marks skip them. */
  private readonly keptUnread = new Set<string>();
  private readonly fetchImpl: typeof fetch;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  private readonly newId: () => string;

  constructor(options: StoreOptions = {}) {
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.storage = options.storage === undefined ? safeLocalStorage() : options.storage;
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.load();
    this.view = this.compute();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getView = (): View => this.view;

  // -------------------------------------------------------------------------------------------------------
  // Changes

  setSettings(patch: Partial<Settings>): void {
    const settings = { ...this.view.settings, ...patch };
    this.replaceOrQueue((m) => m.kind === "settings", { kind: "settings", id: this.newId(), settings });
  }

  setCover(slug: string, cover: string): void {
    if (this.view.covers[slug] === cover) return;
    this.replaceOrQueue((m) => m.kind === "cover" && m.slug === slug, {
      kind: "cover",
      id: this.newId(),
      slug,
      cover,
    });
  }

  setCurrent(slug: string, chapter: string): void {
    if (this.view.current[slug] === chapter) return;
    this.replaceOrQueue((m) => m.kind === "current" && m.slug === slug, {
      kind: "current",
      id: this.newId(),
      slug,
      chapter,
    });
  }

  /** Marks chapters read or unread by hand. Chapters already in that state are left out of the change. */
  setRead(slug: string, ids: readonly string[], state: ReadState): void {
    const marks = this.view.read[slug] ?? {};
    for (const id of ids) {
      if (state === "unread") this.keptUnread.add(`${slug}/${id}`);
      else this.keptUnread.delete(`${slug}/${id}`);
    }
    const changed = ids.filter((id) => (marks[id] ?? "unread") !== state);
    for (let start = 0; start < changed.length; start += MAX_BATCH) {
      const changes = changed.slice(start, start + MAX_BATCH).map((id) => ({ id, state }));
      this.outbox.push({ kind: "read", id: this.newId(), slug, changes });
    }
    if (changed.length) this.changed();
  }

  /** Marks a chapter read on reaching its end, unless it was marked unread by hand this session. */
  autoMarkRead(slug: string, id: string): void {
    if (this.keptUnread.has(`${slug}/${id}`) || this.view.read[slug]?.[id] === "read") return;
    this.outbox.push({ kind: "read", id: this.newId(), slug, changes: [{ id, state: "read" }] });
    this.changed();
  }

  /**
   * Queues a mutation, replacing a queued one it supersedes (an older cover choice for the same novel, say)
   * as long as that one isn't already being sent.
   */
  private replaceOrQueue(matches: (m: Mutation) => boolean, mutation: Mutation): void {
    const index = this.outbox.findIndex((m) => m !== this.sending && matches(m));
    if (index >= 0) this.outbox[index] = mutation;
    else this.outbox.push(mutation);
    this.changed();
  }

  private changed(): void {
    this.save();
    this.view = this.compute();
    for (const listener of this.listeners) listener();
    void this.sync();
  }

  // -------------------------------------------------------------------------------------------------------
  // Sync

  /** Sends queued changes, then fetches the server state. Safe to call at any time. */
  async sync(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    this.clearRetry();
    try {
      for (let next = this.outbox[0]; next; next = this.outbox[0]) {
        this.sending = next;
        const result = await this.send(next);
        this.sending = null;
        if (result === "retry") {
          this.scheduleRetry();
          return;
        }
        if (result === "drop") console.warn("Sync change rejected and dropped", next);
        this.outbox = this.outbox.filter((m) => m !== next);
        this.save();
      }
      if (!(await this.pull())) {
        this.scheduleRetry();
        return;
      }
      this.retryDelay = MIN_RETRY;
    } finally {
      this.sending = null;
      this.draining = false;
    }
    // Changes queued while the pull was in flight are sent straight away.
    if (this.outbox.length) void this.sync();
  }

  private async send(m: Mutation): Promise<SendResult> {
    const [method, path, body] =
      m.kind === "settings"
        ? ["PUT", syncPaths.settings, { mutationId: m.id, settings: m.settings }]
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

  /** Fetches the server state; false when it couldn't be fetched or read. */
  private async pull(): Promise<boolean> {
    try {
      const response = await this.fetchImpl(SYNC_PATH, { headers: { accept: "application/json" } });
      if (!response.ok) return false;
      const parsed = SyncState.safeParse(await response.json());
      if (!parsed.success) {
        console.warn("Sync state failed its check", parsed.error.issues.slice(0, 5));
        return false;
      }
      this.snapshot = parsed.data;
      this.save();
      this.view = this.compute();
      for (const listener of this.listeners) listener();
      return true;
    } catch {
      return false;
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

  /** Syncs now and again whenever the page becomes visible or the device comes back online. */
  start(): () => void {
    const wake = () => {
      if (document.visibilityState === "visible") {
        this.retryDelay = MIN_RETRY;
        void this.sync();
      }
    };
    document.addEventListener("visibilitychange", wake);
    addEventListener("online", wake);
    void this.sync();
    return () => {
      document.removeEventListener("visibilitychange", wake);
      removeEventListener("online", wake);
      this.clearRetry();
    };
  }

  // -------------------------------------------------------------------------------------------------------
  // View and persistence

  private compute(): View {
    const s = this.snapshot;
    let settings = s.settings?.value ?? DEFAULT_SETTINGS;
    const covers: Record<string, string> = {};
    const current: Record<string, string> = {};
    const read: Record<string, Record<string, ReadState>> = {};
    for (const c of s.covers) covers[c.slug] = c.cover;
    for (const c of s.current) current[c.slug] = c.chapter;
    for (const r of s.read) (read[r.slug] ??= {})[r.id] = r.state;
    for (const m of this.outbox) {
      if (m.kind === "settings") settings = m.settings;
      else if (m.kind === "cover") covers[m.slug] = m.cover;
      else if (m.kind === "current") current[m.slug] = m.chapter;
      else for (const change of m.changes) (read[m.slug] ??= {})[change.id] = change.state;
    }
    return { settings, covers, current, read };
  }

  private load(): void {
    try {
      const raw = this.storage?.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = Saved.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      this.snapshot = parsed.data.snapshot;
      this.outbox = parsed.data.outbox;
    } catch {
      // Unreadable saved state starts from empty; the server state replaces it on the next pull.
    }
  }

  private save(): void {
    try {
      this.storage?.setItem(
        STORAGE_KEY,
        JSON.stringify({ v: 1, snapshot: this.snapshot, outbox: this.outbox }),
      );
    } catch {
      // Storage can be full or blocked (private browsing); the state still lives in memory.
    }
  }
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
