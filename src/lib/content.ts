import { log, errorName } from "@/src/lib/diagnostics.ts";
/**
 * Loads content files from the content API (`/api/content/<bucket key>`) and reads them with the shared
 * readers (shared/content.ts, "Reading"): a file in a newer format than this build knows, or one that isn't the
 * expected kind of object, is refused; anything else is passed on as published. A refused answer never replaces
 * the memory cache or a stored snapshot.
 *
 * Successful network loads are kept in memory for the rest of the session, so moving between pages doesn't
 * fetch the same file twice; a failed load is forgotten so "Try again" fetches it afresh.
 *
 * Offline fallback: when a load fails because the network is down, the sign-in session has expired or the
 * server errors, the copy in the downloads database is used instead (a downloaded chapter, or the snapshot of
 * the library or a manifest taken the last time it loaded online). Stored copies are read with the same
 * readers, since an older app wrote them. Fallback results are never put in the memory cache, so the next load
 * tries the network again and picks up fresh content as soon as it is reachable. A missing file (404), an
 * invalid one or one in a newer format never falls back: those answers come from the server itself.
 *
 * The fallback and the snapshots exist only inside the Android app (offline/enabled.ts). Elsewhere no snapshot
 * is saved and no stored copy is read, so a failed load fails as it is; the stored data stays for the app.
 *
 * Denied account (src/state/denial.ts): the Worker's owner denial latches the sticky denial flag the moment
 * it is classified, before the database write that records it, so a stored copy can never be served while
 * that write is pending. While the flag is set, loads return the denial without touching the memory cache or
 * the stored copies, and a denial never falls back to a stored copy. Stored copies are also held back while
 * the page can't be sure of the denial state (`isBlocked`), and the state is checked again once a stored copy
 * has been read. A 2xx answer clears the flag only if nothing about denials changed since the request was
 * sent; any other 403 (not the owner denial) is a plain server failure.
 *
 * Requests use `redirect: "manual"`: with an expired session, Cloudflare Access redirects API requests to its
 * sign-in page, and following that redirect would fetch the sign-in page as if it were content.
 *
 * Each request has a deadline (`CONTENT_TIMEOUT_MS`) covering the response and its whole body, so a stalled
 * connection fails like a dropped one: the stored copy if there is one, otherwise `offline`. A download's own
 * cancel stays a cancel (an AbortError), never reported as a timeout.
 */
import {
  LIBRARY_KEY,
  isContentKey,
  chapterKey,
  coverKey,
  manifestKey,
  readChapter,
  readLibrary,
  readManifest,
  type ParseResult,
} from "@/shared/content.ts";
import type { ChapterFile, Lang, Library, NovelManifest } from "@/shared/schema.ts";
import { DeadlineError, withDeadline } from "@/src/lib/deadline.ts";
import { offlineDb, type OfflineDb } from "@/src/offline/db.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { API_HEADERS, refusalOf } from "@/src/lib/refusal.ts";
import { isNetworkFailure, reportAuthenticated, reportConnection } from "@/src/state/connection.ts";
import { getDenial } from "@/src/state/denial.ts";

export const CONTENT_PATH = "/api/content/";
/** How long a content request, body included, may take before it counts as offline. */
export const CONTENT_TIMEOUT_MS = 10_000;

/**
 * Why a load failed:
 * - `missing`: the file doesn't exist (404);
 * - `newer`: the file uses a content format this build doesn't know, so a reload should pick up a newer app;
 * - `invalid`: the file exists but failed the checks;
 * - `offline`: the network is unreachable and there is no downloaded copy;
 * - `session`: the sign-in session has expired and there is no downloaded copy;
 * - `denied`: the server refuses this account (signed in, but not allowed) and there is no downloaded copy;
 * - `failed`: the server failed; trying again may work.
 */
export type ContentErrorKind = "missing" | "newer" | "invalid" | "offline" | "session" | "denied" | "failed";

export class ContentError extends Error {
  /** Whether a stored copy may stand in for this failure; false lets the error through even for kinds that usually fall back. */
  readonly fallback: boolean;
  status?: number;

