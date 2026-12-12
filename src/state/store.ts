/**
 * Reading state (settings, chosen covers, current chapters, read marks) kept on this device and synced with the
 * Worker, built on the shared sync store (arcanum-accounts/store, which describes the saved copy, outbox, locks,
 * deadlines, retries and account switching).
 *
 * What the Library adds:
 * - its state and changes (shared/sync.ts), how each change is sent and how accepted changes compact;
 * - the owner denial: the Worker's 403 with `{ "error": "forbidden" }` records the sticky denial flag
 *   (src/state/denial.ts), which is the store's gate: while the account is denied, or the denial record is still
 *   unknown, nothing is sent or pulled, and syncing resumes once that clears. A 2xx clears the flag only if no denial
 *   was recorded since that request was sent. Any other 403, such as the `cross_origin` check, is a plain failure;
 * - connection reports (src/state/connection.ts): an expired session (an Access redirect or 401) offers "Sign in
 *   again", a network failure shows offline;
 * - saved state from before accounts were named has no `scope` and is the owner's;
 * - read marks made by hand this session: a chapter marked unread isn't marked read again automatically.
 */
import { useSyncExternalStore } from "react";
import { z } from "zod";
import { SyncCore, type SyncOptions } from "arcanum-accounts/store";
import { ChapterId, CoverKey, Slug } from "@/shared/schema.ts";
import {
  DEFAULT_SETTINGS,
  MAX_BATCH,
  ReadState,
  SYNC_PATH,
  SettingsPatch,
  SyncState,
  syncPaths,
  type Settings,
} from "@/shared/sync.ts";
import { API_HEADERS, refusalOf } from "@/src/lib/refusal.ts";
import { APP_VERSION } from "@/src/lib/version.ts";
import { holdForcedReloadWhile, requireUpdate } from "@/src/offline/updates.ts";
import { isNetworkFailure, reportAuthenticated, reportConnection } from "@/src/state/connection.ts";
import { getDenial } from "@/src/state/denial.ts";

export { SYNC_TIMEOUT_MS } from "arcanum-accounts/store";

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

export interface View {
  settings: Settings;
  /** Chosen cover per novel slug. */
  covers: Readonly<Record<string, string>>;
  /** Current chapter id per novel slug. */
  current: Readonly<Record<string, string>>;
  /** Read marks per novel slug, then chapter id. Chapters never marked are absent. */
  read: Readonly<Record<string, Readonly<Record<string, ReadState>>>>;
}

/** The Library's options: the shared store's, with the update hook defaulting to `requireUpdate`. */
export type StoreOptions = Omit<SyncOptions, "onUpdateRequired" | "refusalOf" | "gate" | "connection"> & {
  onUpdateRequired?: () => void;
};

export class SyncStore extends SyncCore<SyncState, Mutation, View> {
  /** Chapters marked unread by hand during this session (`slug/id`); automatic read marks skip them. */
  private readonly keptUnread = new Set<string>();

