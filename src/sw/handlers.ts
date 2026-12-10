/**
 * The service worker's install step and its responses for navigations and covers. The worker's globals
 * (`fetch`, `caches`) are passed in, so the handlers can be unit tested with stand-ins; sw.ts wires them to
 * the real ones.
 *
 * The app shell (index.html) must belong to the same build as the files the worker precached: a newer
 * build's HTML names assets this worker doesn't have, so offline it would load a broken app. Each build's
 * index.html carries a marker with its revision (see `readBuildMarker`), and both install and navigation
 * check it against the worker's own revision.
 */
import { refusalOf } from "@/src/lib/refusal.ts";
import { coverLockName, type LockManagerLike } from "@/src/offline/locks.ts";
import {
  SHELL_URL,
  coverSlug,
  installProblem,
  isImmutable,
  readBuildMarker,
  runLimited,
  withTimeout,
} from "@/src/sw/routing.ts";

/** The parts of the Cache API the handlers use. */
export interface CacheLike {
  match: (key: string) => Promise<Response | undefined>;
  put: (key: string, response: Response) => Promise<void>;
  delete: (key: string) => Promise<boolean>;
}

/** Parallel downloads during install. */
const INSTALL_CONCURRENCY = 6;

export interface HandlerEnv {
  fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response>;
  openCache: (name: string) => Promise<CacheLike>;
  /** This build's shell cache. */
  shellCache: string;
  /** This build's revision, which its index.html carries in its build marker. */
  revision: string;
  /** Files to precache besides the shell. */
  precacheUrls: readonly string[];
  /** Looks a file up in every cache (`caches.match`), to reuse an immutable file an earlier build cached. */
  matchAny: (key: string) => Promise<Response | undefined>;
  coversCache: string;
  /** How long the network may take before the cached copy is used instead. */
  timeoutMs: number;
  /** Cross-tab locks; a cover refresh holds the novel's cover lock (see locks.ts). */
  locks: LockManagerLike;
  /** The shared denial record (src/state/denial.ts), which the worker reads and writes directly. */
  denial: {
    /** Whether the record says the account is refused; false when it can't be read. */
    isDenied: () => Promise<boolean>;
    /** Records an owner denial (a new generation) and tells the open pages to read the record again. */
    record: () => Promise<void>;
  };
}