  constructor(
    readonly kind: ContentErrorKind,
    message: string,
    options?: ErrorOptions & { fallback?: boolean },
  ) {
    super(message, options);
    this.name = "ContentError";
    this.fallback = options?.fallback ?? true;
  }
}

/** A parsed file with the size of its JSON as downloaded, in bytes. */
export interface Fetched<T> {
  value: T;
  size: number;
  status?: number;
}

/**
 * Fetches and checks one content file from the network, bypassing the memory cache and the downloads
 * (downloads use this directly, so they always store what the server has now). Reports the connection state.
 * `signal` is the caller's own cancel; the deadline runs on a separate internal signal. With `quiet`, failures
 * (offline, an expired sign-in) aren't reported to the connection state, so they show no notice and start no
 * renewal; answers that work, and the owner denial, are still reported.
 */
export async function fetchContent<T>(
  key: string,
  parse: (data: unknown) => ParseResult<T>,
  signal?: AbortSignal,
  timeoutMs: number = CONTENT_TIMEOUT_MS,
  quiet = false,
): Promise<Fetched<T>> {
  const progress: Progress = { classifying403: false };
  try {
    const reportFailure = quiet ? () => undefined : reportConnection;
    // What the page knew about denials when this request was sent; only its success may clear them (denial.ts).
    const seen = getDenial().stamp();
    let text: string;
    try {
      text = await withDeadline(timeoutMs, signal, (deadline) =>
        fetchText(key, deadline, signal, progress, reportFailure),
      );
    } catch (error) {
      if (!(error instanceof DeadlineError)) throw error;
      // The server answered 403 but its body never said whether it is the owner denial. That may be a denial,
      // so it is reported as a failure no stored copy stands in for; it isn't classified, so not as denied.
      if (progress.classifying403)
        throw new ContentError("failed", `${key}: 403 whose body didn't arrive`, {
          cause: error,
          fallback: false,
        });
      reportFailure("offline");
      throw new ContentError("offline", `${key}: timed out`, { cause: error });
    }
    // An authorised answer, read in full, clears the denial flag, but only if nothing about denials changed
    // after this request was sent. The flag changes synchronously; the database clear runs on its own.
    void getDenial().confirmAuthorised(seen);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new ContentError("invalid", `${key} is not JSON`, { cause: error });
    }
    const result = parse(data);
    if (!result.ok) {
      console.warn(`Content check failed for ${key}`, result.errors);
      throw new ContentError(result.newer ? "newer" : "invalid", result.errors.join("; "));
    }
    return {
      value: result.value,
      size: new TextEncoder().encode(text).length,
      ...(progress.status === undefined ? {} : { status: progress.status }),
    };
  } catch (error) {
    if (error instanceof ContentError) {
      if (progress.status !== undefined) error.status = progress.status;
      log(
        "content",
        "load failed",
        {
          key: isContentKey(key) ? key : undefined,
          status: progress.status,
          kind: error.kind,
          error: errorName(error.cause),
          ms: error.cause instanceof DeadlineError ? timeoutMs : undefined,
        },
        "warn",
      );
    }
    throw error;
  }
}

/** How far `fetchText` got, read by `fetchContent` when the deadline wins. */
interface Progress {
  status?: number;
  /** A 403 arrived and its body is still being read to classify it. */
  classifying403: boolean;
}

/**
 * The request, its refusal check and its body, under `fetchContent`'s deadline. `deadline` aborts on the
 * deadline or the caller's cancel; `cancel` is the caller's own signal, so an abort it caused is passed on as
 * it is. Nothing here waits on the downloads database: the owner denial is latched synchronously and its
 * write runs on its own, so the deadline only covers the network.
 */
