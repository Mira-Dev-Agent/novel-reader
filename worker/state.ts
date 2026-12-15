/**
 * Durable Object holding the owner's reading state in its built-in SQLite storage. There is one instance
 * (named "owner"); the Worker validates requests and calls its methods over RPC.
 *
 * A Durable Object runs one call at a time and each change runs in one storage transaction, so a change and
 * the record of its mutation id are written together. A change whose id was already recorded is skipped,
 * which makes client retries harmless: a retry can never overwrite a newer change made since. Applied ids
 * are kept permanently (a few kilobytes a year for one reader), so this holds however late a retry comes. Writes are
 * stamped with the server's clock, and the newest write wins.
 *
 * Reading positions (shared/positions.ts) are kept apart in the `positions` table, one row per novel holding the
 * slot's winning event. They don't use the mutation-id record: an event id identifies itself, a repeat of the stored
 * winner is recognised by its id, and any other repeat simply loses the order comparison again. Device time orders
 * events, bounded by the clock check in `putPosition`.
 */
import { DurableObject } from "cloudflare:workers";
import {
  CLOCK_ALLOWANCE_MS,
  Position,
  compareEvents,
  type PositionAnswer,
  type PositionEvent,
} from "@/shared/positions.ts";
import { DEFAULT_SETTINGS, Settings, type SettingsPatch, type SyncState } from "@/shared/sync.ts";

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
CREATE TABLE IF NOT EXISTS positions (
  slug TEXT PRIMARY KEY,
  chapter TEXT NOT NULL,
  position TEXT,
  saved_at INTEGER NOT NULL,
  event_id TEXT NOT NULL
);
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

  /** The novel's slot: its winning event, or null when none was saved. */
  getPosition(slug: string): PositionEvent | null {
    const row = this.storage.sql
      .exec<{ chapter: string; position: string | null; saved_at: number; event_id: string }>(
        "SELECT chapter, position, saved_at, event_id FROM positions WHERE slug = ?",
        slug,
      )
      .toArray()[0];
    if (!row) return null;
    let position: PositionEvent["position"] = null;
    if (row.position !== null) {
      // Only validated events are stored; a value that no longer parses (a later schema change) reads as no slot,
      // so the next save replaces it.
      try {
        const parsed = Position.safeParse(JSON.parse(row.position));
        if (!parsed.success) return null;
        position = parsed.data;
      } catch {
        return null;
      }
    }
    return { chapter: row.chapter, position, savedAt: row.saved_at, eventId: row.event_id };
  }

  /**
   * Offers an event to the novel's slot (one transaction): a repeat of the stored winner's id is `duplicate`; an
   * event dated more than `CLOCK_ALLOWANCE_MS` after `now` is refused (`clock`) without changing the slot; a higher
   * event than the stored one (or the first one) replaces it (`accepted`); a lower one is `superseded`.
   */
  putPosition(slug: string, event: PositionEvent, now = Date.now()): PositionAnswer {
    return this.storage.transactionSync((): PositionAnswer => {
      const stored = this.getPosition(slug);
      const eventId = event.eventId;
      if (stored?.eventId === eventId) return { eventId, result: "duplicate", winner: stored };
      if (event.savedAt > now + CLOCK_ALLOWANCE_MS)
        return { eventId, result: "clock", serverTime: now, winner: stored };
      if (stored && compareEvents(event, stored) <= 0)
        return { eventId, result: "superseded", winner: stored };
      this.storage.sql.exec(
        `INSERT INTO positions (slug, chapter, position, saved_at, event_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (slug) DO UPDATE SET chapter = excluded.chapter, position = excluded.position,
           saved_at = excluded.saved_at, event_id = excluded.event_id`,
        slug,
        event.chapter,
        event.position === null ? null : JSON.stringify(event.position),
        event.savedAt,
        eventId,
      );
      return { eventId, result: "accepted", winner: event };
    });
  }

  getState(): SyncState {
    const sql = this.storage.sql;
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

  getPosition(slug: string): PositionEvent | null {
    return this.store.getPosition(slug);
  }

  putPosition(slug: string, event: PositionEvent): PositionAnswer {
    return this.store.putPosition(slug, event);
  }
}
