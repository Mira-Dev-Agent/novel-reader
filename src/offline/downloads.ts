/**
 * Downloading chapters for offline reading, and what each novel has stored.
 *
 * A chapter is downloaded with every language the manifest lists for it, and its files are stored together
 * in one transaction, so a chapter is either fully stored at one version or not changed at all. Each file
 * keeps the manifest's version tag from download time (see status.ts for how updates are detected).
 *
 * Downloads for a novel run as one job with at most `concurrency` chapters in flight. Starting another download
 * while a job runs adds its chapters to that job. Progress (done, failed, which chapters are in flight) is
 * published to subscribers. A job ends:
 * - when every chapter is done: it disappears;
 * - when cancelled: chapters already stored stay, the rest are dropped;
 * - on an error that would fail every remaining chapter (offline, an expired sign-in, no access, storage full
 *   or unavailable): it stops and keeps the error for the page to show;
 * - with chapters that failed on their own (a server error, a file that fails its check): the others finish
 *   and the job keeps the failure.
 * Nothing about a job is saved, so retrying is starting the download again: chapters already stored at their
 * current version are skipped, and only what is missing or changed is fetched.
 *
 * Downloads come from the network, never the stored copies. A file with a version tag goes through
 * `backgroundChapter` (content.ts), which joins a request already in flight or answered this session for the
 * same file and tag (a page's load, or the reader's background loading), so a chapter being loaded isn't
 * fetched twice; one without a tag is always fetched afresh. Cancelling a
 * download stops it waiting; a shared request finishes for its other callers. Storing a chapter drops its old text from the memory cache, so the
 * reader shows the new version. The first download of a session asks the browser to keep the app's storage
 * persistent, so it isn't cleared under storage pressure; downloading doesn't wait for the answer.
 *
 * Deleting chapters first takes them out of a running job and waits for any of them still being written, so
 * nothing finishes storing after it was deleted. When the last chapter of a novel goes, its cover records and
 * download record go with it (`deleteNovelIfEmpty`, which re-counts the stored chapters in the same
 * transaction, so a tab that hasn't seen another tab's new chapters can't delete what that tab still uses).
 * That automatic clean-up never touches the cached cover images themselves, and runs under the novel's
 * download lock, so it can't remove the flags of a download that another tab is still setting up.
 *
 * Tabs keep each other current over a BroadcastChannel: after storing or deleting anything for a novel, a tab
 * posts the novel's slug, and every other tab re-reads that novel's stored chapters, sizes and whole-download
 * flags from the database. A running job stays as it is; only what is stored is re-read. Subscribers are told
 * even when a tab holds nothing for that novel, so the Downloads page's totals stay current.
 *
 * Downloads and explicit deletes across tabs (locks.ts for the locks, db.ts for epochs):
 * - A download holds the novel's download lock from before its setup until its job ends, so every tab can see
 *   which novels have a download running, and a delete can wait until none does.
 * - An explicit delete of a novel's downloads ("Delete all downloads" in its menu, "Delete" on the Downloads
 *   page): stops this tab's requests, job and saving; bumps the novel's download epoch in its own
 *   transaction, before waiting for any lock; posts "stop" so every other tab stops its job, its setup and
 *   its waiting requests for the novel; takes the download lock (waiting for every tab's download to let go)
 *   and then the cover lock; deletes the chapters, records and cached cover images; and releases both.
 * - Every write a download makes checks, in the write's own transaction, that the epoch is still the one the
 *   request captured when it was made: its whole-download flags, each chapter, and each cover record. So a
 *   download that was waiting for the lock, or in setup, or running, when a delete began can't store
 *   anything after it, even if the stop message never reached its tab. A request made after the delete
 *   captures the new epoch and runs normally.
 * - Deleting single chapters (`remove`) moves each chapter's own deletion counter on (db.ts) before waiting for
 *   anything, then deletes every stored language of those chapters from the database itself, not only the
 *   ones this tab knows of. The novel's epoch is left alone, so the novel's other downloads carry on.
 * - Covers are in use while the novel has a chapter stored or a download running. "Clear unused covers" (and
 *   a novel menu's "Delete all downloads") removes the cached images of every other novel.
 *
 * Automatic saves (`captureAutomatic`, `saveAutomatic`; driven by src/lib/prefetch.ts): the reader saves the
 * chapter on screen and the next one as it reads. They aren't part of any job: they never show progress or an
 * error, never resume after a sign-in renewal and don't ask for persistent storage. Each save checks, in its
 * write transaction, both the novel's epoch and the chapter's deletion counter as they were when the save was
 * scheduled, so a delete of the novel or of that chapter, in any tab, wins over it. A save in progress is
 * tracked like a job's chapter, so a delete in this tab waits for it and then deletes what it wrote. Automatic
 * saves store chapter files only; the novel's contents are kept by the reader as it loads them, and its covers
 * are saved by a manual download.
 */
import { log, errorName } from "@/src/lib/diagnostics.ts";
import { useSyncExternalStore } from "react";
import { chapterGroups, manifestKey } from "@/shared/content.ts";
import {
  LANGS,
  type ChapterEntry,
  type ChapterFile,
  type Lang,
  type NovelManifest,
} from "@/shared/schema.ts";
import {
  ContentError,
  backgroundChapter,
  chapterRev,
  dropCachedChapter,
  freshChapter,
  forgetChapter,
  type Fetched,
} from "@/src/lib/content.ts";
import { appCoverStore } from "@/src/offline/covers.ts";
import {
  EpochChangedError,
  isQuotaError,
  offlineDb,
  StorageUnavailableError,
  type ChapterFileToStore,
  type ChapterMeta,
  type ChapterWriteGuard,
  type NovelRecord,
  type OfflineDb,
} from "@/src/offline/db.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { coverLockName, downloadLockName, webLocks, type LockManagerLike } from "@/src/offline/locks.ts";
import {
  chapterStatus,
  downloadableChapters,
  needsDownload,
  partKey,
  type StoredLangs,
} from "@/src/offline/status.ts";

export type DownloadError = "quota" | "storage" | "offline" | "session" | "denied" | "failed";

/** What an automatic save must still find when it writes, read when it is scheduled (db.ts). */
export type AutomaticCapture = ChapterWriteGuard;

export interface JobView {
  running: boolean;
  total: number;
  done: number;
  failed: number;
  /** Chapters being fetched now. */
  active: ReadonlySet<string>;
  /** Chapters waiting their turn. */
  queued: ReadonlySet<string>;
  /** Every chapter the job was asked for, so "Try again" can ask for them again. */
  requested: readonly string[];
  error: DownloadError | null;
}

export interface NovelDownloads {
  /** False until the stored records have been read. */
  loaded: boolean;
  stored: ReadonlyMap<string, StoredLangs>;
  /** Bytes stored for the novel: chapter files and covers. */
  size: number;
  wholeNovel: boolean;
  wholeParts: readonly string[];
  job: JobView | null;
  /** A completed count, or zero for a stop without an error. */
  notice?: number | undefined;
}

export interface NovelUsage {
  slug: string;
  chapters: number;
  size: number;
}

