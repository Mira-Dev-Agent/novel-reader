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
 * Request handling follows `routeRequest` in routing.ts; navigations and covers are answered by handlers.ts.
 */
import { DENIAL_MESSAGE } from "@/src/lib/refusal.ts";
import { OfflineDb, openDatabase } from "@/src/offline/db.ts";
import { webLocks } from "@/src/offline/locks.ts";
import { createHandlers } from "@/src/sw/handlers.ts";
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
} from "@/src/sw/routing.ts";

declare const __PRECACHE__: { revision: string; urls: string[] };

/** Read once: the build replaces each mention of `__PRECACHE__` with the whole list. */
const PRECACHE = __PRECACHE__;
const worker = self as unknown as ServiceWorkerGlobalScope;
const SHELL_CACHE = shellCacheName(PRECACHE.revision);
const PRECACHED = new Set(PRECACHE.urls);
/** Parallel downloads during install. */
const INSTALL_CONCURRENCY = 6;
/** The downloads database, for the shared denial record. */
const db = new OfflineDb(() => openDatabase(indexedDB));
const { navigation, cover } = createHandlers({
  fetch: (input, init) => fetch(input, init),
  openCache: (name) => caches.open(name),
  shellCache: SHELL_CACHE,
  coversCache: COVERS_CACHE,
  timeoutMs: NETWORK_TIMEOUT_MS,
  locks: webLocks(),
  denial: {
    isDenied: async () => {
      try {
        return (await db.getDenial()).denied;
      } catch {
        return false;
      }
    },
    record: async () => {
      await db.recordDenial();
      for (const client of await worker.clients.matchAll({ includeUncontrolled: true }))
        client.postMessage({ type: DENIAL_MESSAGE });
    },
  },
});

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
  else if (kind === "cover")
    event.respondWith(
      cover(event.request, (work) => {
        event.waitUntil(work);
      }),
    );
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

/** This build's files from the shell cache; the network if one is missing (an install still in progress). */
async function precached(request: Request): Promise<Response> {
  const hit = await (await caches.open(SHELL_CACHE)).match(new URL(request.url).pathname);
  return hit ?? fetch(request);
}
