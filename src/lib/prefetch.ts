/**
 * Background loading for the chapter page: once the chapter on screen has settled, the other language of that
 * chapter and the next chapter in both languages are loaded, so going on to the next chapter, or switching
 * language, shows text without waiting on the network.
 *
 * What a page asks for, in this order: the current chapter in the reading language, the next chapter in the
 * reading language, then the other language of both. A language the manifest doesn't list for a chapter is
 * left out. Files are fetched through `backgroundChapter` (content.ts), which joins a request already made
 * this session for the same version, so the file the page itself just loaded costs nothing.
 *
 * Inside the Android app the two chapters are also saved as downloads (offline/downloads.ts, automatic saves):
 * - a language already stored at the manifest's version tag, whose stored text hashes to that tag and passes
 *   its check (the same test the reader uses before showing a stored copy), is kept and not fetched;
 * - a chapter whose languages are all kept that way is left as it is, so reading through downloaded chapters
 *   makes no requests;
 * - otherwise the missing or outdated languages are fetched and the chapter is stored with all its languages
 *   together. What the save must still find (db.ts `ChapterWriteGuard`) is read before anything else, so a
 *   delete, a refusal or another write made after this point wins.
 * Elsewhere nothing is stored: the answers stay in the memory cache (content.ts keeps the newest few).
 *
 * Everything here fails silently: a failed or refused file shows nothing and isn't tried again until a
 * chapter page asks for it again (a page load, including a refresh or Next, or a language switch). Their
 * failures (offline, an expired sign-in) don't change the connection state, so no notice appears; a page or
 * manual download that joins a failed one reports it then. Answers that work, and the owner denial, are still
 * reported. Nothing is cancelled when the page changes: a request in progress finishes, and the next page
 * joins it.
 *
 * At most `BACKGROUND_REQUESTS` files are fetched at once, queued in the order above, and a file already
 * queued or in progress isn't queued twice. A page's own load never waits for this queue.
 */
import { readChapter } from "@/shared/content.ts";
import type { ChapterEntry, Lang, NovelManifest } from "@/shared/schema.ts";
import { backgroundChapter, chapterRev, dropCachedChapter } from "@/src/lib/content.ts";
import { offlineDb, type ChapterFileToStore, type OfflineDb } from "@/src/offline/db.ts";
import { downloads, type AutomaticCapture } from "@/src/offline/downloads.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { errorName, log } from "@/src/lib/diagnostics.ts";
import { getDenial } from "@/src/state/denial.ts";

/** How many background files are fetched at once. */
export const BACKGROUND_REQUESTS = 2;

/** The parts of the download manager automatic saves use; replaceable in tests. */
export interface AutomaticSaver {
  captureAutomatic(slug: string, id: string): Promise<AutomaticCapture | null>;
  saveAutomatic(
    slug: string,
    id: string,
    files: readonly ChapterFileToStore[],
    captured: AutomaticCapture,
  ): Promise<void>;
}

let saver: AutomaticSaver = downloads;
let db: OfflineDb = offlineDb;

let active = 0;
const waiting: (() => void)[] = [];
/** One file of a chapter, and whether it came from the network (false: a stored copy that can be kept). */
interface GotFile {
  file: ChapterFileToStore;
  fetched: boolean;
}

/** Files queued or in progress, by slug, chapter, language, version tag and whether it may be saved. */
const queued = new Map<string, Promise<GotFile>>();

/** Runs `task` once a background slot is free; a file already queued or running is joined, not repeated. */
function limited(key: string, task: () => Promise<GotFile>): Promise<GotFile> {
  const existing = queued.get(key);
  if (existing) return existing;
  const run = (async () => {
    if (active >= BACKGROUND_REQUESTS)
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  })();
  queued.set(key, run);
  const forget = () => {
    if (queued.get(key) === run) queued.delete(key);
  };
  run.then(forget, forget);
  return run;
}

/**
 * The stored copy of a file when it can be kept as the version `rev`: saved with that tag, its text hashing to
 * it, and readable as a chapter. Null otherwise, or when storage can't be read.
 */
async function keptCopy(
  slug: string,
  id: string,
  lang: Lang,
  rev: string,
): Promise<ChapterFileToStore | null> {
  try {
    const stored = await db.getStoredChapterFile(slug, id, lang);
    if (stored?.meta.rev !== rev) return null;
    if ((await chapterRev(stored.data)) !== rev || !readChapter(stored.data).ok) return null;
    return { lang, data: stored.data, rev, size: stored.meta.size };
  } catch {
    return null;
  }
}

