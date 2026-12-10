/**
 * Decisions the service worker makes, kept free of service-worker APIs so they can be unit tested and shared
 * with the page (which fills the covers cache itself when a novel is downloaded).
 *
 * Request routing, in order:
 * 1. Only same-origin GETs are handled; everything else goes to the network untouched.
 * 2. Cover images under `/api/content/novels/<slug>/covers/<key>.webp` are the one API exception: network
 *    first, falling back to the covers cache that downloads fill, so downloaded novels keep their covers
 *    offline. All other `/api` paths (the Android app downloads under `/api/app` included), the Access
 *    endpoints under `/cdn-cgi`, the access-denied page and `/.well-known` are never answered by the worker,
 *    so sign-in redirects and API errors reach the page as the server sent them.
 * 3. Navigations go to the network first and fall back to the cached app shell when the network fails or is
 *    too slow (the app routes on the client, so the shell serves every page).
 * 4. Files of the current build (the precache list) are served from the shell cache.
 */

/** Prefix of every cache this app creates, so a cleanup never touches another app's caches. */
const PREFIX = "novel-reader-";
/** Cache of one build's app shell; the build's revision follows the prefix. */
export const SHELL_CACHE_PREFIX = `${PREFIX}shell-`;
/** Covers of downloaded novels. Not tied to a build: downloads outlive app updates. */
export const COVERS_CACHE = `${PREFIX}covers-v1`;
/** The URL the app shell (index.html) is cached under. */
export const SHELL_URL = "/";
/** How long a navigation or cover request may take before the cached copy is used instead. */
export const NETWORK_TIMEOUT_MS = 4_000;
/**
 * The build marker vite.config.ts writes into index.html's head: `<meta name="app-build" content="<revision>">`,
 * where the revision is the one its service worker carries. vite.config.ts writes the same format (it can't
 * import this module).
 */
const BUILD_MARKER = /<meta name="app-build" content="([0-9a-f]+)">/;

/** The build revision an index.html was built with, or null when it has no marker (builds before 1.5.0). */
export function readBuildMarker(html: string): string | null {
  return BUILD_MARKER.exec(html)?.[1] ?? null;
}

/** Message a page sends to a waiting worker to make it take over now. */
export const SKIP_WAITING = "SKIP_WAITING";

export const shellCacheName = (revision: string): string => SHELL_CACHE_PREFIX + revision;

const SEGMENT = "[a-z0-9]+(?:-[a-z0-9]+)*";
const COVER_PATH = new RegExp(`^/api/content/novels/(${SEGMENT})/covers/${SEGMENT}\\.webp$`);

export type RouteKind = "navigate" | "precached" | "cover" | "pass";

/** The parts of a request the routing depends on. */
export interface RequestLike {
  url: string;
  method: string;
  mode: string;
}

/** Paths the worker must leave to the network: the API, Access, the access-denied page and `.well-known`. */
export function isNetworkOnly(path: string): boolean {
  return (
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/cdn-cgi" ||
    path.startsWith("/cdn-cgi/") ||
    path === "/access-denied" ||
    path.startsWith("/access-denied/") ||
    path.startsWith("/.well-known/")
  );
}

export function isCoverPath(path: string): boolean {
  return COVER_PATH.test(path);
}

/** The novel slug of a cover path, or null when the path isn't a cover's. */
export function coverSlug(path: string): string | null {
  return COVER_PATH.exec(path)?.[1] ?? null;
}

/** How the worker answers a request; see the file comment for the rules. */
export function routeRequest(
  request: RequestLike,
  origin: string,
  precached: ReadonlySet<string>,
): RouteKind {
  if (request.method !== "GET") return "pass";
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return "pass";
  }
  if (url.origin !== origin) return "pass";
  const path = url.pathname;
  if (isCoverPath(path)) return "cover";
  if (isNetworkOnly(path)) return "pass";
  if (request.mode === "navigate") return "navigate";
  if (!url.search && precached.has(path)) return "precached";
  return "pass";
}

/** Files under /assets/ carry a content hash in their names, so a copy cached by an earlier build is still valid. */
export function isImmutable(path: string): boolean {
  return path.startsWith("/assets/");
}

/** The parts of a response the install check reads. */
export interface ResponseLike {
  ok: boolean;
  status: number;
  type: string;
  headers: { get(name: string): string | null };
}

/**
 * Why a response can't go into the shell cache, or null when it can. A redirect (the sign-in page when the
 * session has expired, seen as an `opaqueredirect`), an error status, or an HTML page where a script, style,
 * font or image was expected (the server's single-page fallback for a missing file) would break the app once
 * served offline, so the install fails instead and is retried on a later visit.
 */
export function installProblem(path: string, response: ResponseLike): string | null {
  if (response.type === "opaqueredirect" || response.type === "opaque")
    return `${path}: redirected (signed out?)`;
  if (!response.ok) return `${path}: HTTP ${String(response.status)}`;
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  const isHtml = type.startsWith("text/html");
  if (path === SHELL_URL || path.endsWith(".html")) return isHtml ? null : `${path}: not HTML`;
  return isHtml ? `${path}: HTML instead of the file` : null;
}

/** Shell caches of other builds, which are deleted once a new build takes over. */
export function staleCaches(names: readonly string[], current: string): string[] {
  return names.filter((name) => name.startsWith(SHELL_CACHE_PREFIX) && name !== current);
}

/** Runs `task` for every item with at most `limit` running at once; rejects with the first failure. */
export async function runLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++] as T;
      try {
        await task(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Resolves with the promise's value, or with `"timeout"` if it takes longer than `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}