async function fetchText(
  key: string,
  deadline: AbortSignal,
  cancel: AbortSignal | undefined,
  progress: Progress,
  reportFailure: (failure: "offline" | "session") => void,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(CONTENT_PATH + key, {
      headers: { ...API_HEADERS, accept: "application/json" },
      credentials: "same-origin",
      redirect: "manual",
      signal: deadline,
    });
  } catch (error) {
    if (cancel?.aborted || deadline.aborted) throw error;
    if (isNetworkFailure(error)) reportFailure("offline");
    throw new ContentError("offline", "network error", { cause: error });
  }
  progress.status = response.status;
  progress.classifying403 = response.status === 403;
  const refusal = await refusalOf(response);
  progress.classifying403 = false;
  if (refusal === "session") {
    reportFailure("session");
    throw new ContentError("session", `${key}: sign-in expired`);
  }
  if (refusal === "unreadable") {
    // A 403 that may have been the owner denial: no stored copy stands in for it, and it isn't a denial.
    throw new ContentError("failed", `${key}: 403 whose body couldn't be read`, { fallback: false });
  }
  if (refusal === "denied") {
    // Latched before this throws, so the caller sees the denial even if the deadline wins the race.
    void getDenial().reportDenied();
    throw new ContentError("denied", `${key}: access denied`);
  }
  reportConnection("online");
  if (response.status === 404) throw new ContentError("missing", `${key} not found`);
  if (!response.ok) throw new ContentError("failed", `${key}: HTTP ${String(response.status)}`);
  // A 2xx from the Worker, which only answers so after checking the Access token: the sign-in works.
  reportAuthenticated();
  // Reading the body can fail on its own when the connection drops mid-transfer; that is a network failure,
  // not a bad file, so it falls back like any other offline error.
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (cancel?.aborted || deadline.aborted) throw error;
    if (isNetworkFailure(error)) reportFailure("offline");
    throw new ContentError("offline", `${key}: connection lost while reading`, { cause: error });
  }
  return text;
}

/**
 * Requests started by `backgroundChapter`, which don't report their failures themselves (`quiet`). A caller
 * that isn't a background load and joins one reports its failure instead (`reportJoinedFailure`), so a page or
 * a manual download still shows the offline notice or starts the sign-in renewal.
 */
const quietRequests = new WeakSet<Promise<unknown>>();

/**
 * Reports an offline or expired-sign-in failure of a quiet request, for a caller that reports failures. An
 * offline failure is reported only when it is one `fetchContent` itself would report: a network failure or
 * the deadline. Other errors are classed as offline for the stored-copy fallback without meaning the
 * connection is down.
 */
function reportJoinedFailure(error: unknown): void {
  if (!(error instanceof ContentError)) return;
  if (error.kind === "session") reportConnection("session");
  else if (
    error.kind === "offline" &&
    (isNetworkFailure(error.cause) || error.cause instanceof DeadlineError)
  )
    reportConnection("offline");
}

/** Failures the downloaded copy stands in for. */
const FALLBACK_KINDS: ReadonlySet<ContentErrorKind> = new Set(["offline", "session", "failed"]);

const deniedError = (key: string) => {
  log("content", "access denied", { key: isContentKey(key) ? key : undefined }, "warn");
  return new ContentError("denied", `${key}: access denied`);
};

// Bound the counters to the four sources, independent of how many chapters are read.
const hits = { memory: 0, stored: 0, network: 0, fallback: 0 };
function sampleSource(source: keyof typeof hits) {
  const count = ++hits[source];
  if (count === 1 || count % 20 === 0) log("content", "loads", { source, count });
}

/** Where a file's stored copy lives, and how to refresh it after a successful network load. */
interface Stored {
  read: (db: OfflineDb) => Promise<unknown>;
  /** Saves the fresh copy; only library and manifest snapshots are refreshed on every load. */
  save?: (db: OfflineDb, value: unknown, size: number) => Promise<void>;
  /** The stored copy only when it was saved with exactly version tag `rev` (chapters; see `load`). */
  current?: (db: OfflineDb, rev: string) => Promise<unknown>;
}

/**
 * Network answers kept for the session, and requests in flight, by file key. A chapter loaded for a known
 * version tag is kept under its key and tag (`memoryKey`), so a load for another version never shares a
 * request or an answer made for an older one.
 */
const memory = new Map<string, Promise<Fetched<unknown>>>();
let db: OfflineDb = offlineDb;