/**
 * One file of a chapter: when it may be saved, a stored copy that can be kept is used without a request;
 * otherwise the network answer (joined with any request already made this session for that version). A
 * network answer to be saved under a version tag must hash to that tag: the chapter's address is the same
 * for every version, so it can serve other text than the manifest names (an upload in progress, a rollback),
 * and saving that under the tag would mark it current. Such a file fails, and the chapter isn't saved.
 */
async function fileFor(slug: string, chapter: ChapterEntry, lang: Lang, save: boolean): Promise<GotFile> {
  const rev = chapter.rev?.[lang];
  if (save && rev) {
    const kept = await keptCopy(slug, chapter.id, lang, rev);
    if (kept) return { file: kept, fetched: false };
  }
  const answer = await backgroundChapter(slug, chapter.id, lang, rev);
  if (save && rev && (await chapterRev(answer.value)) !== rev) {
    // Dropped from the memory cache too, so the next attempt asks the server instead of reusing it.
    dropCachedChapter(slug, chapter.id, lang, rev);
    throw new Error(`${chapter.id}.${lang} doesn't match its version tag`);
  }
  return { file: { lang, data: answer.value, size: answer.size, rev: rev ?? null }, fetched: true };
}

/** Saves one chapter once all its files are in, unless every one was already kept or anything failed. */
async function saveChapter(
  slug: string,
  chapter: ChapterEntry,
  files: readonly Promise<GotFile>[],
  captured: Promise<AutomaticCapture | null>,
): Promise<void> {
  const [capture, ...got] = await Promise.all([captured, ...files]);
  if (!capture || !got.some((one) => one.fetched)) return;
  // Nothing is stored for an account the server refuses, or while that is unsure.
  const denial = getDenial();
  if (denial.isDenied() || denial.isBlocked()) return;
  await saver.saveAutomatic(
    slug,
    chapter.id,
    got.map((one) => one.file),
    capture,
  );
}

/**
 * Loads (and inside the Android app saves) `current` in both languages and `next` in both languages, reading
 * language first; see the file summary. Returns at once; the work runs on its own and never throws. The manifest
 * is read as published, so an entry that breaks the format (for example a language list that isn't a list) is
 * logged and skipped here rather than reaching the page that asked.
 */
export function prefetchChapters(
  novel: NovelManifest,
  current: ChapterEntry,
  next: ChapterEntry | null,
  lang: Lang,
): void {
  try {
    startPrefetch(novel, current, next, lang);
  } catch (error) {
    log("content", "prefetch skipped", { error: errorName(error) }, "warn");
  }
}

function startPrefetch(
  novel: NovelManifest,
  current: ChapterEntry,
  next: ChapterEntry | null,
  lang: Lang,
): void {
  const slug = novel.slug;
  const other: Lang = lang === "en" ? "ja" : "en";
  const save = downloadsEnabled();
  // Read before any file is queued, so a delete made from here on wins over the saves.
  const captures = new Map<string, Promise<AutomaticCapture | null>>();
  if (save)
    for (const chapter of [current, next])
      if (chapter)
        captures.set(
          chapter.id,
          saver.captureAutomatic(slug, chapter.id).catch(() => null),
        );

  const order: [ChapterEntry | null, Lang][] = [
    [current, lang],
    [next, lang],
    [current, other],
    [next, other],
  ];
  const files = new Map<string, Promise<GotFile>[]>();
  for (const [chapter, fileLang] of order) {
    if (!chapter?.langs.includes(fileLang)) continue;
    const key = `${slug}/${chapter.id}/${fileLang}/${chapter.rev?.[fileLang] ?? ""}/${save ? "save" : "load"}`;
    const file = limited(key, () => fileFor(slug, chapter, fileLang, save));
    // Failures stay silent; the save below sees them through its own Promise.all.
    file.catch(() => undefined);
    const list = files.get(chapter.id) ?? [];
    list.push(file);
    files.set(chapter.id, list);
  }
  if (!save) return;
  for (const chapter of [current, next]) {
    const list = chapter ? files.get(chapter.id) : undefined;
    const captured = chapter ? captures.get(chapter.id) : undefined;
    if (!chapter || !list || !captured) continue;
    saveChapter(slug, chapter, list, captured).catch(() => undefined);
  }
}

/** Replaces the download manager and database; used by tests. */
export function setPrefetchDeps(next: { saver?: AutomaticSaver; db?: OfflineDb }): void {
  if (next.saver) saver = next.saver;
  if (next.db) db = next.db;
}

/** Clears the queue; used by tests. */
export function resetPrefetch(): void {
  active = 0;
  waiting.length = 0;
  queued.clear();
}
