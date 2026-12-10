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
import { denialMessageOf, refusalOf } from "@/src/lib/refusal.ts";
import {
  beginCoverIn,
  coverGateBlocks,
  observationSource,
  settleCoverIn,
  type CoverGate,
  type CoverOutcome,
} from "@/src/offline/db.ts";
import { RUN_LOCK_PREFIX, coverLockName, runLockName, type LockManagerLike } from "@/src/offline/locks.ts";
import {
  SHELL_URL,
  SKIP_WAITING,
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
  /**
   * Cross-tab locks; a cover refresh holds the novel's cover lock, and each run holds its run lock for as long
   * as it runs (see locks.ts).
   */
  locks: LockManagerLike;
  /** Asks the browser to check for a newer worker (`registration.update()`); never throws. */
  update: () => void;
  /** The shared denial record (src/state/denial.ts), which the worker reads and writes directly. */
  denial: {
    /**
     * Whether the record says the account is refused. Rejects when the record can't be read; cached copies
     * are then held back, since an unread record may hold a denial.
     */
    isDenied: () => Promise<boolean>;
    /**
     * Records a denial observation in the shared record (`OfflineDb.recordDenial`); resolves with whether that
     * added a generation, which it doesn't when the id is recorded already. Rejects when the database can't
     * take it.
     */
    record: (observation: string) => Promise<boolean>;
    /**
     * Tells the open pages, at once, of an observation (they latch and write it), or with no id that a write
     * changed the record (they read it again); never throws.
     */
    announce: (observation?: string) => void;
    /** The first delay before a failed write is tried again; it doubles on each failure. */
    retryMs: number;
  };
  /**
   * The durable cover gate (`CoverGate` in db.ts, `OfflineDb.getCoverGate` and its neighbours). Each method
   * rejects when the database can't do it.
   */
  gate: {
    read: () => Promise<CoverGate>;
    /** Enters a request this run is about to send, ending the abandoned runs' open entries; resolves with its generation. */
    begin: (run: string, abandoned: ReadonlySet<string>) => Promise<number>;
    settle: (generation: number, outcome: CoverOutcome) => Promise<void>;
  };
  /** This worker's origin and registration scope, which a page's message must come from (`message`). */
  origin: string;
  scope: string;
  /** Lets a waiting worker take over (`skipWaiting`), when a page asks to with SKIP_WAITING. */
  skipWaiting: () => void;
}

/** Attempts at a pending write per worker wake-up; later events (cover requests, messages) start new ones. */
const DENIAL_WRITE_ATTEMPTS = 5;

/**
 * How much longer than `timeoutMs` an unresolved 403's body is still waited for under the event's `waitUntil`
 * (browsers end an event's extended lifetime after a few minutes anyway). A body arriving even later is still
 * classified, as long as the worker runs, but its work is no longer kept alive.
 */
const LATE_CLASSIFY_FACTOR = 10;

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
  /**
   * An observation a page made and sent here (src/state/denial.ts, delivered by `message`): latched before anything is awaited, then
   * written like the worker's own, but not announced to the pages again, since they heard it from the page.
   * Resolves once the write loop that covers it ends, whether the observation reached the record first by
   * this call, an earlier one or the worker's own write.
   */
  heard: (observation: string) => Promise<void>;
  /**
   * A message posted to this worker, handled only when it comes from one of this app's pages (`sender`: the
   * same origin, from a window within the worker's scope); anything else is ignored. A denial observation is
   * handled with `heard`, under `waitUntil`, so the worker stays alive while writing it; SKIP_WAITING lets a
   * waiting worker take over.
   */
  message: (data: unknown, waitUntil: (work: Promise<unknown>) => void, sender: MessageSender) => void;
}

/** Where a message came from: the event's `origin`, and the sending window's URL (null when it isn't a window). */
export interface MessageSender {
  origin: string;
  windowUrl: string | null;
}

