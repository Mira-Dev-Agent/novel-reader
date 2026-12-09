/**
 * Sync API backed by D1: `GET /api/sync` returns the whole reading state; PUT/POST requests apply one change
 * each (bodies and paths are defined in shared/sync.ts).
 *
 * Every change is applied in one D1 batch (a transaction): the first statement records the change's
 * mutation id with a token unique to this request, and the statements that write the change only run when
 * that id carries this request's token. A retry of a change that was already applied finds the id stored with
 * the earlier token, so it is accepted (204) without writing anything, and can't overwrite a newer change
 * made since. Writes are stamped with the server's clock, and the newest write wins.
 */
import type { z } from "zod";
import { CHAPTER_ID_PATTERN, SLUG_PATTERN } from "../shared/schema.ts";
import {
  CoverBody,
  DEFAULT_SETTINGS,
  CurrentBody,
  ReadBatchBody,
  SYNC_PATH,
  Settings,
  SettingsBody,
  type SyncState,
} from "../shared/sync.ts";
import { json, noContent } from "./http.ts";

/** Largest request body accepted; a full read-mark batch is well under this. */
const MAX_BODY = 128 * 1024;
/** Mutation ids are kept this long, far beyond any client retry. */
const MUTATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const GUARD = "EXISTS (SELECT 1 FROM mutations WHERE id = ?1 AND token = ?2)";

async function readBody<T>(request: Request, schema: z.ZodType<T>): Promise<T | Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return json(413, { error: "too_large" });
  const text = await request.text();
  if (text.length > MAX_BODY) return json(413, { error: "too_large" });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return json(400, { error: "bad_json" });
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) return json(422, { error: "invalid", issues: parsed.error.issues.slice(0, 10) });
  return parsed.data;
}

async function getState(db: D1Database): Promise<SyncState> {
  const [settings, covers, current, read] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT value, updated_at FROM settings WHERE id = 1"),
    db.prepare("SELECT slug, cover, updated_at FROM covers ORDER BY slug"),
    db.prepare("SELECT slug, chapter, updated_at FROM current_chapters ORDER BY slug"),
    db.prepare("SELECT slug, chapter, state, updated_at FROM read_marks ORDER BY slug, chapter"),
  ]);
  const settingsRow = settings?.results[0] as { value: string; updated_at: number } | undefined;
  let settingsValue: SyncState["settings"] = null;
  if (settingsRow) {
    try {
      const parsed = Settings.safeParse(JSON.parse(settingsRow.value));
      if (parsed.success) settingsValue = { value: parsed.data, updatedAt: settingsRow.updated_at };
    } catch {
      // A stored value that no longer parses is treated as unset.
    }
  }
  return {
    settings: settingsValue,
    covers: (covers?.results ?? []).map((r) => ({
      slug: r.slug as string,
      cover: r.cover as string,
      updatedAt: r.updated_at as number,
    })),
    current: (current?.results ?? []).map((r) => ({
      slug: r.slug as string,
      chapter: r.chapter as string,
      updatedAt: r.updated_at as number,
    })),
    read: (read?.results ?? []).map((r) => ({
      slug: r.slug as string,
      id: r.chapter as string,
      state: r.state as "read" | "unread",
      updatedAt: r.updated_at as number,
    })),
  };
}

/** Handles `/api/sync` and the paths under it; returns null for paths it doesn't own. */
export async function handleSync(request: Request, path: string, db: D1Database): Promise<Response | null> {
  if (path === SYNC_PATH) {
    if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
    await db
      .prepare("DELETE FROM mutations WHERE applied_at < ?1")
      .bind(Date.now() - MUTATION_TTL_MS)
      .run();
    return json(200, await getState(db));
  }

  if (path === `${SYNC_PATH}/settings`) {
    if (request.method !== "PATCH") return json(405, { error: "method_not_allowed" });
    const body = await readBody(request, SettingsBody);
    if (body instanceof Response) return body;
    // The patch holds only the changed fields; json_patch merges it into the stored settings (or into the
    // defaults the first time), so fields changed on other devices are kept.
    await guarded(
      db,
      body.mutationId,
      `INSERT INTO settings (id, value, updated_at) SELECT 1, json_patch(?3, ?4), ?5 WHERE ${GUARD}
       ON CONFLICT (id) DO UPDATE SET value = json_patch(settings.value, ?4), updated_at = excluded.updated_at`,
      [JSON.stringify(DEFAULT_SETTINGS), JSON.stringify(body.patch)],
    );
    return noContent();
  }

  const match = /^\/api\/sync\/novels\/([^/]+)\/(cover|current|read)$/.exec(path);
  if (!match) return null;
  const [, slug = "", kind] = match;
  if (slug.length > 64 || !SLUG_PATTERN.test(slug)) return json(404, { error: "not_found" });

  if (kind === "cover" || kind === "current") {
    if (request.method !== "PUT") return json(405, { error: "method_not_allowed" });
    const body = kind === "cover" ? await readBody(request, CoverBody) : await readBody(request, CurrentBody);
    if (body instanceof Response) return body;
    const value = "cover" in body ? body.cover : body.chapter;
    const sql =
      kind === "cover"
        ? `INSERT INTO covers (slug, cover, updated_at) SELECT ?3, ?4, ?5 WHERE ${GUARD}
           ON CONFLICT (slug) DO UPDATE SET cover = excluded.cover, updated_at = excluded.updated_at`
        : `INSERT INTO current_chapters (slug, chapter, updated_at) SELECT ?3, ?4, ?5 WHERE ${GUARD}
           ON CONFLICT (slug) DO UPDATE SET chapter = excluded.chapter, updated_at = excluded.updated_at`;
    await guarded(db, body.mutationId, sql, [slug, value]);
    return noContent();
  }

  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  const body = await readBody(request, ReadBatchBody);
  if (body instanceof Response) return body;
  // The schema already checked every id; this keeps the stored rows safe even if it changes.
  if (!body.changes.every((c) => CHAPTER_ID_PATTERN.test(c.id))) return json(422, { error: "invalid" });
  await guarded(
    db,
    body.mutationId,
    `INSERT INTO read_marks (slug, chapter, state, updated_at)
     SELECT ?3, json_extract(j.value, '$.id'), json_extract(j.value, '$.state'), ?5
     FROM json_each(?4) AS j WHERE ${GUARD}
     ON CONFLICT (slug, chapter) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
    [slug, JSON.stringify(body.changes)],
  );
  return noContent();
}

/**
 * Records the mutation id with a fresh token and runs one write guarded by it, in one transaction.
 * Parameters: ?1 mutation id, ?2 this request's token, ?3 and ?4 the values (?4 may be unused), ?5 the
 * server time.
 */
async function guarded(db: D1Database, mutationId: string, sql: string, values: [string, string]) {
  const token = crypto.randomUUID();
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT OR IGNORE INTO mutations (id, token, applied_at) VALUES (?1, ?2, ?3)")
      .bind(mutationId, token, now),
    db.prepare(sql).bind(mutationId, token, values[0], values[1], now),
  ]);
}