/** The scope a download covers as a whole, so chapters added to it later count as new. */
export type DownloadScope = { novel: true } | { part: string } | null;

export interface DownloadOptions {
  db: OfflineDb;
  /** Fetches one language of a chapter; `rev` is the manifest's version tag for it, when it has one. */
  fetchChapter: (
    slug: string,
    id: string,
    lang: Lang,
    signal: AbortSignal,
    rev?: string,
  ) => Promise<Fetched<unknown>>;
  /**
   * Saves what a novel needs offline besides chapters (manifest snapshot, covers); best effort. `epoch` is
   * the novel's download epoch the job started with; cover writes are dropped once it has moved on.
   */
  saveNovel: (novel: NovelManifest, signal: AbortSignal, epoch: number) => Promise<void>;
  /** Removes a novel's cached cover images; called while holding the novel's cover lock. */
  deleteCovers: (slug: string) => Promise<void>;
  /** Slugs of the novels with cover images in the cache. */
  listCoverSlugs: () => Promise<string[]>;
  /** Cross-tab locks; Web Locks by default. */
  locks?: LockManagerLike;
  /** Asks for persistent storage; called when the first download of the session starts. */
  persist: () => Promise<void>;
  /** Drops a chapter file from any in-memory cache once a new copy is stored. */
  forget?: (slug: string, id: string, lang: Lang) => void;
  /** Messages to and from the app's other tabs; null (or absent) for none. */
  channel?: DownloadChannel | null;
  concurrency?: number;
}

/**
 * Messages between tabs about a novel's downloads: `changed` after anything was stored or deleted, `stop` when
 * an explicit delete begins (every tab stops its job, setup and waiting requests for the novel).
 */
export type DownloadMessage = { type: "changed" | "stop"; slug: string };

/** A channel to the app's other tabs: `post` reaches every other tab, never this one. */
export interface DownloadChannel {
  post: (message: DownloadMessage) => void;
  listen: (handler: (message: DownloadMessage) => void) => void;
}

const CHANNEL_NAME = "novel-reader-downloads";

interface FileInfo {
  rev: string | null;
  size: number;
}

interface Job {
  controller: AbortController;
  chapters: Map<string, ChapterEntry>;
  queue: string[];
  /** Chapters in flight, each with its own controller so one can be cancelled alone. */
  active: Map<string, AbortController>;
  requested: string[];
  total: number;
  done: number;
  failed: Set<string>;
  error: DownloadError | null;
  running: boolean;
  /** The novel's download epoch when the request that started the job was made. */
  epoch: number;
  /** The manifest the job downloads from, so a job stopped by an expired session can be resumed; null if it never ran. */
  novel: NovelManifest | null;
  /** `DownloadManager.sessionRenewals` when the job stopped on an expired session. */
  sessionRenewals: number;
}

/** A download request until its setup ends; cancelled by a stop (this tab's delete, or another tab's). */
interface Token {
  cancelled: boolean;
}

/** This tab's hold on a novel's download lock, shared by every request and job of the novel in this tab. */
interface Session {
  /** Settles once the lock is granted; rejects if it can't be requested. */
  acquired: Promise<void>;
  /** Setups waiting for the lock or running under it. */
  tasks: Set<Promise<void>>;
}

/** Saving a novel's manifest snapshot and covers alongside a job; it can outlast the job. */
interface Saving {
  controller: AbortController;
  /** Settles (never rejects) once saving is over. */
  done: Promise<void>;
}

interface NovelState {
  loaded: boolean;
  /** The database couldn't be read, so nothing can be stored. */
  unavailable: boolean;
  files: Map<string, Map<Lang, FileInfo>>;
  coverSize: number;
  wholeNovel: boolean;
  wholeParts: string[];
  job: Job | null;
  notice?: number | undefined;
  savings: Set<Saving>;
  view: NovelDownloads;
  /** Moves on every change this tab makes to `files`, `coverSize` or the flags; see `reload`. */
  revision: number;
  /** The re-read from the database that is running, if any; `reloadAgain` asks it to read once more. */
  reloading: Promise<void> | null;
  reloadAgain: boolean;
}

/** What the database holds for one novel. */
interface StoredState {
  files: Map<string, Map<Lang, FileInfo>>;
  coverSize: number;
  wholeNovel: boolean;
  wholeParts: string[];
}

const EMPTY: NovelDownloads = {
  loaded: false,
  stored: new Map(),
  size: 0,
  wholeNovel: false,
  wholeParts: [],
  job: null,
};

export class DownloadManager {
  private readonly novels = new Map<string, NovelState>();
  private readonly loads = new Map<string, Promise<NovelState>>();
  /**
   * Chapters in flight by `slug/id`, each settling once its worker has finished with it. A chapter can be in
   * flight more than once (cancelled, then downloaded again before the first write ended), so each key holds
   * every such run.
   */
  private readonly inflight = new Map<string, Set<Promise<void>>>();
  private readonly listeners = new Set<() => void>();
  private readonly concurrency: number;
  private persisted = false;
  /** Change counter for the Downloads screen, which re-reads the totals when it moves. */
  private version = 0;
  private readonly locks: LockManagerLike;
  /** Download requests per slug that haven't finished their setup. */
  private readonly tokens = new Map<string, Set<Token>>();
  /** This tab's hold on each novel's download lock, while it has one or waits for one. */
  private readonly sessions = new Map<string, Session>();
  /** Job runs per slug, each settling once its workers have finished (a stopped job's too). */
  private readonly runs = new Map<string, Set<Promise<void>>>();
  /** Novels whose first read was running when another tab changed them; read again once it ends. */
  private readonly staleLoads = new Set<string>();
  /** How many sign-in renewals this tab has been told of (`resumeSessionStops`). */
  private sessionRenewals = 0;

  constructor(private readonly options: DownloadOptions) {
    this.concurrency = options.concurrency ?? 3;
    this.locks = options.locks ?? webLocks();
    options.channel?.listen((message) => {
      if (message.type === "stop") {
        log("download", "cross-tab stop", { slug: message.slug }, "warn");
        void this.stopLocal(message.slug);
      } else void this.reload(message.slug);
    });
  }

  private post(message: DownloadMessage): void {
    try {
      this.options.channel?.post(message);
    } catch {
      // A closed channel: other tabs refresh on their next load of the novel, and the epoch checks still
      // keep their downloads from writing after a delete.
    }
  }

  /** Tells the other tabs that what is stored for a novel changed. */
  private announce(slug: string): void {
    this.post({ type: "changed", slug });
  }

  /** Reads a novel's stored chapters, cover sizes and whole-download flags. */
  private async readStored(slug: string): Promise<StoredState> {
    const [meta, record, covers] = await Promise.all([
      this.options.db.listChapterMeta(slug),
      this.options.db.getNovel(slug),
      this.options.db.listCovers(slug),
    ]);
    const files = new Map<string, Map<Lang, FileInfo>>();
    for (const m of meta) addFile(files, m);
    return {
      files,
      coverSize: covers.reduce((sum, c) => sum + c.size, 0),
      wholeNovel: record?.wholeNovel ?? false,
      wholeParts: [...(record?.wholeParts ?? [])],
    };
  }

