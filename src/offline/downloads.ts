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
 * Downloads always go to the network (`fetchContent`), never the memory cache or the stored copies, so what
 * is stored is what the server has now. Storing a chapter drops its old text from the memory cache, so the
 * reader shows the new version. The first download of a session asks the browser to keep the app's storage
 * persistent, so it isn't cleared under storage pressure; downloading doesn't wait for the answer.
 *
 * Deleting chapters first takes them out of a running job and waits for any of them still being written, so
 * nothing finishes storing after it was deleted. When the last chapter of a novel goes, its cover records and
 * download record go with it (`deleteNovelIfEmpty`, which re-counts the stored chapters in the same
 * transaction, so a tab that hasn't seen another tab's new chapters can't delete what that tab still uses).
 * That automatic clean-up never touches the cached cover images themselves.
 *
 * Tabs keep each other current over a BroadcastChannel: after storing or deleting anything for a novel, a tab
 * posts the novel's slug, and every other tab re-reads that novel's stored chapters, sizes and whole-download
 * flags from the database. A running job stays as it is; only what is stored is re-read.
 */
import { useSyncExternalStore } from "react";
import { chapterGroups, chapterKey, manifestKey, parseChapter } from "@/shared/content.ts";
import type { ChapterEntry, Lang, NovelManifest } from "@/shared/schema.ts";
import { ContentError, fetchContent, forgetChapter, type Fetched } from "@/src/lib/content.ts";
import { cacheCovers, deleteCovers } from "@/src/offline/covers.ts";
import {
  isQuotaError,
  offlineDb,
  StorageUnavailableError,
  type ChapterMeta,
  type OfflineDb,
} from "@/src/offline/db.ts";
import { needsDownload, partKey, type StoredLangs } from "@/src/offline/status.ts";

export type DownloadError = "quota" | "storage" | "offline" | "session" | "denied" | "failed";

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
  fetchChapter: (slug: string, id: string, lang: Lang, signal: AbortSignal) => Promise<Fetched<unknown>>;
  /** Saves what a novel needs offline besides chapters (manifest snapshot, covers); best effort. */
  saveNovel: (novel: NovelManifest, signal: AbortSignal) => Promise<void>;
  deleteCovers: (slug: string) => Promise<void>;
  /** Asks for persistent storage; called when the first download of the session starts. */
  persist: () => Promise<void>;
  /** Drops a chapter file from any in-memory cache once a new copy is stored. */
  forget?: (slug: string, id: string, lang: Lang) => void;
  /** Messages to and from the app's other tabs; null (or absent) for none. */
  channel?: DownloadChannel | null;
  concurrency?: number;
}