  constructor(options: StoreOptions = {}) {
    super(
      {
        storageKey: "novel-reader:sync",
        lockPrefix: "novel-reader",
        statePath: SYNC_PATH,
        appVersion: APP_VERSION,
        headers: API_HEADERS,
        legacyScope: "owner",
        emptyState: () => ({ settings: null, covers: [], current: [], read: [] }),
        parseState: (raw) => {
          const parsed = SyncState.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        parseChange: (raw) => {
          const parsed = Mutation.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        request,
        compact,
        compactOutbox,
        view: compute,
      },
      {
        ...options,
        onUpdateRequired: options.onUpdateRequired ?? requireUpdate,
        refusalOf,
        gate: getDenial,
        connection: { report: reportConnection, authenticated: reportAuthenticated, isNetworkFailure },
      },
    );
    // Without a custom hook the app's forced update waits while changes exist only in this page.
    if (!options.onUpdateRequired) holdForcedReloadWhile(() => this.hasUnsaved());
  }

  protected override onForget(): void {
    this.keptUnread.clear();
  }

  setSettings(patch: SettingsPatch): void {
    if (!Object.keys(patch).length) return;
    this.add([{ kind: "settings", id: this.newId(), patch }]);
  }

  setCover(slug: string, cover: string): void {
    if (this.getView().covers[slug] === cover) return;
    this.add([{ kind: "cover", id: this.newId(), slug, cover }]);
  }

  setCurrent(slug: string, chapter: string): void {
    if (this.getView().current[slug] === chapter) return;
    this.add([{ kind: "current", id: this.newId(), slug, chapter }]);
  }

  /**
   * Marks chapters read or unread by hand. Every chapter is sent, even one that already shows that state here: this
   * device's view may be out of date, and the hand-made change should win.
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
    if (this.keptUnread.has(`${slug}/${id}`) || this.getView().read[slug]?.[id] === "read") return;
    this.add([{ kind: "read", id: this.newId(), slug, changes: [{ id, state: "read" }] }]);
  }
}

/** The request that sends a change. */
function request(m: Mutation): { method: string; path: string; body: unknown } {
  if (m.kind === "settings")
    return { method: "PATCH", path: syncPaths.settings, body: { mutationId: m.id, patch: m.patch } };
  if (m.kind === "cover")
    return { method: "PUT", path: syncPaths.cover(m.slug), body: { mutationId: m.id, cover: m.cover } };
  if (m.kind === "current")
    return { method: "PUT", path: syncPaths.current(m.slug), body: { mutationId: m.id, chapter: m.chapter } };
  return { method: "POST", path: syncPaths.read(m.slug), body: { mutationId: m.id, changes: m.changes } };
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

/**
 * Unsent changes reduced like `compact`, for the store's outbox cap. A novel's combined read marks are split into
 * batches of at most `MAX_BATCH` chapters, the most one request may carry. Each batch keeps the id of a different
 * change that contributed to it, the newest for the last batch, because the server applies each id once. There are
 * always enough: every contributing change carried at most `MAX_BATCH` marks, so the combined marks need no more
 * batches than there were changes.
 */
export function compactOutbox(outbox: readonly Mutation[]): Mutation[] {
  const readIds = new Map<string, string[]>();
  for (const m of outbox) if (m.kind === "read") readIds.set(m.slug, [...(readIds.get(m.slug) ?? []), m.id]);
  return compact(outbox).flatMap((m): Mutation[] => {
    if (m.kind !== "read" || m.changes.length <= MAX_BATCH) return [m];
    const ids = readIds.get(m.slug) ?? [];
    const batches: (typeof m.changes)[] = [];
    for (let start = 0; start < m.changes.length; start += MAX_BATCH)
      batches.push(m.changes.slice(start, start + MAX_BATCH));
    const firstId = ids.length - batches.length;
    return batches.map((changes, i) => ({
      kind: "read",
      id: ids[firstId + i] ?? m.id,
      slug: m.slug,
      changes,
    }));
  });
}

function compute(s: SyncState, changes: readonly Mutation[]): View {
  let settings: Settings = s.settings?.value ?? DEFAULT_SETTINGS;
  const covers: Record<string, string> = {};
  const current: Record<string, string> = {};
  const read: Record<string, Record<string, ReadState>> = {};
  for (const c of s.covers) covers[c.slug] = c.cover;
  for (const c of s.current) current[c.slug] = c.chapter;
  for (const r of s.read) (read[r.slug] ??= {})[r.id] = r.state;
  for (const m of changes) {
    if (m.kind === "settings") settings = applyPatch(settings, m.patch);
    else if (m.kind === "cover") covers[m.slug] = m.cover;
    else if (m.kind === "current") current[m.slug] = m.chapter;
    else for (const change of m.changes) (read[m.slug] ??= {})[change.id] = change.state;
  }
  return { settings, covers, current, read };
}

export const store = new SyncStore();

/** The current reading state, re-rendering when it changes. */
export function useView(): View {
  return useSyncExternalStore(store.subscribe, store.getView);
}