  /**
   * Re-reads a loaded novel's stored state from the database in place, keeping its job and savings; a
   * novel this tab hasn't loaded is read fresh on its first use anyway.
   *
   * A change this tab makes while the read is running may or may not be in what the read returns, so when
   * `revision` moved during the read, the result is dropped and the read runs again. Calls made while a
   * read runs are folded into one more read after it, and settle together with it.
   *
   * For a novel with no per-novel state here, subscribers are still told that something changed, since the
   * Downloads page's totals (`usage`) cover every novel. A novel whose first read is still running may have
   * read the database before the change, so it is marked to be read again once that read ends.
   */
  private reload(slug: string): Promise<void> {
    const state = this.novels.get(slug);
    if (!state || state.unavailable) {
      if (this.loads.has(slug)) this.staleLoads.add(slug);
      this.notify();
      return Promise.resolve();
    }
    if (state.reloading) {
      state.reloadAgain = true;
      return state.reloading;
    }
    const reading = (async () => {
      try {
        do {
          state.reloadAgain = false;
          const before = state.revision;
          const stored = await this.readStored(slug);
          if (state.revision !== before) {
            state.reloadAgain = true;
            continue;
          }
          state.files = stored.files;
          state.coverSize = stored.coverSize;
          state.wholeNovel = stored.wholeNovel;
          state.wholeParts = stored.wholeParts;
        } while (state.reloadAgain);
      } catch (error) {
        log("download", "reload failed", { slug, error: errorName(error) }, "warn");
        console.warn("Couldn't re-read the downloads", error);
      } finally {
        state.reloading = null;
      }
      this.emit(slug);
    })();
    state.reloading = reading;
    return reading;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  /** A novel's downloads; starts reading them from the database the first time. */
  get(slug: string): NovelDownloads {
    const state = this.novels.get(slug);
    if (state) return state.view;
    void this.load(slug);
    return EMPTY;
  }

  private emit(slug: string): void {
    const state = this.novels.get(slug);
    if (state) state.view = viewOf(state);
    this.notify();
  }

  /** Moves the change counter on and tells every subscriber. */
  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  private load(slug: string): Promise<NovelState> {
    const known = this.novels.get(slug);
    if (known) return Promise.resolve(known);
    let loading = this.loads.get(slug);
    if (!loading) {
      loading = (async () => {
        const state: NovelState = {
          loaded: true,
          unavailable: false,
          files: new Map(),
          coverSize: 0,
          wholeNovel: false,
          wholeParts: [],
          job: null,
          savings: new Set(),
          view: EMPTY,
          revision: 0,
          reloading: null,
          reloadAgain: false,
        };
        try {
          Object.assign(state, await this.readStored(slug));
        } catch (error) {
          // Without a database nothing is stored; download() reports it instead of fetching.
          console.warn("Couldn't read the downloads", error);
          state.unavailable = true;
        }
        this.novels.set(slug, state);
        this.loads.delete(slug);
        this.emit(slug);
        // Another tab changed the novel while this read ran; the read may predate that change.
        if (this.staleLoads.delete(slug)) void this.reload(slug);
        return state;
      })();
      this.loads.set(slug, loading);
    }
    return loading;
  }

  /**
   * Downloads the given chapters of a novel, skipping those already stored at their current version.
   * `scope` records that the whole novel or a whole part was chosen, so the novel page can offer chapters
   * added to it later. Resolves when this call's chapters are queued (or the request was dropped), not when
   * they finish.
   *
   * A request goes through these steps, so that an explicit delete in any tab can't be undone by it:
   * 1. A cancel token is registered before the first await, so a delete in this tab, or the stop message of
   *    a delete in another, cancels the request whatever it is waiting for.
   * 2. The novel's download epoch is captured.
   * 3. Setup (`setup`) runs holding the novel's download lock (`withDownloadLock`).
   */
  async download(novel: NovelManifest, ids: readonly string[], scope: DownloadScope = null): Promise<void> {
    const slug = novel.slug;
    log("download", "request", {
      slug,
      requested: ids.length,
      scope: scope ? ("novel" in scope ? "novel" : "part") : "chapters",
    });
    const token = this.addToken(slug);
    try {
      let epoch: number | null = null;
      try {
        epoch = await this.options.db.getEpoch(slug);
      } catch (error) {
        log("download", "epoch unavailable", { slug, error: errorName(error) }, "error");
        // Reported below as unavailable storage.
      }
      let state = await this.load(slug);
      if (state.unavailable && !state.job?.running) {
        // The database may have become available since (another tab finished an upgrade): read it again.
        this.novels.delete(slug);
        state = await this.load(slug);
      }
      if (state.unavailable || epoch === null) {
        if (isCancelled(token)) {
          this.quietStop(slug, "cancel-storage");
          return;
        }
        log(
          "download",
          "setup stopped",
          { slug, reason: state.unavailable ? "unavailable" : "epoch-null" },
          "error",
        );
        state.notice = undefined;
        state.job = stoppedJob(ids, "storage");
        this.emit(slug);
        return;
      }
      const captured = epoch;
      await this.withDownloadLock(slug, () => this.setup(novel, ids, scope, token, captured));
    } catch (error) {
      this.quietStop(slug, "setup-exception", error);
      console.warn("Couldn't start the download", error);
    } finally {
      this.removeToken(slug, token);
    }
  }

  /**
   * A download request's setup, run while this tab holds the novel's download lock. It checks the token,
   * re-reads what is stored, writes the whole-download flag through a DB method that checks `epoch` in the
   * same transaction, then checks the token and the epoch once more right before starting the job or adding
   * to the running one. Nothing is awaited after that last check, so the job starts only for a request no
   * delete has overtaken. Dropped requests keep their reason in the diagnostics log.
   */
  private async setup(
    novel: NovelManifest,
    ids: readonly string[],
    scope: DownloadScope,
    token: Token,
    epoch: number,
  ): Promise<void> {
    const slug = novel.slug;
    if (isCancelled(token)) {
      this.quietStop(slug, "cancel-lock");
      return;
    }
    const state = await this.load(slug);
    // Another tab may have stored chapters while this request waited for the lock; with no job of this tab
    // running, what is stored is read again so those chapters aren't fetched a second time.
    if (!state.job?.running) await this.reload(slug);
    if (isCancelled(token)) {
      this.quietStop(slug, "cancel-reload");
      return;
    }
    if (scope) {
      try {
        const record =
          "novel" in scope
            ? await this.options.db.setWholeNovel(slug, epoch)
            : await this.options.db.addWholePart(slug, scope.part, epoch);
        this.applyRecord(slug, state, record);
      } catch (error) {
        // Deleted since the request was made: the request is dropped with the rest of the novel's downloads.
        if (error instanceof EpochChangedError) {
          this.quietStop(slug, "record-epoch", error);
          return;
        }
        log("download", "record failed", { slug, error: errorName(error) }, "warn");
        console.warn("Couldn't save the download record", error);
      }
    }
    if (isCancelled(token)) {
      this.quietStop(slug, "cancel-record");
      return;
    }
    let current: number;
    try {
      current = await this.options.db.getEpoch(slug);
    } catch (error) {
      log(
        "download",
        "setup stopped",
        { slug, reason: isCancelled(token) ? "cancel-epoch" : "epoch-read", error: errorName(error) },
        "error",
      );
      if (!isCancelled(token)) {
        state.job = stoppedJob(ids, "storage");
        this.emit(slug);
      }
      return;
    }
    if (isCancelled(token)) {
      this.quietStop(slug, "cancel-epoch");
      return;
    }
    if (current !== epoch) {
      this.quietStop(slug, "epoch-mismatch");
      return;
    }
    const byId = new Map(downloadableChapters(novel).map((c) => [c.id, c]));
    let job = state.job;
    // A running job started before a delete is being stopped; this request doesn't join it.
    if (job?.running && job.epoch !== epoch) {
      this.quietStop(slug, "running-epoch");
      return;
    }
    const busy = new Set(job?.running ? [...job.queue, ...job.active.keys()] : []);
    const wanted = ids.filter((id) => {
      const chapter = byId.get(id);
      return (
        chapter !== undefined && !busy.has(id) && needsDownload(chapter, storedLangs(state.files.get(id)))
      );
    });
    log("download", "selection", {
      slug,
      requested: ids.length,
      wanted: wanted.length,
      busy: busy.size,
      epoch,
    });
    if (!wanted.length) {
      this.quietStop(slug, job?.running ? "already-running" : "nothing-to-do");
      return;
    }
    state.notice = undefined;
    if (job?.running) {
      for (const id of wanted) {
        const chapter = byId.get(id);
        if (chapter) job.chapters.set(id, chapter);
        // A chapter that failed earlier in this job counts again only if it fails again.
        job.failed.delete(id);
      }
      log("download", "extend job", { slug, count: wanted.length });
      job.queue.push(...wanted);
      job.requested.push(...wanted);
      job.total += wanted.length;
      this.emit(slug);
      return;
    }
    job = {
      controller: new AbortController(),
      chapters: new Map(wanted.flatMap((id) => (byId.has(id) ? [[id, byId.get(id) as ChapterEntry]] : []))),
      queue: [...wanted],
      active: new Map(),
      requested: [...wanted],
      total: wanted.length,
      done: 0,
      failed: new Set(),
      error: null,
      running: true,
      epoch,
      novel,
      sessionRenewals: this.sessionRenewals,
    };
    log("download", "job start", { slug, total: job.total, epoch, concurrency: this.concurrency });
    state.job = job;
    this.emit(slug);
    this.track(this.runs, slug, this.run(novel, state, job));
  }

  /**
   * Runs `task` while this tab holds the novel's download lock. The first call requests the lock, waiting
   * while another tab downloads or deletes the novel. Calls made while this tab waits for the lock or holds
   * it join that hold instead of queueing behind it, so a second download in this tab adds to the running
   * job rather than waiting for it to end. The lock is released once no task is left and none of this tab's
   * jobs for the novel is still running (a stopped job counts until its workers have finished).
   */
  private withDownloadLock(slug: string, task: () => Promise<void>): Promise<void> {
    log("download", "lock wait", { slug });
    let session = this.sessions.get(slug);
    if (!session) {
      let grant: () => void = () => undefined;
      let fail: (error: unknown) => void = () => undefined;
      const created: Session = {
        acquired: new Promise<void>((resolve, reject) => {
          grant = resolve;
          fail = reject;
        }),
        tasks: new Set(),
      };
      this.sessions.set(slug, created);
      this.locks
        .request(downloadLockName(slug), async () => {
          grant();
          for (;;) {
            const pending = [...created.tasks, ...(this.runs.get(slug) ?? [])];
            if (!pending.length) break;
            await Promise.allSettled(pending);
          }
          // Removed in the same step as the final check, so a later call starts a new hold rather than
          // joining one that is about to be released.
          this.sessions.delete(slug);
        })
        .catch((error: unknown) => {
          if (this.sessions.get(slug) === created) this.sessions.delete(slug);
          fail(error);
        });
      session = created;
    }
    const running = session.acquired.then(() => {
      log("download", "lock acquired", { slug });
      return task();
    });
    this.track(session.tasks, null, running);
    return running;
  }

  /**
   * Adds a promise to a set (or to the set for `key` in a map) until it settles. The removal is attached
   * before anyone else can wait for the promise, so it runs first once the promise settles.
   */
  private track(
    target: Set<Promise<void>> | Map<string, Set<Promise<void>>>,
    key: string | null,
    promise: Promise<void>,
  ): void {
    let set: Set<Promise<void>>;
    if (target instanceof Map) {
      const k = key ?? "";
      set = target.get(k) ?? new Set();
      target.set(k, set);
    } else set = target;
    set.add(promise);
    const remove = () => {
      set.delete(promise);
      if (target instanceof Map && !set.size && target.get(key ?? "") === set) target.delete(key ?? "");
    };
    promise.then(remove, remove);
  }

  /** A stale request must not cover a newer job's progress or an actionable error. */
  private quietStop(slug: string, reason: string, error?: unknown) {
    const expected =
      reason.startsWith("cancel-") || reason === "nothing-to-do" || reason === "already-running";
    log(
      "download",
      "setup stopped",
      { slug, reason, error: error === undefined ? undefined : errorName(error) },
      expected ? "info" : "warn",
      true,
    );
    const state = this.novels.get(slug);
    if (state && !state.job && !expected) {
      state.notice = 0;
      this.emit(slug);
    }
  }

  private addToken(slug: string): Token {
    const token: Token = { cancelled: false };
    let set = this.tokens.get(slug);
    if (!set) this.tokens.set(slug, (set = new Set()));
    set.add(token);
    return token;
  }

  private removeToken(slug: string, token: Token): void {
    const set = this.tokens.get(slug);
    set?.delete(token);
    if (set && !set.size) this.tokens.delete(slug);
  }

  /**
   * Stops everything this tab does for a novel's downloads, before awaiting anything: requests still waiting
   * or in setup are cancelled, the running job is stopped, and snapshot and cover saving is aborted. Settles
   * once that saving has stopped writing. Used by an explicit delete here and by another tab's "stop".
   */
  private stopLocal(slug: string): Promise<void> {
    for (const token of this.tokens.get(slug) ?? []) token.cancelled = true;
    const known = this.novels.get(slug);
    if (!known) return Promise.resolve();
    if (known.job) {
      known.notice = undefined;
      this.stopJob(known);
      this.emit(slug);
    }
    return this.stopSaving(known);
  }

  private async run(novel: NovelManifest, state: NovelState, job: Job): Promise<void> {
    const slug = novel.slug;
    const signal = job.controller.signal;
    if (!this.persisted) {
      this.persisted = true;
      // The browser may take a while to answer (or ask the reader); downloads don't depend on it.
      void this.options.persist().catch(() => undefined);
    }
    this.startSaving(novel, state, signal, job.epoch);
    const worker = async () => {
      for (let id = job.queue.shift(); id !== undefined && !signal.aborted; id = job.queue.shift()) {
        const chapter = job.chapters.get(id);
        if (!chapter) continue;
        // Aborted by the whole job's cancel or by skipping just this chapter.
        const own = new AbortController();
        const forward = () => {
          own.abort();
        };
        signal.addEventListener("abort", forward);
        job.active.set(id, own);
        const key = inflightKey(slug, id);
        let release: () => void = () => undefined;
        const finished = new Promise<void>((resolve) => {
          release = resolve;
        });
        let runs = this.inflight.get(key);
        if (!runs) this.inflight.set(key, (runs = new Set()));
        runs.add(finished);
        this.emit(slug);
        try {
          await this.fetchAndStore(slug, chapter, own.signal, job.epoch);
          // A chapter skipped while its files were being written already left the total.
          if (!isAborted(own.signal)) job.done = Math.min(job.done + 1, job.total);
        } catch (error) {
          log(
            "download",
            "chapter failed",
            {
              slug,
              id,
              error: errorName(error),
              reason: isAborted(signal)
                ? "aborted"
                : isAborted(own.signal)
                  ? "skipped"
                  : error instanceof EpochChangedError
                    ? "epoch"
                    : (stopReason(error) ?? "failed"),
            },
            "warn",
          );
          if (isAborted(signal)) break;
          // Skipped: skip() already took it out of the total.
          if (isAborted(own.signal)) continue;
          if (error instanceof EpochChangedError) {
            // The novel's downloads were deleted (here or in another tab) after this job started: it stops
            // before the chapter is written. Keep the stop visible even after the job is removed.
            job.controller.abort();
            if (state.job === job) {
              state.job = null;
              state.notice = 0;
            }
            break;
          }
          const stop = stopReason(error);
          if (stop) {
            job.error = stop;
            // The renewals counted so far; one counted after this stop is a reason to start the job again.
            if (stop === "session") job.sessionRenewals = this.sessionRenewals;
            job.controller.abort();
          } else {
            console.warn(`Couldn't download ${slug}/${id}`, error);
            job.failed.add(id);
          }
        } finally {
          signal.removeEventListener("abort", forward);
          job.active.delete(id);
          runs.delete(finished);
          if (!runs.size && this.inflight.get(key) === runs) this.inflight.delete(key);
          release();
          this.emit(slug);
        }
      }
    };
    await Promise.all(Array.from({ length: this.concurrency }, worker));
    job.running = false;
    job.queue = [];
    const updated = downloadableChapters(novel).filter(
      (chapter) => chapterStatus(chapter, storedLangs(state.files.get(chapter.id))) === "updated",
    ).length;
    log(
      "download",
      "job end",
      {
        slug,
        done: job.done,
        failed: job.failed.size,
        total: job.total,
        updated,
        reason:
          job.error ??
          (signal.aborted ? "stopped" : job.failed.size ? "failed" : job.done ? "complete" : "empty"),
      },
      job.error || job.failed.size || !job.done ? "warn" : "info",
      true,
    );
    if (state.job === job) {
      if (job.error === null && job.failed.size > 0) job.error = "failed";
      if (job.error === null) {
        state.job = null;
        // Skipping every chapter is deliberate. Only a nonempty job can stop unexpectedly.
        state.notice = job.total ? job.done : undefined;
      }
      // Stopped by an expired session that was renewed while a sibling worker was still finishing (a write
      // still open), so `resumeSessionStops` passed it over as running. It is resumed now. A job cancelled or
      // deleted meanwhile is no longer `state.job` and never gets here, and `download` re-checks the epoch.
      else if (this.resumable(job) && job.sessionRenewals !== this.sessionRenewals) {
        this.resume(slug, state, job);
        return;
      }
      if (state.files.size === 0) void this.tidyAfterJob(slug, state);
    }
    this.emit(slug);
  }

  /** After a job ends or is cancelled with no chapter of the novel stored, deletes its cover and download records. */
  private async tidyAfterJob(slug: string, state: NovelState): Promise<void> {
    log("download", "tidy", { slug });
    await this.settle(slug);
    if (state.files.size > 0 || state.job?.running) return;
    await this.cleanUpIfEmpty(slug, state);
    this.emit(slug);
  }

  /**
   * Saves the novel's snapshot and covers in the background. Cancelling the job stops it, and so does
   * deleting the novel's downloads, even after the job itself has finished.
   */
  private startSaving(novel: NovelManifest, state: NovelState, jobSignal: AbortSignal, epoch: number): void {
    const controller = new AbortController();
    const forward = () => {
      controller.abort();
    };
    jobSignal.addEventListener("abort", forward);
    const saving: Saving = { controller, done: Promise.resolve() };
    saving.done = this.options
      .saveNovel(novel, controller.signal, epoch)
      .catch((error: unknown) => {
        log("download", "snapshot or cover failed", { slug: novel.slug, error: errorName(error) }, "warn");
      })
      .then(() => (isAborted(controller.signal) ? undefined : this.refreshCovers(novel.slug, state)))
      .finally(() => {
        jobSignal.removeEventListener("abort", forward);
        state.savings.delete(saving);
      });
    state.savings.add(saving);
  }

  /** Stops any snapshot and cover saving for a novel and settles once nothing more will be written. */
  private async stopSaving(state: NovelState): Promise<void> {
    const savings = [...state.savings];
    for (const saving of savings) saving.controller.abort();
    await Promise.all(savings.map((saving) => saving.done));
  }

  /** Fetches a chapter's files and stores them, only while the novel's epoch is still `epoch`. */
  private async fetchAndStore(
    slug: string,
    chapter: ChapterEntry,
    signal: AbortSignal,
    epoch: number,
  ): Promise<void> {
    const files = await Promise.all(
      chapter.langs.map(async (lang) => {
        const detail = { slug, id: chapter.id, lang, rev: chapter.rev?.[lang] };
        const start = Date.now();
        log("download", "fetch start", detail);
        try {
          const fetched = await this.options.fetchChapter(
            slug,
            chapter.id,
            lang,
            signal,
            chapter.rev?.[lang],
          );
          log("download", "fetch end", {
            ...detail,
            size: fetched.size,
            ms: Date.now() - start,
            status: fetched.status ?? "ok",
          });
          return { lang, data: fetched.value, size: fetched.size, rev: chapter.rev?.[lang] ?? null };
        } catch (error) {
          log(
            "download",
            "fetch end",
            {
              ...detail,
              ms: Date.now() - start,
              error: errorName(error),
              status: error instanceof ContentError ? (error.status ?? error.kind) : "failed",
            },
            "warn",
          );
          throw error;
        }
      }),
    );
    if (signal.aborted) throw new DOMException("Download cancelled", "AbortError");
    try {
      await this.options.db.putChapter(slug, chapter.id, files, epoch);
      log("download", "putChapter saved", { slug, id: chapter.id, epoch });
    } catch (error) {
      log("download", "putChapter failed", { slug, id: chapter.id, epoch, error: errorName(error) }, "error");
      throw error;
    }
    for (const file of files) this.options.forget?.(slug, chapter.id, file.lang);
    const state = this.novels.get(slug);
    if (!state) return;
    const langs = new Map(state.files.get(chapter.id));
    for (const file of files) langs.set(file.lang, { rev: file.rev, size: file.size });
    state.files.set(chapter.id, langs);
    state.revision += 1;
    this.announce(slug);
  }

  private async refreshCovers(slug: string, state: NovelState): Promise<void> {
    try {
      state.coverSize = (await this.options.db.listCovers(slug)).reduce((sum, c) => sum + c.size, 0);
      state.revision += 1;
      this.emit(slug);
      this.announce(slug);
    } catch {
      // Sizes stay as they were.
    }
  }

  /** Stops a novel's download; chapters already stored stay. */
  cancel(slug: string, source: "menu" | "notice" = "menu"): void {
    log("download", "cancel", { slug, source }, "info", true);
    const state = this.novels.get(slug);
    if (!state?.job) return;
    this.stopJob(state);
    state.notice = undefined;
    this.emit(slug);
    void this.tidyAfterJob(slug, state);
  }

  private stopJob(state: NovelState): void {
    state.job?.controller.abort();
    state.job = null;
  }

  /** Takes one chapter out of a running download: drops it from the queue, or stops it if in flight. */
  skip(slug: string, id: string, source: "skip" | "delete" = "skip"): void {
    log("download", "skip", { slug, id, source });
    const job = this.novels.get(slug)?.job;
    if (!job?.running) return;
    const index = job.queue.indexOf(id);
    const active = job.active.get(id);
    if (index < 0 && !active) return;
    if (index >= 0) job.queue.splice(index, 1);
    active?.abort();
    job.total -= 1;
    job.requested = job.requested.filter((r) => r !== id);
    this.emit(slug);
  }

  /**
   * Starts again every job of this tab that stopped because the sign-in session had expired, for the chapters
   * it still asks for; called once the session has been renewed. A job that was cancelled or dismissed is gone
   * and stays gone, a chapter skipped meanwhile left `requested`, and `download` leaves out chapters stored
   * since (in this tab or another). The stopped job's error is cleared first: the session problem it shows
   * is over, and a request that finds nothing left to fetch starts no job to replace it.
   *
   * Each call counts as a renewal (`sessionRenewals`). A job that has already stopped on the expiry but whose
   * workers are still finishing is skipped here; `run` compares the count when they have finished and resumes
   * it then.
   */
  resumeSessionStops(): void {
    this.sessionRenewals += 1;
    for (const [slug, state] of this.novels) {
      const job = state.job;
      if (job?.running !== false || !this.resumable(job)) continue;
      this.resume(slug, state, job);
    }
  }

  /** Whether a job stopped on an expired session and knows its novel, so it can be started again. */
  private resumable(job: Job): job is Job & { novel: NovelManifest } {
    return job.error === "session" && job.novel !== null;
  }

  /** Replaces a stopped job with a fresh download of the chapters it still asks for. */
  private resume(slug: string, state: NovelState, job: Job & { novel: NovelManifest }): void {
    state.job = null;
    this.emit(slug);
    log("download", "resume session", { slug, requested: job.requested.length });
    void this.download(job.novel, [...job.requested]);
  }

  /** Clears a stopped job's error message. */
  dismiss(slug: string): void {
    const state = this.novels.get(slug);
    if (!state || state.job?.running) return;
    state.notice = undefined;
    state.job = null;
    this.emit(slug);
  }

  /** Settles once the given chapters (all of the novel's without a list) are no longer in flight. */
  private async settle(slug: string, ids?: readonly string[]): Promise<void> {
    const keys = ids
      ? ids.map((id) => inflightKey(slug, id))
      : [...this.inflight.keys()].filter((key) => key.startsWith(inflightKey(slug, "")));
    await Promise.all(keys.flatMap((key) => [...(this.inflight.get(key) ?? [])]));
  }

  /**
   * Deletes the given chapters' files; their parts (and the novel) no longer count as downloaded whole.
   * Chapters of a running download are taken out of it first, and any being written are waited for, so their
   * files are deleted too rather than stored afterwards.
   */
  async remove(novel: NovelManifest, ids: readonly string[]): Promise<void> {
    const slug = novel.slug;
    // Before anything is awaited, so an automatic save scheduled earlier, in any tab, can't store these
    // chapters while this delete waits. Best effort: the delete itself moves the counters on again in its own
    // transaction (`deleteFiles`), so a save can't restore a chapter after the delete even if this one fails.
    const bumped = this.options.db.bumpChapterEpochs(slug, ids).catch((error: unknown) => {
      console.warn("Couldn't record the chapter deletes", error);
    });
    const state = await this.load(slug);
    for (const id of ids) this.skip(slug, id, "delete");
    await bumped;
    await this.settle(slug, ids);
    // Every language, not only those this tab has heard of: another tab may have just stored one.
    const files = ids.flatMap((id) => LANGS.map((lang) => ({ id, lang })));
    await this.deleteFiles(slug, state, files, ids);
    const removed = new Set(ids);
    const touched = chapterGroups(novel)
      .filter((group) => group.chapters.some(({ chapter }) => removed.has(chapter.id)))
      .map((group) => partKey(group.part?.first));
    state.wholeNovel = false;
    state.wholeParts = state.wholeParts.filter((key) => !touched.includes(key));
    state.revision += 1;
    try {
      // Read, changed and written in one transaction, so flags another tab set meanwhile survive.
      this.applyRecord(slug, state, await this.options.db.clearWhole(slug, touched));
    } catch (error) {
      console.warn("Couldn't save the download record", error);
    }
    // Shown before the clean-up, which may wait for another tab's download to end.
    this.emit(slug);
    this.announce(slug);
    await this.cleanUpIfEmpty(slug, state);
    this.emit(slug);
    this.announce(slug);
  }

  /**
   * What an automatic save of chapter `id` must still find when it writes: the novel's epoch and the
   * chapter's deletion counter, read now. Null when the database can't be read; the save is then dropped.
   */
  async captureAutomatic(slug: string, id: string): Promise<AutomaticCapture | null> {
    try {
      return await this.options.db.captureChapterWrite(slug, id);
    } catch {
      return null;
    }
  }

  /**
   * Stores a chapter's files for an automatic save, only if neither the novel's downloads nor the chapter were
   * deleted since `captured` (EpochChangedError otherwise, with nothing written). Errors are left to the caller,
   * which drops them; nothing here touches a job. Once stored, this tab's list and every other tab are updated.
   */
  async saveAutomatic(
    slug: string,
    id: string,
    files: readonly ChapterFileToStore[],
    captured: AutomaticCapture,
  ): Promise<void> {
    const key = inflightKey(slug, id);
    const write = this.options.db.putChapterIfCurrent(slug, id, files, captured);
    const tracked = write.then(
      () => undefined,
      () => undefined,
    );
    this.track(this.inflight, key, tracked);
    await write;
    const state = this.novels.get(slug);
    if (state) {
      const langs = new Map(state.files.get(id));
      for (const file of files) langs.set(file.lang, { rev: file.rev, size: file.size });
      state.files.set(id, langs);
      state.revision += 1;
      this.emit(slug);
    } else this.notify();
    this.announce(slug);
  }

  /** Deletes single files, such as files the manifest no longer lists. */
  async removeFiles(slug: string, files: readonly { id: string; lang: Lang }[]): Promise<void> {
    const state = await this.load(slug);
    await this.deleteFiles(slug, state, files);
    // Shown before the clean-up, which may wait for another tab's download to end.
    this.emit(slug);
    this.announce(slug);
    await this.cleanUpIfEmpty(slug, state);
    this.emit(slug);
    this.announce(slug);
  }

  private async deleteFiles(
    slug: string,
    state: NovelState,
    files: readonly { id: string; lang: Lang }[],
    bump: readonly string[] = [],
  ): Promise<void> {
    if (files.length) await this.options.db.deleteChapters(slug, files, bump);
    state.revision += 1;
    for (const { id, lang } of files) {
      const langs = state.files.get(id);
      if (!langs) continue;
      const next = new Map(langs);
      next.delete(lang);
      if (next.size) state.files.set(id, next);
      else state.files.delete(id);
    }
  }

  /**
   * Once this tab sees no chapters of a novel stored, deletes its cover records and download record too. A
   * download still fetching chapters keeps them; one left with nothing to fetch is stopped, and cover saving
   * is stopped too.
   *
   * This tab's list may be out of date (another tab may have stored chapters since it was read), so the
   * delete goes through `deleteNovelIfEmpty`, which counts the stored chapters again in its own transaction
   * and deletes nothing if there are any. The state is then read back from the database, so a tab that was
   * out of date shows the other tab's chapters. Cached cover images are left in place: deleting them here
   * could race with another tab or the service worker saving one, and "Clear unused covers" removes them.
   *
   * The delete runs holding the novel's download lock, requested as a new hold rather than joined to this
   * tab's own (`withDownloadLock`), so it waits until no download of the novel is in setup or running in
   * any tab, this one included. A download writes its whole-part or whole-novel flag in setup, before its
   * first chapter is stored; without the lock, the count here could still be 0 at that point and the delete
   * would remove the flag of a download that is about to store chapters. No task or job run under the lock
   * waits for this clean-up, so waiting for the lock can't deadlock.
   *
   * That protection needs a lock that excludes other tabs. Where the browser has no Web Locks the fallback
   * lock covers this page only, so the records are kept instead (this tab still stops its own job and cover
   * saving): an empty download record is harmless, and an explicit delete still removes it.
   */
  private async cleanUpIfEmpty(slug: string, state: NovelState): Promise<void> {
    if (state.files.size > 0) return;
    const job = state.job;
    if (job?.running) {
      if (job.queue.length > 0 || job.active.size > 0) return;
      this.stopJob(state);
    }
    await this.stopSaving(state);
    // A download may have started meanwhile; it keeps what it saves.
    if (state.files.size > 0 || state.job?.running) return;
    if (!this.locks.crossTab) return;
    await this.locks.request(downloadLockName(slug), async () => {
      // Checked again under the lock: a download of this tab may have run while this waited.
      if (state.files.size > 0 || state.job?.running) return;
      try {
        log("download", "cleanup empty", { slug });
        await this.options.db.deleteNovelIfEmpty(slug);
      } catch (error) {
        console.warn("Couldn't delete the download record", error);
      }
    });
    state.revision += 1;
    await this.reload(slug);
  }

  /**
   * Deletes everything downloaded for a novel, in every tab: chapters, records and cached cover images. With
   * `clearUnusedCovers`, unused covers of other novels are removed afterwards too.
   *
   * 1. This tab's requests, job and saving for the novel are stopped before anything is awaited.
   * 2. The novel's download epoch is bumped in its own transaction, before waiting for any lock, so from then
   *    on every download write that started earlier fails its epoch check, in any tab.
   * 3. "stop" is posted, so other tabs stop their jobs, setups and waiting requests for the novel.
   * 4. The download lock is taken once no tab's download holds it, then the cover lock. Holding both, the
   *    chapters, cover records and download record are deleted, then the cached cover images.
   * 5. Both locks are released.
   */
  async removeAll(slug: string, options: { clearUnusedCovers?: boolean } = {}): Promise<void> {
    log("download", "delete all", { slug }, "warn");
    const stopping = this.stopLocal(slug);
    await this.options.db.bumpEpoch(slug);
    this.post({ type: "stop", slug });
    const state = await this.load(slug);
    await this.settle(slug);
    await stopping;
    await this.locks.request(downloadLockName(slug), () =>
      this.locks.request(coverLockName(slug), async () => {
        await this.options.db.deleteNovel(slug);
        await this.options.deleteCovers(slug).catch((error: unknown) => {
          console.warn("Couldn't delete the cached covers", error);
        });
      }),
    );
    state.notice = undefined;
    state.files = new Map();
    state.coverSize = 0;
    state.wholeNovel = false;
    state.wholeParts = [];
    state.revision += 1;
    this.emit(slug);
    this.announce(slug);
    if (options.clearUnusedCovers) await this.clearUnusedCovers();
  }

  /**
   * Removes the cached cover images, and any size records, of every novel that doesn't use them: one with
   * no chapter stored and no download running in any tab (or waiting in this one). A download of single
   * chapters writes no novel record, so the stored chapters and the download lock decide, not the record.
   * Each novel is checked and cleared while holding its cover lock, so no cover save or refresh interleaves;
   * a download that starts afterwards saves its covers again.
   */
  async clearUnusedCovers(): Promise<void> {
    const [cached, records] = await Promise.all([
      this.options.listCoverSlugs(),
      this.options.db.listCovers(),
    ]);
    const slugs = new Set([...cached, ...records.map((record) => record.slug)]);
    for (const slug of slugs) {
      const cleared = await this.locks.request(coverLockName(slug), async () => {
        if (await this.coversInUse(slug)) return false;
        await this.options.deleteCovers(slug);
        await this.options.db.deleteCoverRecords(slug);
        return true;
      });
      if (cleared) {
        await this.reload(slug);
        this.announce(slug);
      }
    }
    this.notify();
  }

  /** Whether a novel's covers are in use: it has a chapter stored, or a download waiting or running. */
  private async coversInUse(slug: string): Promise<boolean> {
    if ((await this.options.db.countChapters(slug)) > 0) return true;
    if (this.sessions.has(slug)) return true;
    return (await this.locks.held()).includes(downloadLockName(slug));
  }

  /** Stored chapters and bytes per novel that has anything downloaded. */
  async usage(): Promise<NovelUsage[]> {
    const [meta, covers] = await Promise.all([
      this.options.db.listAllChapterMeta(),
      this.options.db.listCovers(),
    ]);
    const bySlug = new Map<string, { chapters: Set<string>; size: number }>();
    const entry = (slug: string) => {
      let found = bySlug.get(slug);
      if (!found) bySlug.set(slug, (found = { chapters: new Set(), size: 0 }));
      return found;
    };
    for (const m of meta) {
      const e = entry(m.slug);
      e.chapters.add(m.id);
      e.size += m.size;
    }
    for (const c of covers) entry(c.slug).size += c.size;
    return [...bySlug]
      .filter(([, e]) => e.chapters.size > 0)
      .map(([slug, e]) => ({ slug, chapters: e.chapters.size, size: e.size }));
  }

  /** Takes the whole-download flags from the record as stored, which includes other tabs' changes. */
  private applyRecord(slug: string, state: NovelState, record: NovelRecord | undefined): void {
    state.wholeNovel = record?.wholeNovel ?? false;
    state.wholeParts = [...(record?.wholeParts ?? [])];
    state.revision += 1;
    this.emit(slug);
    this.announce(slug);
  }
}

function addFile(files: Map<string, Map<Lang, FileInfo>>, meta: ChapterMeta): void {
  const langs = files.get(meta.id) ?? new Map<Lang, FileInfo>();
  langs.set(meta.lang, { rev: meta.rev, size: meta.size });
  files.set(meta.id, langs);
}

function storedLangs(langs: ReadonlyMap<Lang, FileInfo> | undefined): StoredLangs | undefined {
  if (!langs) return undefined;
  const out: StoredLangs = {};
  for (const [lang, info] of langs) out[lang] = info.rev;
  return out;
}

function viewOf(state: NovelState): NovelDownloads {
  const stored = new Map<string, StoredLangs>();
  let size = state.coverSize;
  for (const [id, langs] of state.files) {
    const value = storedLangs(langs);
    if (value) stored.set(id, value);
    for (const info of langs.values()) size += info.size;
  }
  const job = state.job;
  return {
    loaded: state.loaded,
    stored,
    size,
    wholeNovel: state.wholeNovel,
    wholeParts: [...state.wholeParts],
    notice: state.notice,
    job: job && {
      running: job.running,
      total: job.total,
      done: Math.min(job.done, job.total),
      failed: job.failed.size,
      active: new Set(job.active.keys()),
      queued: new Set(job.queue),
      requested: [...job.requested],
      error: job.error,
    },
  };
}

/** Errors that would fail every remaining chapter too, so the job stops on them. */
function stopReason(error: unknown): DownloadError | null {
  if (isQuotaError(error)) return "quota";
  if (error instanceof StorageUnavailableError) return "storage";
  if (
    error instanceof ContentError &&
    (error.kind === "offline" || error.kind === "session" || error.kind === "denied")
  )
    return error.kind;
  return null;
}

/** A job that stopped before fetching anything, kept so the page can show why. */
function stoppedJob(ids: readonly string[], error: DownloadError): Job {
  return {
    controller: new AbortController(),
    chapters: new Map(),
    queue: [],
    active: new Map(),
    requested: [...ids],
    total: ids.length,
    done: 0,
    failed: new Set(),
    error,
    running: false,
    // Never runs, so it never writes; no real epoch is negative.
    epoch: -1,
    novel: null,
    sessionRenewals: 0,
  };
}

function inflightKey(slug: string, id: string): string {
  return `${slug}/${id}`;
}

async function requestPersistence(): Promise<void> {
  if (typeof navigator === "undefined" || !("storage" in navigator)) return;
  if (!(await navigator.storage.persisted())) await navigator.storage.persist();
}

const covers = appCoverStore(offlineDb);

/**
 * A chapter file for a manual download of the version `rev`. The answer must hash to that tag, as automatic saves
 * require (prefetch.ts): a chapter's address is the same for every version, so during an upload or a rollback it
 * can serve other text than the manifest names, and saving that under the tag would replace a stored copy with text
 * that isn't the version it claims. Such an answer fails the chapter, and the stored copy stays.
 */
export async function taggedChapter(
  slug: string,
  id: string,
  lang: Lang,
  rev: string,
  signal: AbortSignal,
): Promise<Fetched<ChapterFile>> {
  const fetched = await untilAborted(backgroundChapter(slug, id, lang, rev, signal), signal);
  if ((await chapterRev(fetched.value)) !== rev) {
    dropCachedChapter(slug, id, lang, rev);
    throw new ContentError("failed", `${id}.${lang} doesn't match its version tag`);
  }
  return fetched;
}

export const downloads = new DownloadManager({
  db: offlineDb,
  // A tagged file joins the reader's request for that version. An untagged one is fetched afresh: without a
  // tag, an answer kept from earlier this session may be older than what the server has now.
  fetchChapter: (slug, id, lang, signal, rev) =>
    rev ? taggedChapter(slug, id, lang, rev, signal) : freshChapter(slug, id, lang, signal),
  saveNovel: async (novel, signal, epoch) => {
    const json = JSON.stringify(novel);
    await offlineDb.putSnapshot(manifestKey(novel.slug), novel, new TextEncoder().encode(json).length);
    await covers.save(novel, signal, epoch);
  },
  deleteCovers: covers.deleteFiles,
  listCoverSlugs: covers.cachedSlugs,
  locks: webLocks(),
  persist: requestPersistence,
  forget: forgetChapter,
  channel: broadcastChannel(),
});

/**
 * Settles like `promise`, or rejects with an AbortError once `signal` aborts. The request behind `promise` is
 * shared with other callers (the reader's background loads, a page), so it isn't cancelled: it finishes for
 * them, and only this caller stops waiting.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      reject(new DOMException("Download cancelled", "AbortError"));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** The BroadcastChannel to other tabs, or null where there is none. */
function broadcastChannel(): DownloadChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  return {
    post: (message) => {
      channel.postMessage(message);
    },
    listen: (handler) => {
      channel.addEventListener("message", (event: MessageEvent<unknown>) => {
        const message = parseMessage(event.data);
        if (message) handler(message);
      });
    },
  };
}