/** How many finished background answers the memory cache keeps (`backgroundChapter`). */
export const BACKGROUND_KEEP = 6;
/**
 * Memory entries made by background loads that have finished and no page has used yet, oldest first. Only
 * the newest `BACKGROUND_KEEP` stay cached; a page's load that uses one takes it off this list, so text on
 * screen is never evicted, and a pending entry isn't listed until it finishes, so it is never evicted either.
 */
const background: string[] = [];
/** Memory entries a page has used, so a background answer that finishes later is never listed for eviction. */
const used = new Set<string>();

/** Marks a memory entry as used by a page and takes it off the background list. */
function claim(cacheKey: string): void {
  used.add(cacheKey);
  const index = background.indexOf(cacheKey);
  if (index >= 0) background.splice(index, 1);
}

const memoryKey = (key: string, rev: string | undefined): string => (rev ? `${key}\n${rev}` : key);

async function readStored<T>(
  key: string,
  parse: (data: unknown) => ParseResult<T>,
  read: (db: OfflineDb) => Promise<unknown>,
) {
  try {
    const data = await read(db);
    if (data === undefined) return null;
    const result = parse(data);
    if (result.ok) return result.value;
    console.warn(`Stored copy of ${key} failed its check`, result.errors);
  } catch (error) {
    console.warn(`Couldn't read the stored copy of ${key}`, error);
  }
  return null;
}

/**
 * Loads a file. Inside the Android app, a chapter whose stored copy was saved with the version tag `rev` (the
 * manifest's current tag for it) is read from the downloads database without any network request. Otherwise:
 * the memory cache or a request already in flight when the denial state is sure, a fresh request otherwise,
 * and the stored copy (any version) on the failures it stands in for.
 *
 * Stored copies follow the denial state (denial.ts): none is read or returned while the account is denied or
 * while the state is unsure (`isBlocked`). Both are checked again after the stored read whatever it found, so
 * a denial heard of meanwhile is answered as a denial with no request, and a state that turned unsure sends a
 * fresh request instead of using the copy or anything cached. A stored hit makes no request, so it reports
 * nothing about the connection or the sign-in.
 *
 * The memory cache and shared requests hold answers the server gave earlier, possibly before a denial this
 * page has heard of without reading the record yet. While the state is unsure, they are skipped and a fresh
 * request goes out, whose answer the server decides now. An earlier answer is also checked again when it
 * arrives: if the state has become unsure meanwhile, the file is loaded afresh instead.
 */
async function load<T>(
  key: string,
  parse: (data: unknown) => ParseResult<T>,
  stored: Stored,
  rev?: string,
): Promise<T> {
  const denial = getDenial();
  // The mirror is filled from the stored record first, so a page opened while denied never shows content.
  await denial.ready();
  if (denial.isDenied()) throw deniedError(key);
  const current = stored.current;
  // Network-first holds while a Try again is waiting for its load or any load it started is still out, so a load
  // that overlaps them (a second mount of the same page, or another version of the file) still goes to the network
  // instead of reading the downloaded copy Try again meant to skip.
  const retry = networkFirst.get(key);
  if (retry) {
    retry.armed = Math.max(0, retry.armed - 1);
    retry.pending += 1;
    const network = loadFromNetwork(key, parse, stored, rev);
    const settled = () => {
      retry.pending -= 1;
      if (retry.pending === 0 && retry.armed === 0 && networkFirst.get(key) === retry)
        networkFirst.delete(key);
    };
    network.then(settled, settled);
    return network;
  }
  if (rev && current && downloadsEnabled() && !denial.isBlocked()) {
    const copy = await readStored(key, parse, (store) => current(store, rev));
    // Checked again whatever the read found: a denial (from another tab, the service worker or another
    // request) or an unsure state can arrive while IndexedDB answers.
    if (getDenial().isDenied()) throw deniedError(key);
    if (copy !== null && !getDenial().isBlocked()) {
      sampleSource("stored");
      return copy;
    }
  }
  return loadFromNetwork(key, parse, stored, rev);
}

