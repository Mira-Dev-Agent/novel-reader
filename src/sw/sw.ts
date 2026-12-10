/**
 * The app's service worker, built by vite.config.ts as a classic script at `/sw.js` (a stable URL, so the
 * browser can check it for updates). The build injects `__PRECACHE__`: the build's revision (a hash over
 * index.html and every precached file) and the list of files to precache (the built assets, fonts, icons and
 * web manifest; source maps are left out).
 *
 * Lifecycle:
 * - install: fetches the app shell (`/`, which is index.html) and every listed file into this build's shell
 *   cache (`install` in handlers.ts). The shell must carry this build's revision in its build marker. Any
 *   failure fails the install; the browser retries on a later visit, and the previous build keeps serving
 *   meanwhile.
 * - waiting: a new build doesn't take over a page that is open. The page shows "Update ready" and, when the
 *   reader chooses Reload, posts SKIP_WAITING; the page reloads once the new worker controls it. The first
 *   install claims open pages at once, since no older build is serving them.
 * - activate: deletes the shell caches of other builds (the covers cache is kept) and claims open pages.
 *
 * Request handling follows `routeRequest` in routing.ts; navigations and covers are answered by handlers.ts.
 * `__PRECACHE__.revision` is also the revision the build writes into index.html's build marker.
 */
import { DENIAL_CHANNEL, DENIAL_MESSAGE, denialMessageOf } from "@/src/lib/refusal.ts";
import { OfflineDb, openDatabase } from "@/src/offline/db.ts";
import { webLocks } from "@/src/offline/locks.ts";
import { createHandlers } from "@/src/sw/handlers.ts";
import {
  COVERS_CACHE,
  NETWORK_TIMEOUT_MS,
  SKIP_WAITING,
  routeRequest,
  shellCacheName,
  staleCaches,
} from "@/src/sw/routing.ts";

declare const __PRECACHE__: { revision: string; urls: string[] };

/** Read once: the build replaces each mention of `__PRECACHE__` with the whole list. */
const PRECACHE = __PRECACHE__;
const worker = self as unknown as ServiceWorkerGlobalScope;
const SHELL_CACHE = shellCacheName(PRECACHE.revision);
const PRECACHED = new Set(PRECACHE.urls);
/** The downloads database, for the shared denial record. */
const db = new OfflineDb(() => openDatabase(indexedDB));
const { install, navigation, cover, heard, message } = createHandlers({
  fetch: (input, init) => fetch(input, init),
  openCache: (name) => caches.open(name),
  shellCache: SHELL_CACHE,
  revision: PRECACHE.revision,
  precacheUrls: PRECACHE.urls,
  matchAny: (key) => caches.match(key),
  coversCache: COVERS_CACHE,
  timeoutMs: NETWORK_TIMEOUT_MS,
  locks: webLocks(),
  update: () => {
    worker.registration.update().catch(() => undefined);
  },
  denial: {
    // A failed read rejects, so the handlers treat the record as unknown and serve no cached cover.
    isDenied: async () => (await db.getDenial()).denied,
    record: async (observation) => (await db.recordDenial(observation)).advanced,
    // Pages latch an observation on this message (src/state/denial.ts `handleWorkerMessage`) without waiting
    // for the worker's own write, and read the record again on a message with no observation.
    announce: (observation) => {
      worker.clients
        .matchAll({ includeUncontrolled: true })
        .then((clients) => {
          for (const client of clients)
            client.postMessage({
              type: DENIAL_MESSAGE,
              ...(observation === undefined ? {} : { observation }),
            });
        })
        .catch(() => undefined);
    },
    retryMs: 1_000,
  },
  gate: {
    read: () => db.getCoverGate(),
    begin: (run) => db.beginCover(run),
    settle: (generation, outcome) => db.settleCover(generation, outcome),
  },
  origin: worker.location.origin,
  scope: worker.registration.scope,
});

// Observations pages make reach the worker on the pages' own channel (src/state/denial.ts), at the same time as
// the other pages. A worker that isn't running misses those; pages therefore also post each observation to the
// controlling worker, which wakes it (the "message" listener below).
if (typeof BroadcastChannel !== "undefined")
  new BroadcastChannel(DENIAL_CHANNEL).addEventListener("message", (event: MessageEvent<unknown>) => {
    const observation = denialMessageOf(event.data);
    if (typeof observation === "string") void heard(observation);
  });

worker.addEventListener("install", (event) => {
  event.waitUntil(install());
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
  // A page's denial observation: `waitUntil` keeps the worker alive while it is written. The sender is checked
  // there: only a window of this origin within the worker's scope counts.
  const source = event.source;
  const sender = {
    origin: event.origin,
    windowUrl: typeof WindowClient !== "undefined" && source instanceof WindowClient ? source.url : null,
  };
  if (
    message(
      event.data,
      (work) => {
        event.waitUntil(work);
      },
      sender,
    )
  )
    return;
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

/** This build's files from the shell cache; the network if one is missing (an install still in progress). */
async function precached(request: Request): Promise<Response> {
  const hit = await (await caches.open(SHELL_CACHE)).match(new URL(request.url).pathname);
  return hit ?? fetch(request);
}
