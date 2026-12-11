/**
 * The Android app's download routes, written against an object reader so the same handlers run in the Worker
 * (which reads the private S3 bucket) and in the local preview server (which reads a folder laid out like the
 * bucket). Uses only standard web APIs (`Request`, `Response`, streams), which both runtimes provide.
 *
 * Two literal routes, each mapped to one constant bucket key, so no request can name another object:
 * - `GET /api/app/android/latest`: `app/android/latest.json`, checked with `parseAppManifest` before it is
 *   served; a manifest that fails the check answers 502 instead of reaching the app.
 * - `GET /api/app/android/apk`: `app/android/Arcanum.apk`, as an Android package with its size, only to
 *   requests that carry the updater's header (`APP_UPDATER_HEADER`) and whose Fetch Metadata, where the browser
 *   sends it, describes a same-origin script fetch (see `isUpdaterFetch`). The app checks the bytes against
 *   the manifest before saving them; a browser navigation to the route would hand them to the browser's
 *   download unchecked, and since a navigation can't add a request header, it is refused. This only stops
 *   the route from being opened as a page or link: a script running on the reader's own origin can still read
 *   the bytes, as it can any other `/api` answer.
 * Both accept GET and HEAD only and send `Cache-Control: no-store`, so a replaced APK or manifest is never
 * answered from a cache. Any other path under `/api/app` answers 404. Callers run their own sign-in check
 * before handing a request here.
 */
import {
  APP_APK_KEY,
  APP_APK_PATH,
  APP_LATEST_KEY,
  APP_LATEST_PATH,
  APP_UPDATER_HEADER,
  APP_UPDATER_VALUE,
  parseAppManifest,
} from "@/shared/appUpdate.ts";

/** Prefix of every app download route. */
export const APP_ROUTE_PREFIX = "/api/app/";
/** Largest manifest read; the real one is about 200 bytes. */
const MAX_MANIFEST_BYTES = 16 * 1024;

/** What an object reader found under a key. */
export type ReadResult =
  | {
      kind: "found";
      /** The object's bytes; null when the read was a HEAD. */
      body: ReadableStream<Uint8Array> | null;
      /** The object's size in bytes, when the store reports it. */
      size: number | null;
    }
  | { kind: "missing" }
  | { kind: "error"; status: number; error: string };

/** Reads one object; HEAD asks for its size without its bytes. */
export type ObjectReader = (key: string, method: "GET" | "HEAD") => Promise<ReadResult>;

function json(status: number, body: unknown, head = false): Response {
  return new Response(head ? null : JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Reads a stream as text, or returns null once it passes `limit` bytes (the rest is cancelled, not read). */
async function readCapped(stream: ReadableStream<Uint8Array>, limit: number): Promise<string | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function serveLatest(head: boolean, read: ObjectReader): Promise<Response> {
  // Always a GET, even for HEAD, because the manifest is checked before anything is answered.
  const found = await read(APP_LATEST_KEY, "GET");
  if (found.kind === "missing") return json(404, { error: "not_found" }, head);
  if (found.kind === "error") return json(found.status, { error: found.error }, head);
  const text = found.body ? await readCapped(found.body, MAX_MANIFEST_BYTES) : null;
  if (text === null) return json(502, { error: "invalid_manifest" }, head);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return json(502, { error: "invalid_manifest" }, head);
  }
  const manifest = parseAppManifest(data);
  if (!manifest.ok) return json(502, { error: "invalid_manifest" }, head);
  // The checked value is served, so fields the app doesn't know are dropped here as well.
  return json(200, manifest.value, head);
}

/**
 * Whether a request comes from the app's updater. It must carry `APP_UPDATER_HEADER` with its value: a
 * navigation (address bar, link, `<a download>`, frame, form) can't set a request header, so this holds in
 * every browser, including those that send no Fetch Metadata. The Fetch Metadata headers, where present, must
 * also describe a same-origin script fetch:
 * - `Sec-Fetch-Mode: navigate` (or the older `nested-navigate`) is an address-bar visit, a link, a form or a
 *   frame load, `<a download>` included; the browser hands such an answer straight to its download, which
 *   would save whatever the bucket holds without the app's size and checksum check;
 * - `Sec-Fetch-Dest` other than `empty` is a load as a document, frame, embed or other subresource, which can
 *   end in a download as well;
 * - `Sec-Fetch-Site` other than `same-origin` is a request started by another site.
 * Missing Fetch Metadata doesn't count against the request (older browsers send none); the updater header
 * still has to be there.
 */
function isUpdaterFetch(headers: Headers): boolean {
  if (headers.get(APP_UPDATER_HEADER) !== APP_UPDATER_VALUE) return false;
  const mode = headers.get("sec-fetch-mode");
  const dest = headers.get("sec-fetch-dest");
  const site = headers.get("sec-fetch-site");
  if (mode === "navigate" || mode === "nested-navigate") return false;
  if (dest !== null && dest !== "empty") return false;
  if (site !== null && site !== "same-origin") return false;
  return true;
}

async function serveApk(head: boolean, read: ObjectReader): Promise<Response> {
  const found = await read(APP_APK_KEY, head ? "HEAD" : "GET");
  if (found.kind === "missing") return json(404, { error: "not_found" }, head);
  if (found.kind === "error") return json(found.status, { error: found.error }, head);
  const headers = new Headers({
    "content-type": "application/vnd.android.package-archive",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (found.size !== null) headers.set("content-length", String(found.size));
  return new Response(head ? null : found.body, { status: 200, headers });
}

/**
 * Answers an app download route, or returns null when `path` isn't under `/api/app/`, so the caller can try
 * its other routes. `headers` are the request's; the APK route reads the updater header and Fetch Metadata. A reader that
 * throws answers 502, as an unreachable store would.
 */
export async function handleAppRoute(
  method: string,
  path: string,
  headers: Headers,
  read: ObjectReader,
): Promise<Response | null> {
  if (path !== "/api/app" && !path.startsWith(APP_ROUTE_PREFIX)) return null;
  if (path !== APP_LATEST_PATH && path !== APP_APK_PATH) return json(404, { error: "not_found" });
  if (method !== "GET" && method !== "HEAD") return json(405, { error: "method_not_allowed" });
  const head = method === "HEAD";
  // Refused before the object is read, so a navigation never opens the APK. The error isn't `forbidden`,
  // which the app reads as the owner denial: this refusal says nothing about the account.
  if (path === APP_APK_PATH && !isUpdaterFetch(headers)) return json(403, { error: "fetch_only" }, head);
  try {
    return path === APP_LATEST_PATH ? await serveLatest(head, read) : await serveApk(head, read);
  } catch {
    return json(502, { error: "upstream_unavailable" }, head);
  }
}
