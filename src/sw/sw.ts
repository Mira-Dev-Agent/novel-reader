/**
 * The app's service worker, built by vite.config.ts as a classic script at `/sw.js` (a stable URL, so the
 * browser can check it for updates). The build injects `__PRECACHE__`: the build's revision (a hash over
 * index.html and every precached file) and the list of files to precache (the built assets, fonts, icons and
 * web manifest; source maps are left out).
 *
 * Lifecycle:
 * - install: fetches the app shell (`/`, which is index.html) and every listed file into this build's shell
 *   cache. A file already cached under the same immutable name by an earlier build is copied instead of
 *   downloaded. Any failure (offline, signed out, a server error, HTML where a file was expected) fails the
 *   install; the browser retries on a later visit, and the previous build keeps serving meanwhile.
 * - waiting: a new build doesn't take over a page that is open. The page shows "Update ready" and, when the
 *   reader chooses Reload, posts SKIP_WAITING; the page reloads once the new worker controls it. The first
 *   install claims open pages at once, since no older build is serving them.
 * - activate: deletes the shell caches of other builds (the covers cache is kept) and claims open pages.
 *
 * Request handling follows `routeRequest` in routing.ts.
 */
import {
  COVERS_CACHE,
  NETWORK_TIMEOUT_MS,
  SHELL_URL,
  SKIP_WAITING,
  installProblem,
  isImmutable,
  routeRequest,
  runLimited,
  shellCacheName,
  staleCaches,
  withTimeout,
} from "@/src/sw/routing.ts";

declare const __PRECACHE__: { revision: string; urls: string[] };

/** Read once: the build replaces each mention of `__PRECACHE__` with the whole list. */
const PRECACHE = __PRECACHE__;
const worker = self as unknown as ServiceWorkerGlobalScope;
const SHELL_CACHE = shellCacheName(PRECACHE.revision);
const PRECACHED = new Set(PRECACHE.urls);
/** Parallel downloads during install. */
const INSTALL_CONCURRENCY = 6;

worker.addEventListener("install", (event) => {
  event.waitUntil(precache());
});

worker.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(staleCaches(names, SHELL_CACHE).map((name) => caches.delete(name)));
      await worker.clients.claim();
    })(),
  );
});

worker.addEventListener("message", (event) => {
  if ((event.data as { type?: unknown } | null)?.type === SKIP_WAITING) void worker.skipWaiting();
});

worker.addEventListener("fetch", (event) => {
  const kind = routeRequest(event.request, worker.location.origin, PRECACHED);
  // Requests left to the network get no respondWith at all, so the browser handles them exactly as without
  // a service worker (sign-in redirects included).
  if (kind === "navigate") event.respondWith(navigation(event.request));
  else if (kind === "precached") event.respondWith(precached(event.request));
  else if (kind === "cover") event.respondWith(cover(event.request, event));
});

async function precache(): Promise<void> {
  const cache = await caches.open(SHELL_CACHE);
  await runLimited([SHELL_URL, ...PRECACHE.urls], INSTALL_CONCURRENCY, async (path) => {
    // Left over from an earlier, interrupted install of this same build.
    if (await cache.match(path)) return;
    const earlier = isImmutable(path) ? await caches.match(path) : undefined;
    // `redirect: "manual"` turns a sign-in redirect into an opaqueredirect, which the check below rejects
    // instead of caching the sign-in page. index.html bypasses the HTTP cache so the shell is this build's.
    const response =
      earlier ??
      (await fetch(path, {
        credentials: "same-origin",
        redirect: "manual",
        cache: path === SHELL_URL ? "reload" : "no-cache",
      }));
    const problem = installProblem(path, response);
    if (problem) throw new Error(`Precache failed: ${problem}`);
    await cache.put(path, response);
  });
}

async function cachedShell(): Promise<Response | undefined> {
  return (await caches.open(SHELL_CACHE)).match(SHELL_URL);
}

/**
 * Network first. Whatever the network answers is returned untouched, including error pages and the
 * `opaqueredirect` of a sign-in redirect (the browser then follows it to the sign-in page). Only a network
 * failure or a response slower than NETWORK_TIMEOUT_MS gets the cached shell, so the app opens offline; on a
 * timeout the request still finishes in the background.
 */
async function navigation(request: Request): Promise<Response> {
  const network = fetch(request);
  try {
    const result = await withTimeout(network, NETWORK_TIMEOUT_MS);
    if (result !== "timeout") return result;
  } catch {
    // Offline or the connection failed: fall back to the shell below.
  }
  const shell = await cachedShell();
  // With no shell cached yet there is nothing better than waiting for the network after all.
  return shell ?? network;
}

/** This build's files from the shell cache; the network if one is missing (an install still in progress). */
async function precached(request: Request): Promise<Response> {
  const hit = await (await caches.open(SHELL_CACHE)).match(new URL(request.url).pathname);
  return hit ?? fetch(request);
}

/**
 * Covers: network first, with the copy in the covers cache when the network fails, times out, redirects to
 * sign-in or errors. A fresh copy replaces a cached one, so downloaded covers stay current; covers that were
 * never downloaded aren't added. A 404 (the cover was removed) is passed on so the page shows its generated
 * cover.
 */
async function cover(request: Request, event: FetchEvent): Promise<Response> {
  const key = new URL(request.url).pathname;
  const cache = await caches.open(COVERS_CACHE);
  try {
    const response = await withTimeout(
      fetch(request.url, { credentials: "same-origin", redirect: "manual" }),
      NETWORK_TIMEOUT_MS,
    );
    if (response !== "timeout") {
      if (response.ok && response.type === "basic") {
        const copy = response.clone();
        event.waitUntil(
          cache.match(key).then(async (stored) => {
            if (stored) await cache.put(key, copy);
          }),
        );
        return response;
      }
      if (response.status === 404) return response;
      return (await cache.match(key)) ?? response;
    }
  } catch {
    // Offline: use the stored copy below.
  }
  return (await cache.match(key)) ?? Response.error();
}
