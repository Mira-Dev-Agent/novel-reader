/**
 * Cloudflare Worker entry point.
 *
 * Static assets (the built app) are served by the Workers assets layer with single-page-app fallback;
 * `run_worker_first` in wrangler.jsonc sends every `/api` path, the access-denied page and the Android asset
 * links file here first, so they never fall through to the app shell.
 *
 * API routes, all behind the Access token check in access.ts. A request without a valid token gets 401 (the app
 * asks to sign in again), a valid token for an account that isn't an owner 403 (no access), and a token that
 * couldn't be checked because the signing keys didn't load 503 (the app retries later):
 * - `GET /api/me`: `{ "ok": true }`, so the app can check that the signed-in account is allowed again after a
 *   denial without loading content;
 * - `GET /api/auth/renew`: the sign-in renewal page a hidden iframe loads once the Access token has expired
 *   (renew.ts, shared/renew.ts). Being under `/api`, it runs Worker-first and no service worker answers it;
 * - `GET /api/content/<key>`: content files from the private bucket (content.ts);
 * - `GET /api/app/android/latest` and `GET /api/app/android/apk`: the Android app's update manifest and APK
 *   from the same bucket (shared/appRoutes.ts, read through app.ts);
 * - `/api/sync...`: reading state, kept by the `ReadingState` Durable Object (sync.ts, state.ts).
 */
import { RENEW_PATH } from "@/shared/renew.ts";
import { verifyAccess } from "@/worker/access.ts";
import { ASSETLINKS_PATH, serveAssetLinks } from "@/worker/assetlinks.ts";
import { handleAppRoute } from "@/shared/appRoutes.ts";
import { s3AppReader } from "@/worker/app.ts";
import { serveContent, type S3Config } from "@/worker/content.ts";
import { deniedPage } from "@/worker/denied.ts";
import { json } from "@/worker/http.ts";
import { serveRenew } from "@/worker/renew.ts";
import type { ReadingState } from "@/worker/state.ts";
import { handleSync, type StateApi } from "@/worker/sync.ts";

export { ReadingState } from "@/worker/state.ts";

export interface Env {
  ASSETS: Fetcher;
  SYNC: DurableObjectNamespace<ReadingState>;
  /** Access team domain with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  /** Comma-separated owner emails. */
  OWNER_EMAILS: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
  S3_BUCKET: string;
  S3_REGION: string;
  /** Android package name for the asset links file; unset answers 404 (see assetlinks.ts). */
  ASSETLINKS_PACKAGE?: string;
  /** Comma-separated SHA-256 signing certificate fingerprints for the asset links file. */
  ASSETLINKS_FINGERPRINTS?: string;
}

export { json };

export const DENIED_PATH = "/access-denied";
const CONTENT_PREFIX = "/api/content/";
const ME_PATH = "/api/me";

const s3Config = (env: Env): S3Config => ({
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  bucket: env.S3_BUCKET,
  region: env.S3_REGION,
});

async function handleApi(request: Request, url: URL, env: Env): Promise<Response> {
  const access = await verifyAccess(request, {
    teamDomain: env.ACCESS_TEAM_DOMAIN,
    audience: env.ACCESS_AUD,
    ownerEmails: env.OWNER_EMAILS,
  });
  if (!access.ok) {
    if (access.reason === "unavailable") return json(503, { error: "access_unavailable" });
    if (access.reason === "not_owner") return json(403, { error: "forbidden" });
    return json(401, { error: "unauthenticated" });
  }

  const path = url.pathname;
  if (path === ME_PATH) {
    if (request.method !== "GET" && request.method !== "HEAD")
      return json(405, { error: "method_not_allowed" });
    // `json` sends Cache-Control: no-store, so no cache answers the check in the Worker's place.
    return json(200, { ok: true });
  }
  // Reached only with a valid owner token: the checks above answered every other request.
  if (path === RENEW_PATH) return serveRenew(request, url);
  if (path.startsWith(CONTENT_PREFIX)) {
    if (request.method !== "GET" && request.method !== "HEAD")
      return json(405, { error: "method_not_allowed" });
    let key: string;
    try {
      key = decodeURIComponent(path.slice(CONTENT_PREFIX.length));
    } catch {
      return json(404, { error: "not_found" });
    }
    return serveContent(key, request, s3Config(env));
  }
  const app = await handleAppRoute(request.method, path, request.headers, s3AppReader(s3Config(env)));
  if (app) return app;

  // One state object holds the single owner's reading state.
  const state = env.SYNC.get(env.SYNC.idFromName("owner")) as unknown as StateApi;
  const sync = await handleSync(request, path, state);
  return sync ?? json(404, { error: "not_found" });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === DENIED_PATH) return deniedPage();
    // Paths under the denied page share its Access bypass, so they must never reach the app shell.
    if (url.pathname.startsWith(`${DENIED_PATH}/`)) return new Response("Not found", { status: 404 });
    if (url.pathname === ASSETLINKS_PATH)
      return serveAssetLinks(request, {
        packageName: env.ASSETLINKS_PACKAGE,
        fingerprints: env.ASSETLINKS_FINGERPRINTS,
      });
    // Paths under the asset links file share its Access bypass, so they never reach the app shell either.
    if (url.pathname.startsWith(`${ASSETLINKS_PATH}/`)) return new Response("Not found", { status: 404 });
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, url, env);
      } catch (error) {
        console.error("API error", error);
        return json(500, { error: "internal" });
      }
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