/** The network part of `load`: the memory cache or a shared request when sure, else a fresh request. */
function loadFromNetwork<T>(
  key: string,
  parse: (data: unknown) => ParseResult<T>,
  stored: Stored,
  rev: string | undefined,
): Promise<T> {
  const cacheKey = memoryKey(key, rev);
  let network = getDenial().isBlocked()
    ? undefined
    : (memory.get(cacheKey) as Promise<Fetched<T>> | undefined);
  claim(cacheKey);
  const fresh = !network;
  sampleSource(fresh ? "network" : "memory");
  if (!network) {
    const started = fetchContent(key, parse);
    network = started;
    memory.set(cacheKey, started);
    started.then(
      ({ value, size }) => {
        // The snapshot is saved only once a page has shown this answer (`keepSnapshot`): files are read as
        // published, so an answer can pass the read and still fail to render, and it must not replace a copy that
        // works offline. Only the Android app keeps snapshots (offline/enabled.ts), since only it reads them.
        const save = stored.save;
        if (save && downloadsEnabled())
          unsaved.set(key, () => {
            // A full or unavailable database just leaves the older snapshot.
            save(db, value, size).catch(() => undefined);
          });
      },
      () => {
        // Only this request's own entry: a fresh request may have replaced it meanwhile.
        if (memory.get(cacheKey) === started) memory.delete(cacheKey);
      },
    );
  }
  // Every caller gets the fallback, including ones that joined a request already in flight.
  const joined = network;
  return network.then(
    ({ value }) => {
      // Denied while the request was out (by another tab, the service worker or another request).
      if (getDenial().isDenied()) throw deniedError(key);
      // An answer this call didn't ask for, and the state turned unsure: ask the server again.
      if (!fresh && getDenial().isBlocked()) return load(key, parse, stored, rev);
      return value;
    },
    async (error: unknown) => {
      if (!fresh && quietRequests.has(joined)) reportJoinedFailure(error);
      if (!(error instanceof ContentError) || !FALLBACK_KINDS.has(error.kind) || !error.fallback) throw error;
      // Stored copies are held back while denied, and while the denial record is unknown (denial.ts).
      if (getDenial().isDenied()) throw deniedError(key);
      if (getDenial().isBlocked()) throw error;
      // Outside the Android app stored copies are never read, so the failure stands as it is.
      if (!downloadsEnabled()) throw error;
      // Any stored version stands in here, not only the current one: an older copy beats no text offline.
      const copy = await readStored(key, parse, stored.read);
      // Checked again after the read: a denial can arrive (from another tab, the service worker or another
      // request) while IndexedDB answers, and the copy must not be returned then.
      if (getDenial().isDenied()) throw deniedError(key);
      if (getDenial().isBlocked()) throw error;
      if (copy === null) throw error;
      sampleSource("fallback");
      return copy;
    },
  );
}

/** Snapshots waiting for a page to show their answer, by file key; see `keepSnapshot`. */
const unsaved = new Map<string, () => void>();

/**
 * Saves the snapshot of the library or a manifest from its latest network answer, once the page showing it has
 * rendered. Pages call it from an effect, which runs only after a successful render, so an answer that made the
 * page fail never replaces the stored copy.
 */
export function keepSnapshot(key: string): void {
  const save = unsaved.get(key);
  unsaved.delete(key);
  save?.();
}

/**
 * Files whose loads skip the stored current copy and ask the network first; see `forgetContent`. `armed` counts the
 * Try agains no load has taken up yet (each load takes up one), and `pending` counts those loads still out. The
 * entry goes once nothing is armed or pending, so a Try again made while an earlier retry's load is still out, or
 * before that load has started, is never lost.
 */
const networkFirst = new Map<string, { armed: number; pending: number }>();

/**
 * Forgets the session's copy of one file (every version tag) and any snapshot still waiting to be saved from it, so
 * the next load asks the server again. Used by "Try again" after an area failed to show the file. The next load
 * also skips a downloaded copy that would otherwise be read first (the copy that may have just failed); it still
 * stands in if the network fails, under the usual denial rules.
 */
