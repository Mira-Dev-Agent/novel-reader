/**
 * The service worker's responses for navigations and covers. The worker's globals (`fetch`, `caches`) are
 * passed in, so the handlers can be unit tested with stand-ins; sw.ts wires them to the real ones.
 */
import { refusalOf } from "@/src/lib/refusal.ts";
import { coverLockName, type LockManagerLike } from "@/src/offline/locks.ts";
import { SHELL_URL, coverSlug, withTimeout } from "@/src/sw/routing.ts";

/** The parts of the Cache API the handlers use. */
export interface CacheLike {
  match: (key: string) => Promise<Response | undefined>;
  put: (key: string, response: Response) => Promise<void>;
}

export interface HandlerEnv {
  fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response>;
  openCache: (name: string) => Promise<CacheLike>;
  /** This build's shell cache. */
  shellCache: string;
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
  navigation: (request: Request) => Promise<Response>;
  /** `waitUntil` keeps the worker alive while a fresh cover is written to the cache. */
  cover: (request: Request, waitUntil: (work: Promise<unknown>) => void) => Promise<Response>;
}

export function createHandlers(env: HandlerEnv): Handlers {
  async function cachedShell(): Promise<Response | undefined> {
    return (await env.openCache(env.shellCache)).match(SHELL_URL);
  }

  /**
   * Network first. Whatever the network answers is returned untouched, including error pages and the
   * `opaqueredirect` of a sign-in redirect (the browser then follows it to the sign-in page). Only a network
   * failure or a response slower than `timeoutMs` gets the cached shell, so the app opens offline; on a
   * timeout the request still finishes in the background.
   */
  async function navigation(request: Request): Promise<Response> {
    const network = env.fetch(request);
    try {
      const result = await withTimeout(network, env.timeoutMs);
      if (result !== "timeout") return result;
    } catch {
      // Offline or the connection failed: fall back to the shell below.
    }
    const shell = await cachedShell();
    // With no shell cached yet there is nothing better than waiting for the network after all.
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

  return { navigation, cover };
}
