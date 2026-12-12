/**
 * Sync API: `GET /api/state` returns the whole reading state; PATCH/PUT/POST requests apply one change each
 * (bodies and paths are defined in shared/sync.ts). Requests are validated here and applied by the
 * `ReadingState` Durable Object (state.ts), which skips a change whose mutation id it has already applied.
 */
import type { z } from "zod";
import { version as DEPLOYED_VERSION } from "@/package.json";
import { CLIENT_VERSION_HEADER, compareVersions, parseVersion } from "@/shared/clientVersion.ts";
import { SLUG_PATTERN } from "@/shared/schema.ts";
import {
  CoverBody,
  CurrentBody,
  ReadBatchBody,
  LEGACY_SYNC_PATH,
  SYNC_PATH,
  SYNC_SCOPE_HEADER,
  SettingsBody,
  type SyncState,
} from "@/shared/sync.ts";
import { json, noContent } from "@/worker/http.ts";
import type { StateScope } from "@/worker/scope.ts";
import type { Change } from "@/worker/state.ts";

/** Largest request body accepted; a full read-mark batch is well under this. */
const MAX_BODY = 128 * 1024;

/** The calls the sync API makes on the state object (an RPC stub in production). */
export interface StateApi {
  apply(mutationId: string, change: Change): boolean | Promise<boolean>;
  getState(): SyncState | Promise<SyncState>;
}

/**
 * Changes must be same-origin JSON requests. A cross-site page can send a "simple" text/plain POST without a
 * CORS preflight, and the browser may attach the Access cookie to it; requiring a JSON content type (which
 * forces a preflight that this Worker never approves) and a matching Origin header closes that path.
 */
function crossSite(request: Request): Response | null {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return json(415, { error: "json_required" });
  const origin = request.headers.get("origin");
  if (origin !== new URL(request.url).origin) return json(403, { error: "cross_origin" });
  return null;
}

/**
 * Reads the body as text, stopping as soon as it passes MAX_BODY bytes, so a request without a
 * Content-Length (or with a false one) can't make the Worker buffer an oversized body. Null when too large.
 */
async function readLimited(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function readBody<T>(request: Request, schema: z.ZodType<T>): Promise<T | Response> {
  const refused = crossSite(request);
  if (refused) return refused;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return json(413, { error: "too_large" });
  const text = await readLimited(request);
  if (text === null) return json(413, { error: "too_large" });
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

const notAllowed = () => json(405, { error: "method_not_allowed" });

/**
 * Handles the state API for the signed-in identity's scope on `/api/state` (app version and scope headers
 * required), refusing the legacy `/api/sync`; returns null for paths it doesn't own. Every response carries
 * the scope header.
 */
export async function handleSync(
  request: Request,
  path: string,
  state: StateApi,
  scope: StateScope,
  minVersion?: string,
): Promise<Response | null> {
  const base = [SYNC_PATH, LEGACY_SYNC_PATH].find((b) => path === b || path.startsWith(`${b}/`));
  if (!base) return null;
  const response =
    versionRefusal(request, base, minVersion) ??
    scopeRefusal(request, scope) ??
    (await route(request, path, state));
  response?.headers.set(SYNC_SCOPE_HEADER, scope.id);
  return response;
}

/**
 * Refuses apps too old for this API (shared/clientVersion.ts) with 426 `update_required`: every request on the
 * legacy path, which only versions before per-account state use, requests naming no valid version, and versions
 * below `minVersion`. Current versions reload into the new build; older ones keep their changes queued.
 */
function versionRefusal(request: Request, base: string, minVersion: string | undefined): Response | null {
  const version = parseVersion(request.headers.get(CLIENT_VERSION_HEADER) ?? "");
  if (base === LEGACY_SYNC_PATH || !version) return json(426, { error: "update_required" });
  const minimum = effectiveMinimum(minVersion);
  return minimum && compareVersions(version, minimum) < 0 ? json(426, { error: "update_required" }) : null;
}

/**
 * The minimum version in force: the configured one, but never above the version this Worker was deployed with
 * (the app it serves), so a minimum set too high can't refuse the current app. Unset or malformed sets none.
 */
function effectiveMinimum(minVersion: string | undefined): [number, number, number] | null {
  if (!minVersion?.trim()) return null;
  const configured = parseVersion(minVersion);
  if (!configured) {
    console.warn("MIN_CLIENT_VERSION is not MAJOR.MINOR.PATCH; no minimum applied", minVersion);
    return null;
  }
  const deployed = parseVersion(DEPLOYED_VERSION);
  return deployed && compareVersions(configured, deployed) > 0 ? deployed : configured;
}

/** Refuses a request that doesn't name the signed-in scope with 409 `scope_mismatch`. */
function scopeRefusal(request: Request, scope: StateScope): Response | null {
  if (request.headers.get(SYNC_SCOPE_HEADER) === scope.id) return null;
  return json(409, { error: "scope_mismatch" });
}

async function route(request: Request, path: string, state: StateApi): Promise<Response | null> {
  if (path === SYNC_PATH) {
    if (request.method !== "GET") return notAllowed();
    return json(200, await state.getState());
  }

  if (path === `${SYNC_PATH}/settings`) {
    if (request.method !== "PATCH") return notAllowed();
    const body = await readBody(request, SettingsBody);
    if (body instanceof Response) return body;
    await state.apply(body.mutationId, { kind: "settings", patch: body.patch });
    return noContent();
  }

  const match = /^\/api\/state\/novels\/([^/]+)\/(cover|current|read)$/.exec(path);
  if (!match) return null;
  const [, slug = "", kind] = match;
  if (slug.length > 64 || !SLUG_PATTERN.test(slug)) return json(404, { error: "not_found" });

  if (kind === "cover") {
    if (request.method !== "PUT") return notAllowed();
    const body = await readBody(request, CoverBody);
    if (body instanceof Response) return body;
    await state.apply(body.mutationId, { kind: "cover", slug, cover: body.cover });
    return noContent();
  }
  if (kind === "current") {
    if (request.method !== "PUT") return notAllowed();
    const body = await readBody(request, CurrentBody);
    if (body instanceof Response) return body;
    await state.apply(body.mutationId, { kind: "current", slug, chapter: body.chapter });
    return noContent();
  }
  if (request.method !== "POST") return notAllowed();
  const body = await readBody(request, ReadBatchBody);
  if (body instanceof Response) return body;
  await state.apply(body.mutationId, { kind: "read", slug, changes: body.changes });
  return noContent();
}