export function forgetContent(key: string): void {
  const retry = networkFirst.get(key);
  if (retry) retry.armed += 1;
  else networkFirst.set(key, { armed: 1, pending: 0 });
  unsaved.delete(key);
  for (const cached of [...memory.keys()])
    if (cached === key || cached.startsWith(`${key}\n`)) {
      memory.delete(cached);
      claim(cached);
      used.delete(cached);
    }
}

const snapshot = (key: string): Stored => ({
  read: async (store) => (await store.getSnapshot(key))?.data,
  save: (store, value, size) => store.putSnapshot(key, value, size),
});

export const loadLibrary = (): Promise<Library> => load(LIBRARY_KEY, readLibrary, snapshot(LIBRARY_KEY));

/**
 * Reads a manifest fetched for `slug`: besides `readManifest`, the file must name that same slug. The novel's
 * pages, downloads and saved places are all keyed by the slug in the address, so a manifest for another novel
 * at this key would mix two novels' data.
 */
export function readManifestFor(slug: string) {
  return (data: unknown): ParseResult<NovelManifest> => {
    const result = readManifest(data);
    if (result.ok && result.value.slug !== slug)
      return { ok: false, newer: false, errors: [`names another novel than ${slug}`] };
    return result;
  };
}

export const loadManifest = (slug: string): Promise<NovelManifest> =>
  load(manifestKey(slug), readManifestFor(slug), snapshot(manifestKey(slug)));
/**
 * The version tag the upload tool gives a chapter file: the first 16 hex digits of the SHA-256 of
 * `JSON.stringify(file)`, the exact body it uploads. Parsing that body again gives the same object with its keys
 * in the same order, so a stored copy hashes to the tag of the text it holds.
 */