/** Messages between tabs about a novel's downloads. */
export type DownloadMessage = { type: "changed"; slug: string };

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

  constructor(private readonly options: DownloadOptions) {
    this.concurrency = options.concurrency ?? 3;
    options.channel?.listen((message) => {
      void this.reload(message.slug);
    });
  }

  /** Tells the other tabs that what is stored for a novel changed. */
  private announce(slug: string): void {
    try {
      this.options.channel?.post({ type: "changed", slug });
    } catch {
      // A closed channel only means other tabs refresh later (on their next load of the novel).
    }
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
   */
  private reload(slug: string): Promise<void> {
    const state = this.novels.get(slug);
    if (!state || state.unavailable) return Promise.resolve();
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
        return state;
      })();
      this.loads.set(slug, loading);
    }
    return loading;
  }

  /**
   * Downloads the given chapters of a novel, skipping those already stored at their current version.
   * `scope` records that the whole novel or a whole part was chosen, so the novel page can offer chapters
   * added to it later. Resolves when this call's chapters are queued, not when they finish.
   */
  async download(novel: NovelManifest, ids: readonly string[], scope: DownloadScope = null): Promise<void> {
    const slug = novel.slug;
    let state = await this.load(slug);
    if (state.unavailable && !state.job?.running) {
      // The database may have become available since (another tab finished an upgrade): read it again.
      this.novels.delete(slug);
      state = await this.load(slug);
    }
    if (state.unavailable) {
      state.job = stoppedJob(ids, "storage");
      this.emit(slug);
      return;
    }
    if (scope) {
      if ("novel" in scope) state.wholeNovel = true;
      else if (!state.wholeParts.includes(scope.part)) state.wholeParts.push(scope.part);
      await this.saveRecord(slug, state);
    }
    const byId = new Map(novel.chapters.map((c) => [c.id, c]));
    let job = state.job;
    const busy = new Set(job?.running ? [...job.queue, ...job.active.keys()] : []);
    const wanted = ids.filter((id) => {
      const chapter = byId.get(id);
      return (
        chapter !== undefined && !busy.has(id) && needsDownload(chapter, storedLangs(state.files.get(id)))
      );
    });
    if (!wanted.length) {
      this.emit(slug);
      return;
    }
    if (job?.running) {
      for (const id of wanted) {
        const chapter = byId.get(id);
        if (chapter) job.chapters.set(id, chapter);
        // A chapter that failed earlier in this job counts again only if it fails again.
        job.failed.delete(id);
      }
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
    };
    state.job = job;
    this.emit(slug);
    void this.run(novel, state, job);
  }

  private async run(novel: NovelManifest, state: NovelState, job: Job): Promise<void> {
    const slug = novel.slug;
    const signal = job.controller.signal;
    if (!this.persisted) {
      this.persisted = true;
      // The browser may take a while to answer (or ask the reader); downloads don't depend on it.
      void this.options.persist().catch(() => undefined);
    }
    this.startSaving(novel, state, signal);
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
          await this.fetchAndStore(slug, chapter, own.signal);
          // A chapter skipped while its files were being written already left the total.
          if (!isAborted(own.signal)) job.done = Math.min(job.done + 1, job.total);
        } catch (error) {
          if (isAborted(signal)) break;
          // Skipped: skip() already took it out of the total.
          if (isAborted(own.signal)) continue;
          const stop = stopReason(error);
          if (stop) {
            job.error = stop;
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
    if (state.job === job) {
      if (job.error === null && job.failed.size > 0) job.error = "failed";
      // A finished job leaves nothing to show; a cancelled one was already removed by cancel().
      if (job.error === null) state.job = null;
      if (state.files.size === 0) void this.tidyAfterJob(slug, state);
    }
    this.emit(slug);
  }

  /** After a job ends or is cancelled with no chapter of the novel stored, deletes its covers and record. */
  private async tidyAfterJob(slug: string, state: NovelState): Promise<void> {
    await this.settle(slug);
    if (state.files.size > 0 || state.job?.running) return;
    await this.cleanUpIfEmpty(slug, state);
    this.emit(slug);
  }

  /**
   * Saves the novel's snapshot and covers in the background. Cancelling the job stops it, and so does
   * deleting the novel's downloads, even after the job itself has finished.
   */
  private startSaving(novel: NovelManifest, state: NovelState, jobSignal: AbortSignal): void {
    const controller = new AbortController();
    const forward = () => {
      controller.abort();
    };
    jobSignal.addEventListener("abort", forward);
    const saving: Saving = { controller, done: Promise.resolve() };
    saving.done = this.options
      .saveNovel(novel, controller.signal)
      .catch(() => undefined)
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

  private async fetchAndStore(slug: string, chapter: ChapterEntry, signal: AbortSignal): Promise<void> {
    const files = await Promise.all(
      chapter.langs.map(async (lang) => {
        const fetched = await this.options.fetchChapter(slug, chapter.id, lang, signal);
        return { lang, data: fetched.value, size: fetched.size, rev: chapter.rev?.[lang] ?? null };
      }),
    );
    if (signal.aborted) throw new DOMException("Download cancelled", "AbortError");
    await this.options.db.putChapter(slug, chapter.id, files);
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
  cancel(slug: string): void {
    const state = this.novels.get(slug);
    if (!state?.job) return;
    this.stopJob(state);
    this.emit(slug);
    void this.tidyAfterJob(slug, state);
  }

  private stopJob(state: NovelState): void {
    state.job?.controller.abort();
    state.job = null;
  }

  /** Takes one chapter out of a running download: drops it from the queue, or stops it if in flight. */
  skip(slug: string, id: string): void {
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

  /** Clears a stopped job's error message. */
  dismiss(slug: string): void {
    const state = this.novels.get(slug);
    if (!state?.job || state.job.running) return;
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
    const state = await this.load(slug);
    for (const id of ids) this.skip(slug, id);
    await this.settle(slug, ids);
    const files = ids.flatMap((id) => [...(state.files.get(id)?.keys() ?? [])].map((lang) => ({ id, lang })));
    await this.deleteFiles(slug, state, files);
    const removed = new Set(ids);
    const touched = chapterGroups(novel)
      .filter((group) => group.chapters.some(({ chapter }) => removed.has(chapter.id)))
      .map((group) => partKey(group.part?.first));
    state.wholeNovel = false;
    state.wholeParts = state.wholeParts.filter((key) => !touched.includes(key));
    await this.saveRecord(slug, state);
    await this.cleanUpIfEmpty(slug, state);
    this.emit(slug);
    this.announce(slug);
  }

  /** Deletes single files, such as files the manifest no longer lists. */
  async removeFiles(slug: string, files: readonly { id: string; lang: Lang }[]): Promise<void> {
    const state = await this.load(slug);
    await this.deleteFiles(slug, state, files);
    await this.cleanUpIfEmpty(slug, state);
    this.emit(slug);
    this.announce(slug);
  }

  private async deleteFiles(
    slug: string,
    state: NovelState,
    files: readonly { id: string; lang: Lang }[],
  ): Promise<void> {
    if (files.length) await this.options.db.deleteChapters(slug, files);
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
    try {
      await this.options.db.deleteNovelIfEmpty(slug);
    } catch (error) {
      console.warn("Couldn't delete the download record", error);
    }
    state.revision += 1;
    await this.reload(slug);
  }

  /**
   * Deletes everything downloaded for a novel. Its download and cover saving are stopped first, and chapters
   * and covers still being written are waited for, so nothing is stored after the delete.
   */
  async removeAll(slug: string): Promise<void> {
    // Stopped before anything is awaited, so no chapter or cover is written after this call. A novel not
    // loaded yet has nothing running.
    const known = this.novels.get(slug);
    if (known?.job) {
      this.stopJob(known);
      this.emit(slug);
    }
    const stopping = known ? this.stopSaving(known) : Promise.resolve();
    const state = await this.load(slug);
    await this.settle(slug);
    await stopping;
    await this.options.deleteCovers(slug).catch(() => undefined);
    await this.options.db.deleteNovel(slug);
    state.files = new Map();
    state.coverSize = 0;
    state.wholeNovel = false;
    state.wholeParts = [];
    state.revision += 1;
    this.emit(slug);
    this.announce(slug);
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

  private async saveRecord(slug: string, state: NovelState): Promise<void> {
    state.revision += 1;
    try {
      await this.options.db.putNovel({
        slug,
        wholeNovel: state.wholeNovel,
        wholeParts: [...state.wholeParts],
      });
    } catch (error) {
      console.warn("Couldn't save the download record", error);
    }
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
  };
}

function inflightKey(slug: string, id: string): string {
  return `${slug}/${id}`;
}

async function requestPersistence(): Promise<void> {
  if (typeof navigator === "undefined" || !("storage" in navigator)) return;
  if (!(await navigator.storage.persisted())) await navigator.storage.persist();
}

export const downloads = new DownloadManager({
  db: offlineDb,
  fetchChapter: (slug, id, lang, signal) => fetchContent(chapterKey(slug, id, lang), parseChapter, signal),
  saveNovel: async (novel, signal) => {
    const json = JSON.stringify(novel);
    await offlineDb.putSnapshot(manifestKey(novel.slug), novel, new TextEncoder().encode(json).length);
    await cacheCovers(novel, offlineDb, signal);
  },
  deleteCovers: (slug) => deleteCovers(slug, offlineDb),
  persist: requestPersistence,
  forget: forgetChapter,
  channel: broadcastChannel(),
});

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
  if (type === "changed" && typeof slug === "string") return { type, slug };
  return null;
}

/** A novel's downloads, re-rendering when they change. */
export function useNovelDownloads(slug: string): NovelDownloads {
  return useSyncExternalStore(downloads.subscribe, () => downloads.get(slug));
}

/** A counter that moves whenever any download changes. */
export function useDownloadsVersion(): number {
  return useSyncExternalStore(downloads.subscribe, downloads.getVersion);
}

/** Reads `aborted` through a call, so the check isn't narrowed away by an earlier test of another signal. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}