export function createHandlers(env: HandlerEnv): Handlers {
  /** Ids of observations this worker latched that aren't known to be in the shared record yet. */
  const unwritten = new Set<string>();
  /** Ids for the observations this worker makes. */
  const nextObservation = observationSource();
  /** 403 answers whose body is still being read, within `timeoutMs`, to tell whether they are the owner denial. */
  let classifying = 0;
  /** This run of the worker, as its cover gate entries name it. */
  const run = crypto.randomUUID();
  /**
   * This run's run lock (`runLockName`), requested at once and never released: the browser releases it when
   * the worker stops, which is how other runs tell that this run's open gate entries are abandoned. Resolves
   * once the lock is held, and rejects when it can't be taken; this run then enters no requests in the gate
   * (and sends none), since another run could take its open entries for abandoned while it still runs.
   * Without cross-tab locks no run can tell (`liveRuns`), and none treats another's entries as abandoned.
   */
  const holding = new Promise<void>((resolve, reject) => {
    if (!env.locks.crossTab) {
      resolve();
      return;
    }
    env.locks
      .request(runLockName(run), () => {
        resolve();
        return new Promise<never>(() => undefined);
      })
      .catch(reject);
  });
  holding.catch(() => undefined);
  /**
   * This run's cover requests, kept in memory with the durable gate's rules (`beginCoverIn`, `settleCoverIn`)
   * but its own generations. It holds an unresolved 403 back from the moment it is found, even while (or if)
   * the durable gate can't be written; the durable gate holds it after a restart.
   */
  let memoryGate: CoverGate = { next: 1, entries: [] };
  /** Durable gate writes not yet made, in the order they happened; the same request's come in order. */
  const gateWrites: { generation: number; outcome: CoverOutcome }[] = [];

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
   * may not be cached by this worker, so the worker's own cached shell is served instead, and the browser is
   * asked to check for the worker of the server's build; once it has installed, the page's "Update ready"
   * notice switches to it. A network failure or a response (or body) slower than `timeoutMs` also gets the
   * cached shell, so the app opens offline; on a timeout the request still finishes in the background.
   *
   * Another build's page is returned as it is only when this worker has no shell of its own cached (it was
   * evicted). Its assets are not this worker's precached files, so they go to the network (routing.ts); that
   * works only while the connection holds, and an asset requested after it drops fails. This is best effort:
   * the alternative, an error page, would leave the app unusable even while online. The update check asked
   * for here may also fail (offline, or the server unreachable), in which case the browser's own periodic
   * check finds the newer worker later.
   */
  async function navigation(request: Request): Promise<Response> {
    const network = env.fetch(request);
    const checked = network.then(async (response) => {
      if (!response.ok || !isHtml(response)) return response;
      if (await isOwnShell(response)) return response;
      // The server runs another build: look for its worker now rather than at the browser's next check.
      env.update();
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
   * A 403 is passed straight through at once, with no cached fallback. Its body is classified in the
   * background (under `waitUntil`), so a body that stalls can't hold the response; when it is the Worker's
   * owner denial, the denial is observed (`observeDenial`), even with no page open.
   *
   * The worker's own denial state, kept in memory between requests, fails closed:
   * - an observation counts at once, before and whether or not it reaches the shared record. The open pages
   *   are told immediately and latch it themselves; the write is retried while it fails. Writes are
   *   idempotent per observation id, so the worker's retry and the pages' own writes of the same observation
   *   make one generation between them, even when a recovery has cleared it in between;
   * - while a 403's body is still being classified (for at most `timeoutMs`), the worker can't tell whether it
   *   is a denial, so no cached cover is served. A 403 that couldn't be classified in that time, or whose body
   *   couldn't be read, is unresolved: no cached covers until a request that began after it was found is
   *   answered with a fresh cover, which the server only sends to an account it accepts;
   * - every request is entered in the durable cover gate (`CoverGate` in db.ts) before it is sent, and its
   *   entry stays until its answer is settled. A worker that stops at any point after sending, even before its
   *   own writes could finish, leaves the entry, and other runs hold cached covers back on it; once its run is
   *   known to have stopped (`enter`), as on an unresolved 403. A request whose entry couldn't be written is
   *   never sent, and gets a network error;
   * - otherwise the shared record and the gate are read before a cached cover is served, as the last step
   *   before returning it; while the record says denied the cached copy is refused like the network one, and
   *   while either can't be read no cached copy is served at all.
   *
   * The network's answer is handled (`settle`) whenever it arrives, whatever this request was answered with:
   * a 403 that comes after the deadline, when the cached copy has already been served, still records the
   * denial, and a fresh copy that comes late still refreshes the cache. `waitUntil` keeps the worker alive
   * for that work.
   */
  async function cover(request: Request, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
    const key = new URL(request.url).pathname;
    // Writes an earlier event couldn't make (a denial, or a gate change): try them again now the worker is awake.
    retryPending(waitUntil);
    const cache = await env.openCache(env.coversCache);
    const begun = beginCoverIn(memoryGate, run);
    memoryGate = begun.gate;
    const local = begun.generation;
    // The request is entered in the durable gate before it is sent, so a worker that stops before settling its
    // answer leaves the entry for other runs to find. When that can't be written, the request isn't sent at all:
    // a 403 to it could then be lost with this run. It is answered like a cover that can't be served.
    const durable = await enter();
    if (durable === null) {
      memoryGate = settleCoverIn(memoryGate, local, "settled");
      return Response.error();
    }
    const network = env.fetch(request.url, { credentials: "same-origin", redirect: "manual" });
    // Registered before anything else reads the response, so `settle` runs (and counts a 403 as being
    // classified) before the code below sees the response. A failed fetch ends the request with no answer.
    const settled = network
      .then(
        (response) => settle(cache, key, response, local, durable),
        () => settleGate(local, durable, "settled"),
      )
      .catch(() => undefined);
    waitUntil(settled);
    try {
      const response = await withTimeout(network, env.timeoutMs);
      if (response !== "timeout") {
        if (response.ok && response.type === "basic") return response;
        if (response.status === 404 || response.status === 403) return response;
        return (await cached(cache, key, durable)) ?? response;
      }
    } catch {
      // Offline: use the stored copy below.
    }
    return (await cached(cache, key, durable)) ?? Response.error();
  }

  /**
   * Enters a request in the durable gate, once this run's lock is held; null when either fails. Runs whose
   * open entries the gate holds are checked for being alive only after the gate was read: a run that has an
   * entry took its lock before writing it, so a run that holds no lock after that read has stopped, and its
   * entries are abandoned. A run that starts after the read has no entry in what was read, so it can't be
   * taken for abandoned.
   */
  async function enter(): Promise<number | null> {
    try {
      await holding;
      const snapshot = await env.gate.read();
      const others = new Set(
        snapshot.entries
          .filter((entry) => entry.clearedFrom === null && entry.run !== run)
          .map((entry) => entry.run),
      );
      const live = others.size > 0 ? await liveRuns() : null;
      const abandoned = new Set(live === null ? [] : [...others].filter((other) => !live.has(other)));
      return await env.gate.begin(run, abandoned);
    } catch {
      return null;
    }
  }

  /** The runs whose run lock is held now, or null when that can't be known (no cross-tab locks). */
  async function liveRuns(): Promise<Set<string> | null> {
    if (!env.locks.crossTab) return null;
    const names = await env.locks.held();
    return new Set(
      names
        .filter((name) => name.startsWith(RUN_LOCK_PREFIX))
        .map((name) => name.slice(RUN_LOCK_PREFIX.length)),
    );
  }

  /**
   * What the network's cover answer means beyond the response itself: a fresh copy refreshes the cached one,
   * and the Worker's owner denial is observed. Both read clones, so the response stays readable for the page.
   * A 403 counts as being classified from the moment it arrives (synchronously, before the response reaches
   * any other code) until its body has been read or `timeoutMs` has passed. `local` and `durable` are the
   * request's generations in the memory and durable gates (`durable` is null when it couldn't be entered).
   *
   * A 403 still unclassified at the deadline is unresolved at once, and its body is still classified when it
   * arrives: the callback for that is attached before anything is awaited, and the work it starts (writing a
   * late owner denial included) is part of the promise returned here, which the caller keeps alive with
   * `waitUntil`, for up to LATE_CLASSIFY_FACTOR times `timeoutMs`.
   */
  async function settle(
    cache: CacheLike,
    key: string,
    response: Response,
    local: number,
    durable: number | null,
  ): Promise<void> {
    if (response.ok && response.type === "basic") {
      // The clone is taken before anything is awaited, while the page hasn't read the body yet.
      const copy = response.clone();
      await Promise.all([settleGate(local, durable, "fresh"), refresh(cache, key, copy)]);
      return;
    }
    if (response.status !== 403) return settleGate(local, durable, "settled");
    classifying += 1;
    const classification = refusalOf(response);
    let refusal: Awaited<typeof classification> | "timeout";
    try {
      refusal = await withTimeout(classification, env.timeoutMs);
    } finally {
      classifying -= 1;
    }
    if (refusal !== "timeout") return classified(refusal, local, durable);
    const marked = settleGate(local, durable, "unresolved");
    const late = classification.then((answer) =>
      answer === "unreadable" ? undefined : classified(answer, local, durable),
    );
    await Promise.all([marked, withTimeout(late, env.timeoutMs * LATE_CLASSIFY_FACTOR)]);
  }

  /**
   * Settles a request by what its 403's body turned out to be. The owner denial is observed, and the request
   * is settled once the observation is in the record (from then on the record decides), or left unresolved
   * when the write gave up. A body that couldn't be read leaves it unresolved; any other answer isn't a denial.
   */
  async function classified(
    refusal: Awaited<ReturnType<typeof refusalOf>>,
    local: number,
    durable: number | null,
  ): Promise<void> {
    if (refusal === "unreadable") return settleGate(local, durable, "unresolved");
    if (refusal !== "denied") return settleGate(local, durable, "settled");
    const observation = nextObservation();
    await observeDenial(observation);
    return settleGate(local, durable, unwritten.has(observation) ? "unresolved" : "settled");
  }

  /**
   * Ends request `local` in the memory gate at once, and queues the same change to entry `durable` of the
   * durable gate, whose writes run in order and are retried (`flushGate`).
   */
  function settleGate(local: number, durable: number | null, outcome: CoverOutcome): Promise<void> {
    memoryGate = settleCoverIn(memoryGate, local, outcome);
    if (durable !== null) gateWrites.push({ generation: durable, outcome });
    return flushGate();
  }

  /**
   * An owner denial seen by the worker, as the observation `observation`. It counts in memory at once, the
   * open pages are told at once (they latch it and write it too), and then it is written to the shared
   * record, so a page opened later with no other page around starts denied.
   */
  function observeDenial(observation: string): Promise<void> {
    unwritten.add(observation);
    env.denial.announce(observation);
    return persistDenial();
  }

  function message(data: unknown, waitUntil: (work: Promise<unknown>) => void, sender: MessageSender): void {
    if (!isOwnPage(sender)) return;
    if ((data as { type?: unknown } | null)?.type === SKIP_WAITING) {
      env.skipWaiting();
      return;
    }
    const observation = denialMessageOf(data);
    if (typeof observation !== "string") return;
    waitUntil(heard(observation));
    // Gate writes an earlier event gave up on are tried again while the worker is awake for this one.
    if (gateWrites.length > 0) waitUntil(flushGate());
  }

  /** Whether a message came from one of this app's pages: a window of this origin, within this worker's scope. */
  function isOwnPage(sender: MessageSender): boolean {
    return (
      sender.origin === env.origin && sender.windowUrl !== null && sender.windowUrl.startsWith(env.scope)
    );
  }

  /** Starts again the writes that earlier events gave up on, under this event's `waitUntil`. */
  function retryPending(waitUntil: (work: Promise<unknown>) => void): void {
    if (unwritten.size > 0) waitUntil(persistDenial());
    if (gateWrites.length > 0) waitUntil(flushGate());
  }

  /**
   * The observation is added to the unwritten ones whether or not it was heard before, and the returned
   * promise is the write loop's, started or joined. So every message that delivers it, including a repeat
   * of one already being written, keeps the worker alive until the observation has been written, or the loop has
   * given up. An observation written already is written again, which changes nothing (`recordDenialIn`).
   */
  function heard(observation: string): Promise<void> {
    unwritten.add(observation);
    return persistDenial();
  }

  /**
   * Writes the unwritten observations to the shared record, one at a time (`writeLoop`). A write that added a
   * generation is announced, so open pages read the record again; one that found the id recorded already
   * changes nothing and isn't.
   */
  const persistDenial = writeLoop(
    () => unwritten.size > 0,
    async () => {
      const next = first(unwritten);
      if (next === undefined) return;
      if (await env.denial.record(next)) env.denial.announce();
      unwritten.delete(next);
    },
  );

  /** Makes the queued durable gate writes, oldest first (`writeLoop`). */
  const flushGate = writeLoop(
    () => gateWrites.length > 0,
    async () => {
      const next = gateWrites[0];
      if (next === undefined) return;
      await env.gate.settle(next.generation, next.outcome);
      gateWrites.shift();
    },
  );

  /**
   * A write loop: while `pending()` says there is work, runs `step`, one at a time, retrying with a growing
   * delay up to DENIAL_WRITE_ATTEMPTS failures, then gives up until it is started again; the work stays pending
   * and the in-memory state holds meanwhile. The returned function starts the loop, or joins the one running,
   * and resolves when it ends; work added while it runs is done by the same loop.
   *
   * The loop clears its "running" slot in the same synchronous step as its last check for work, so a call that
   * comes after that check starts a new loop instead of joining one that has finished. The first await lets
   * the slot be filled before the loop could end.
   */
  function writeLoop(pending: () => boolean, step: () => Promise<void>): () => Promise<void> {
    let running: Promise<void> | null = null;
    const loop = async () => {
      await Promise.resolve();
      let delay = env.denial.retryMs;
      let failures = 0;
      while (pending() && failures < DENIAL_WRITE_ATTEMPTS) {
        try {
          await step();
        } catch {
          failures += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 2;
        }
      }
      running = null;
    };
    return () => (running ??= loop());
  }

  /**
   * The cached copy of a cover, unless the worker isn't sure the account is allowed: the refusal while a
   * denial is known (latched but not yet written, or in the record); nothing while a 403 is still being
   * classified, while the memory or durable gate holds covers back (`coverGateBlocks`: an unresolved 403, or
   * a request an earlier run of the worker left open), while the record or the gate can't be read, or when
   * this request couldn't be entered in the durable gate (`durable` is null) before it was sent. Once an
   * observation is written, the record alone decides, so a page's later clear of it takes effect here too.
   * The denial checks come after the cache read, and reading the record and the gate is the last await, so a
   * denial or gate change committed while the cache answered still refuses the copy.
   */
  async function cached(
    cache: CacheLike,
    key: string,
    durable: number | null,
  ): Promise<Response | undefined> {
    const hit = await cache.match(key);
    if (!hit || durable === null) return undefined;
    let recorded: boolean;
    let gate: CoverGate;
    try {
      [recorded, gate] = await Promise.all([env.denial.isDenied(), env.gate.read()]);
    } catch {
      return undefined;
    }
    if (recorded || unwritten.size > 0) return deniedResponse();
    if (classifying > 0 || coverGateBlocks(memoryGate, run) || coverGateBlocks(gate, run)) return undefined;
    return hit;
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

  return { install, navigation, cover, heard, message };
}

/** The first element of a set, in insertion order. */
function first<T>(set: ReadonlySet<T>): T | undefined {
  for (const value of set) return value;
  return undefined;
}

function isHtml(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html");
}