export async function chapterRev(file: unknown): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(file))),
  );
  return Array.from(digest.subarray(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Loads one language of a chapter. `rev` is the manifest's current version tag for that file: inside the
 * Android app, a stored copy saved with that tag is shown without asking the server (see `load`).
 *
 * The tag a download is saved with is the one its manifest gave, not one read from the text received: chapter
 * files are replaced at fixed keys before their manifest, so a download made between the two (or before a
 * rollback) can hold other text under that tag. A stored copy is therefore used first only when its own text
 * hashes to `rev`; otherwise it loads from the network as usual and the copy stays the offline fallback.
 */
export const loadChapter = (slug: string, id: string, lang: Lang, rev?: string): Promise<ChapterFile> =>
  load(
    chapterKey(slug, id, lang),
    readChapter,
    {
      read: async (store) => (await store.getChapterData(slug, id, lang))?.data,
      current: async (store, tag) => {
        const data = (await store.getCurrentChapter(slug, id, lang, tag))?.data;
        return data !== undefined && (await chapterRev(data)) === tag ? data : undefined;
      },
    },
    rev,
  );
export const coverUrl = (slug: string, key: string): string => CONTENT_PATH + coverKey(slug, key);

/**
 * One language of a chapter from the network only, for background loading and the automatic saves built on
 * it (prefetch.ts): a request already in flight or answered this session for the same key and version tag is
 * joined, so a file the page has already loaded costs no request, and anything else goes out once and is kept
 * in the memory cache for the page to use. Unlike `loadChapter` it never reads or returns a stored copy, so
 * what it gives can be saved as the version `rev` names; and it returns the parsed file with its byte size.
 *
 * Denial: like `load`, it waits for the denial state, refuses while denied, and skips cached answers while the
 * state is unsure. The caller checks the state again before saving anything.
 *
 * Its requests are quiet: an offline or expired-sign-in failure isn't reported to the connection state. With
 * `report` (manual downloads), such a failure is reported once this call sees it, as `fetchContent` would;
 * `report` may be the caller's cancel signal, and then nothing is reported once it has aborted.
 *
 * A finished answer no page has used goes on the background list, which keeps at most `BACKGROUND_KEEP` of
 * them; older ones are dropped from the memory cache.
 */
export async function backgroundChapter(
  slug: string,
  id: string,
  lang: Lang,
  rev: string | undefined,
  report: boolean | AbortSignal = false,
): Promise<Fetched<ChapterFile>> {
  const key = chapterKey(slug, id, lang);
  const denial = getDenial();
  await denial.ready();
  if (denial.isDenied()) throw deniedError(key);
  const cacheKey = memoryKey(key, rev);
  const cached = denial.isBlocked()
    ? undefined
    : (memory.get(cacheKey) as Promise<Fetched<ChapterFile>> | undefined);
  // A joined request is checked against the denial state once it answers, the same as a new one.
  sampleSource(cached ? "memory" : "network");
  const request = cached ?? startBackground(key, cacheKey);
  let fetched: Fetched<ChapterFile>;
  try {
    fetched = await request;
  } catch (error) {
    // A caller that passed its cancel signal reports only while it still waits for the answer.
    const reporting = typeof report === "boolean" ? report : !report.aborted;
    if (reporting && quietRequests.has(request)) reportJoinedFailure(error);
    throw error;
  }
  if (getDenial().isDenied()) throw deniedError(key);
  return fetched;
}

/** Starts the network request for `backgroundChapter` and puts it in the memory cache. */
function startBackground(key: string, cacheKey: string): Promise<Fetched<ChapterFile>> {
  // Quiet: a background file that fails shows nothing; the page's own loads report the connection state.
  const started = fetchContent(key, readChapter, undefined, CONTENT_TIMEOUT_MS, true);
  quietRequests.add(started);
  memory.set(cacheKey, started);
  started.then(
    () => {
      if (memory.get(cacheKey) !== started || used.has(cacheKey)) return;
      background.push(cacheKey);
      while (background.length > BACKGROUND_KEEP) {
        const oldest = background.shift();
        if (oldest !== undefined) memory.delete(oldest);
      }
    },
    () => {
      if (memory.get(cacheKey) === started) memory.delete(cacheKey);
    },
  );
  return started;
}

/**
 * One language of a chapter fetched afresh, bypassing the memory cache, for a manual download of a file
 * without a version tag. It applies `backgroundChapter`'s denial checks: waits for the denial state, refuses
 * while denied, and refuses an answer that arrives once the account is denied.
 */
export async function freshChapter(
  slug: string,
  id: string,
  lang: Lang,
  signal?: AbortSignal,
): Promise<Fetched<ChapterFile>> {
  const key = chapterKey(slug, id, lang);
  const denial = getDenial();
  await denial.ready();
  if (denial.isDenied()) throw deniedError(key);
  const fetched = await fetchContent(key, readChapter, signal);
  if (getDenial().isDenied()) throw deniedError(key);
  return fetched;
}

/**
 * Drops the memory cache's answer for one file at one version tag, so the next load of it asks the server
 * again. Used when an answer turned out not to be the version it was cached under.
 */
export function dropCachedChapter(slug: string, id: string, lang: Lang, rev: string | undefined): void {
  const cacheKey = memoryKey(chapterKey(slug, id, lang), rev);
  memory.delete(cacheKey);
  claim(cacheKey);
  used.delete(cacheKey);
}

/**
 * Forgets the in-memory copies of a chapter, for every version tag, so the next load fetches it again.
 * Called when a newer version of the chapter is downloaded, so a page opened afterwards doesn't show the
 * older text kept from earlier.
 */
export function forgetChapter(slug: string, id: string, lang: Lang): void {
  const key = chapterKey(slug, id, lang);
  // Only the session's copies: a Try again already in progress keeps its state, and none is started here.
  const retry = networkFirst.get(key);
  forgetContent(key);
  if (!retry) networkFirst.delete(key);
  else retry.armed -= 1;
}

/** Clears the session cache; used by tests. */
export function clearContentCache(): void {
  memory.clear();
  unsaved.clear();
  networkFirst.clear();
  background.length = 0;
  used.clear();
}

/** Replaces the downloads database; used by tests. */
export function setContentDb(next: OfflineDb): void {
  db = next;
}