/** Checks a message from another tab, which may run an older or newer build. */
function parseMessage(data: unknown): DownloadMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const { type, slug } = data as { type?: unknown; slug?: unknown };
  if ((type === "changed" || type === "stop") && typeof slug === "string") return { type, slug };
  return null;
}

const noSubscription = (): (() => void) => () => undefined;
const noDownloads = (): NovelDownloads => EMPTY;

/**
 * A novel's downloads, re-rendering when they change. Outside the Android app (offline/enabled.ts) it neither
 * subscribes nor calls `downloads.get`, whose first call starts a database read, and always answers EMPTY.
 */
export function useNovelDownloads(slug: string): NovelDownloads {
  const enabled = downloadsEnabled();
  return useSyncExternalStore(
    enabled ? downloads.subscribe : noSubscription,
    enabled ? () => downloads.get(slug) : noDownloads,
  );
}

/** A counter that moves whenever any download changes. */
export function useDownloadsVersion(): number {
  return useSyncExternalStore(downloads.subscribe, downloads.getVersion);
}

/** Reads `cancelled` through a call, so a check after an await isn't narrowed away by one before it. */
function isCancelled(token: Token): boolean {
  return token.cancelled;
}

/** Reads `aborted` through a call, so the check isn't narrowed away by an earlier test of another signal. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}