/** What a cached cover read gets while the account is refused: the same refusal the Worker sends. */
const deniedResponse = () =>
  new Response(JSON.stringify({ error: "forbidden" }), {
    status: 403,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export interface Handlers {
  /** Fills this build's shell cache; rejects (failing the install, which the browser retries) on any problem. */
  install: () => Promise<void>;
  navigation: (request: Request) => Promise<Response>;
  /** `waitUntil` keeps the worker alive while a fresh cover is written to the cache. */
  cover: (request: Request, waitUntil: (work: Promise<unknown>) => void) => Promise<Response>;
}

export function createHandlers(env: HandlerEnv): Handlers {
  async function cachedShell(): Promise<Response | undefined> {
    return (await env.openCache(env.shellCache)).match(SHELL_URL);
  }

  /** Whether an index.html carries exactly this worker's build revision. */
  async function isOwnShell(response: Response): Promise<boolean> {
    return readBuildMarker(await response.clone().text()) === env.revision;
  }

  /**
   * Fetches the shell (`/`, index.html) and every listed file into this build's shell cache. A file already
   * cached under the same immutable name by an earlier build is copied instead of downloaded. Any failure
   * (offline, signed out, a server error, HTML where a file was expected) fails the install; the browser
   * retries on a later visit, and the previous build keeps serving meanwhile.
   *
   * The shell must carry this worker's own revision. A deploy can move on between the browser fetching
   * sw.js and this fetch of `/`, so a shell from another build fails the install (the newer worker is found
   * on the next update check). A shell left in this cache by an interrupted install is checked the same way,
   * and deleted when it doesn't match, so the retry fetches it afresh. Older builds' shell caches have other
   * names (one per revision) and are never reused, so installing under a worker from before the marker
   * existed works the same way.
   */
  async function install(): Promise<void> {
    const cache = await env.openCache(env.shellCache);
    await runLimited([SHELL_URL, ...env.precacheUrls], INSTALL_CONCURRENCY, async (path) => {
      // Left over from an earlier, interrupted install of this same build.
      const leftover = await cache.match(path);
      if (leftover) {
        if (path !== SHELL_URL || (await isOwnShell(leftover))) return;
        await cache.delete(path);
        throw new Error("Precache failed: the cached shell belongs to another build");
      }
      const earlier = isImmutable(path) ? await env.matchAny(path) : undefined;
      // `redirect: "manual"` turns a sign-in redirect into an opaqueredirect, which the check below rejects
      // instead of caching the sign-in page. index.html bypasses the HTTP cache so the shell is this build's.
      const response =
        earlier ??
        (await env.fetch(path, {
          credentials: "same-origin",
          redirect: "manual",
          cache: path === SHELL_URL ? "reload" : "no-cache",
        }));
      const problem = installProblem(path, response);
      if (problem) throw new Error(`Precache failed: ${problem}`);
      if (path === SHELL_URL && !(await isOwnShell(response)))
        throw new Error("Precache failed: the server's shell belongs to another build");
      await cache.put(path, response);
    });
  }

  /**
   * Network first, within `timeoutMs`, which covers reading the page's build marker too. What the network
   * answers is returned untouched (redirects, including the `opaqueredirect` of a sign-in redirect, and
   * error pages such as 401, 403 and 503), with one exception: an HTML page from another build. Its assets
   * may not be cached by this worker, so the worker's own cached shell is served instead; the newer worker
   * installs meanwhile, and the page's "Update ready" notice then switches to it. A network failure or a
   * response (or body) slower than `timeoutMs` also gets the cached shell, so the app opens offline; on a
   * timeout the request still finishes in the background.
   */
  async function navigation(request: Request): Promise<Response> {
    const network = env.fetch(request);
    const checked = network.then(async (response) => {
      if (!response.ok || !isHtml(response)) return response;
      if (await isOwnShell(response)) return response;
      return (await cachedShell()) ?? response;
    });
    try {
      const result = await withTimeout(checked, env.timeoutMs);
      if (result !== "timeout") return result;
    } catch {
      // Offline or the connection failed: fall back to the shell below.
    }
    const shell = await cachedShell();
    // With no shell cached yet there is nothing better than waiting for the network after all. The check
    // above reads a clone, so the original response's body is still unread.
    return shell ?? network;
  }

  /**
   * Covers: network first, with the copy in the covers cache when the network fails, times out, redirects to
   * sign-in or errors. A fresh copy replaces a cached one, so downloaded covers stay current; covers that
   * were never downloaded aren't added. A 404 (the cover was removed) is passed on so the page shows its
   * generated cover.
   *
   * A 403 is passed straight through with no cached fallback; when it is the Worker's owner denial, the
   * denial is recorded too, even with no page open, so the next page load starts denied. Before any cached
   * cover is served, the denial record is read, and while it is set the cached copy is refused like the
   * network one.
   */
  async function cover(request: Request, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
    const key = new URL(request.url).pathname;
    const cache = await env.openCache(env.coversCache);
    try {
      const response = await withTimeout(
        env.fetch(request.url, { credentials: "same-origin", redirect: "manual" }),
        env.timeoutMs,
      );
      if (response !== "timeout") {
        if (response.ok && response.type === "basic") {
          waitUntil(refresh(cache, key, response.clone()));
          return response;
        }
        if (response.status === 404) return response;
        if (response.status === 403) {
          if ((await refusalOf(response)) === "denied") {
            const recording = env.denial.record().catch(() => undefined);
            waitUntil(recording);
            // Recorded before answering, so the page that asked already sees the denial.
            await recording;
          }
          return response;
        }
        return (await cached(cache, key)) ?? response;
      }
    } catch {
      // Offline: use the stored copy below.
    }
    return (await cached(cache, key)) ?? Response.error();
  }

  /** The cached copy of a cover, or the refusal while the account is denied. */
  async function cached(cache: CacheLike, key: string): Promise<Response | undefined> {
    if (await env.denial.isDenied()) return deniedResponse();
    return cache.match(key);
  }

  /**
   * Replaces a downloaded cover with a fresh copy. The body is read first; then, holding the novel's cover
   * lock, the cover is checked to still be cached and only then written. Pages delete covers only under the
   * same lock, so a cover deleted while the image was arriving (or while this waited for the lock) isn't
   * written back, and a delete can't run between the check and the write.
   */
  async function refresh(cache: CacheLike, key: string, copy: Response): Promise<void> {
    const body = await copy.blob();
    const slug = coverSlug(key);
    if (!slug) return;
    await env.locks.request(coverLockName(slug), async () => {
      if (!(await cache.match(key))) return;
      await cache.put(
        key,
        new Response(body, { status: copy.status, statusText: copy.statusText, headers: copy.headers }),
      );
    });
  }

  return { install, navigation, cover };
}

function isHtml(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html");
}
