/**
 * Durable Object holding the owner's reading state in its built-in SQLite storage. There is one instance
 * (named "owner"); the Worker validates requests and calls its methods over RPC.
 *
 * A Durable Object runs one call at a time and each change runs in one storage transaction, so a change and
 * the record of its mutation id are written together. A change whose id was already recorded is skipped,
 * which makes client retries harmless: a retry can never overwrite a newer change made since. Writes are
 * stamped with the server's clock, and the newest write wins.
 */
import { DurableObject } from "cloudflare:workers";
import { DEFAULT_SETTINGS, Settings, type SettingsPatch, type SyncState } from "../shared/sync.ts";

/** Mutation ids are kept this long, far beyond any client retry. */
const MUTATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS covers (
  slug TEXT PRIMARY KEY,
  cover TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS current_chapters (
  slug TEXT PRIMARY KEY,
  chapter TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS read_marks (
  slug TEXT NOT NULL,
  chapter TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('read', 'unread')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (slug, chapter)
);
CREATE TABLE IF NOT EXISTS mutations (
  id TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mutations_applied_at ON mutations (applied_at);
`;

export type Change =
  | { kind: "settings"; patch: SettingsPatch }
  | { kind: "cover"; slug: string; cover: string }
  | { kind: "current"; slug: string; chapter: string }
  | { kind: "read"; slug: string; changes: { id: string; state: "read" | "unread" }[] };

/** The storage calls the state uses; the Durable Object's `ctx.storage` provides them. */
export interface StateStorage {
  sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}

/** The reading-state logic, kept apart from the Durable Object class so tests can run it on any SQLite. */
export class StateStore {
  constructor(private readonly storage: StateStorage) {
    storage.sql.exec(SCHEMA);
  }

  /** Applies a change once per mutation id; returns false when the id was already applied. */
  apply(mutationId: string, change: Change, now = Date.now()): boolean {
    const sql = this.storage.sql;
    return this.storage.transactionSync(() => {
      if (sql.exec("SELECT 1 FROM mutations WHERE id = ?", mutationId).toArray().length) return false;
      sql.exec("INSERT INTO mutations (id, applied_at) VALUES (?, ?)", mutationId, now);
      switch (change.kind) {
        case "settings":
          // The patch holds only the changed fields; json_patch merges it into the stored settings (or
          // into the defaults the first time), so fields changed on other devices are kept.
          sql.exec(
            `INSERT INTO settings (id, value, updated_at) VALUES (1, json_patch(?, ?), ?)
             ON CONFLICT (id) DO UPDATE SET value = json_patch(settings.value, ?), updated_at = ?`,
            JSON.stringify(DEFAULT_SETTINGS),
            JSON.stringify(change.patch),
            now,
            JSON.stringify(change.patch),
            now,
          );
          break;
        case "cover":
          sql.exec(
            `INSERT INTO covers (slug, cover, updated_at) VALUES (?, ?, ?)
             ON CONFLICT (slug) DO UPDATE SET cover = excluded.cover, updated_at = excluded.updated_at`,
            change.slug,
            change.cover,
            now,
          );
          break;
        case "current":
          sql.exec(
            `INSERT INTO current_chapters (slug, chapter, updated_at) VALUES (?, ?, ?)
             ON CONFLICT (slug) DO UPDATE SET chapter = excluded.chapter, updated_at = excluded.updated_at`,
            change.slug,
            change.chapter,
            now,
          );
          break;
        case "read":
          for (const mark of change.changes)
            sql.exec(
              `INSERT INTO read_marks (slug, chapter, state, updated_at) VALUES (?, ?, ?, ?)
               ON CONFLICT (slug, chapter) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
              change.slug,
              mark.id,
              mark.state,
              now,
            );
          break;
      }
      return true;
    });
  }

  getState(now = Date.now()): SyncState {
    const sql = this.storage.sql;
    sql.exec("DELETE FROM mutations WHERE applied_at < ?", now - MUTATION_TTL_MS);
    const settingsRow = sql
      .exec<{ value: string; updated_at: number }>("SELECT value, updated_at FROM settings WHERE id = 1")
      .toArray()[0];
    let settings: SyncState["settings"] = null;
    if (settingsRow) {
      try {
        const parsed = Settings.safeParse(JSON.parse(settingsRow.value));
        if (parsed.success) settings = { value: parsed.data, updatedAt: settingsRow.updated_at };
      } catch {
        // A stored value that no longer parses is treated as unset.
      }
    }
    return {
      settings,
      covers: sql
        .exec<{ slug: string; cover: string; updated_at: number }>(
          "SELECT slug, cover, updated_at FROM covers ORDER BY slug",
        )
        .toArray()
        .map((r) => ({ slug: r.slug, cover: r.cover, updatedAt: r.updated_at })),
      current: sql
        .exec<{ slug: string; chapter: string; updated_at: number }>(
          "SELECT slug, chapter, updated_at FROM current_chapters ORDER BY slug",
        )
        .toArray()
        .map((r) => ({ slug: r.slug, chapter: r.chapter, updatedAt: r.updated_at })),
      read: sql
        .exec<{ slug: string; chapter: string; state: "read" | "unread"; updated_at: number }>(
          "SELECT slug, chapter, state, updated_at FROM read_marks ORDER BY slug, chapter",
        )
        .toArray()
        .map((r) => ({ slug: r.slug, id: r.chapter, state: r.state, updatedAt: r.updated_at })),
    };
  }
}

export class ReadingState extends DurableObject<object> {
  private readonly store: StateStore;

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env);
    this.store = new StateStore(ctx.storage);
  }

  apply(mutationId: string, change: Change): boolean {
    return this.store.apply(mutationId, change);
  }

  getState(): SyncState {
    return this.store.getState();
  }
}
