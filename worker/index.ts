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
 * - `GET /api/content/<key>`: content files from the private bucket (content.ts), read with the Worker's key
 *   or with credentials from the signer Lambda, depending on `CONTENT_SOURCE`;
 * - `GET /api/app/android/latest` and `GET /api/app/android/apk`: the Android app's update manifest and APK
 *   from the same bucket (shared/appRoutes.ts, read through app.ts);
 * - `/api/state...`: reading state, kept by the `ReadingState` Durable Object (sync.ts, state.ts).
 */
import { RENEW_PATH } from "@/shared/renew.ts";
import { SYNC_SCOPE_HEADER } from "@/shared/sync.ts";
import { verifyAccess } from "@/worker/access.ts";
import { ASSETLINKS_PATH, serveAssetLinks } from "@/worker/assetlinks.ts";
import { handleAppRoute } from "@/shared/appRoutes.ts";
import { s3AppReader } from "@/worker/app.ts";
import { serveContent, type ContentSource } from "@/worker/content.ts";
import { deniedPage } from "@/worker/denied.ts";
import { json } from "@/worker/http.ts";
import { serveRenew } from "@/worker/renew.ts";
import { stateScope } from "arcanum-accounts/scope";
import type { ReadingState } from "@/worker/state.ts";
import { handleSync, type StateApi } from "@/worker/sync.ts";
import { handlePositions, type PositionsApi } from "@/worker/positions.ts";
import { Timing } from "@/worker/timing.ts";

export { ReadingState } from "@/worker/state.ts";

export interface Env {
  ASSETS: Fetcher;
  SYNC: DurableObjectNamespace<ReadingState>;
  /** Access team domain with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  /**
   * Comma-separated emails whose reading state is the original `owner` state object (arcanum-accounts/scope). It
   * maps state only; who may sign in is the Access policy's decision.
   */
  OWNER_EMAILS: string;
  /** Comma-separated client IDs of the Access service tokens accepted (agent tests); unset accepts none. */
  ACCESS_SERVICE_CLIENT_IDS?: string | undefined;
  /**
   * How the bucket is read: `key` (the default when unset) signs requests with the S3 key below; `signer`
   * signs them with short-lived credentials from the signer Lambda (worker/credentials.ts). Any other value
   * answers 500 for content.
   * A dashboard variable kept across deploys (`keep_vars`), so the mode can be switched and rolled back
   * without a deploy.
   */
  CONTENT_SOURCE?: string;
  /**
   * Oldest app version (MAJOR.MINOR.PATCH) the reading-state API serves; older ones are told to update
   * (arcanum-accounts/version). Unset requires only that a version is named. Capped at the version this Worker
   * was deployed with. A dashboard variable kept across deploys (`keep_vars`), so it can be raised without a
   * deploy.
   */
  MIN_CLIENT_VERSION?: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
  S3_BUCKET: string;
  S3_REGION: string;
  /** The signer's Function URL (secret). */
  SIGNER_URL?: string;
  /** The channel key's ID (secret). */
  SIGNER_KEY_ID?: string;
  /** The channel key, base64url for 32 bytes (secret). */
  SIGNER_KEY?: string;
  /** Android package name for the asset links file; unset answers 404 (see assetlinks.ts). */
  ASSETLINKS_PACKAGE?: string;
  /** Comma-separated SHA-256 signing certificate fingerprints for the asset links file. */
  ASSETLINKS_FINGERPRINTS?: string;
}

export { json };

export const DENIED_PATH = "/access-denied";
const CONTENT_PREFIX = "/api/content/";
const ME_PATH = "/api/me";

/** The content source for a request that has passed the Access check; see `Env.CONTENT_SOURCE`. */
function contentSource(env: Env, request: Request): ContentSource {
  const mode = env.CONTENT_SOURCE?.trim() || "key";
  if (mode === "key")
    return {
      mode: "key",
      s3: {
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY,
        bucket: env.S3_BUCKET,
        region: env.S3_REGION,
      },
    };
  const assertion = request.headers.get("cf-access-jwt-assertion");
  if (mode !== "signer" || !assertion || !env.SIGNER_URL || !env.SIGNER_KEY_ID || !env.SIGNER_KEY)
    return { mode: "misconfigured" };
  return {
    mode: "signer",
    signer: { url: env.SIGNER_URL, keyId: env.SIGNER_KEY_ID, key: env.SIGNER_KEY },
    assertion,
  };
}

async function handleApi(request: Request, url: URL, env: Env): Promise<Response> {
  // Content responses report the Access check's time with their own steps (content.ts, timing.ts).
  const timing = new Timing();
  const access = await timing.measure("access", () =>
    verifyAccess(request, {
      teamDomain: env.ACCESS_TEAM_DOMAIN,
      audience: env.ACCESS_AUD,
      serviceClientIds: env.ACCESS_SERVICE_CLIENT_IDS,
    }),
  );
  if (!access.ok) {
    if (access.reason === "unavailable") return json(503, { error: "access_unavailable" });
    return json(401, { error: "unauthenticated" });
  }

  const path = url.pathname;
  if (path === ME_PATH) {
    if (request.method !== "GET" && request.method !== "HEAD")
      return json(405, { error: "method_not_allowed" });
    // `json` sends Cache-Control: no-store, so no cache answers the check in the Worker's place. The body
    // stays exactly `{ ok: true }` (older app versions compare it); the scope rides in a header so the app
    // knows whose saved state to show before it shows any (arcanum-accounts/scope).
    const me = json(200, { ok: true });
    me.headers.set(SYNC_SCOPE_HEADER, (await stateScope(access.identity, env.OWNER_EMAILS)).id);
    return me;
  }
  // Reached only with a valid token: the checks above answered every other request.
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
    return serveContent(key, request, contentSource(env, request), timing);
  }
  const app = await handleAppRoute(
    request.method,
    path,
    request.headers,
    s3AppReader(contentSource(env, request)),
  );
  if (app) return app;

  // Each identity has its own state object; the owner's emails share the original one (arcanum-accounts/scope).
  const scope = await stateScope(access.identity, env.OWNER_EMAILS);
  const state = env.SYNC.get(env.SYNC.idFromName(scope.name)) as unknown as StateApi & PositionsApi;
  const answer =
    (await handlePositions(request, path, state, scope, env.MIN_CLIENT_VERSION)) ??
    (await handleSync(request, path, state, scope, env.MIN_CLIENT_VERSION));
  return answer ?? json(404, { error: "not_found" });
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
