/**
 * How a novel's downloads compare with its current manifest. Pure functions over the stored chapter records,
 * shared by the download manager and the pages.
 *
 * Version tags: each stored file keeps the manifest's `rev` for it at download time. A file counts as updated
 * only when both the stored tag and the manifest's current tag exist and differ; a missing tag on either side
 * (content uploaded before tags existed) never counts, so old downloads aren't all flagged at once.
 */
import { chapterGroups } from "@/shared/content.ts";
import { LANGS, type ChapterEntry, type Lang, type NovelManifest } from "@/shared/schema.ts";
import { isChapterId } from "@/src/lib/safe.ts";

/** Stored languages of one chapter with the version tag each was saved with. */
export type StoredLangs = Partial<Record<Lang, string | null>>;

/**
 * - `none`: nothing stored;
 * - `complete`: every language the manifest lists is stored and none was changed since;
 * - `updated`: something is stored but a file changed since (newer tag) or a language was added.
 */
export type ChapterStatus = "none" | "complete" | "updated";

/**
 * The manifest's chapters that downloads can work with: an object with a valid chapter id and a list of known
 * languages. The app reads manifests as published, so an entry that breaks the format is left out here rather
 * than stopping a download job or forming a bucket key.
 */
export function downloadableChapters(novel: NovelManifest): ChapterEntry[] {
  const chapters: readonly unknown[] = Array.isArray(novel.chapters) ? novel.chapters : [];
  return chapters.filter((entry): entry is ChapterEntry => {
    if (typeof entry !== "object" || entry === null) return false;
    const { id, langs } = entry as { id?: unknown; langs?: unknown };
    return (
      isChapterId(id) &&
      Array.isArray(langs) &&
      langs.every((lang) => (LANGS as readonly unknown[]).includes(lang))
    );
  });
}

export function isRevUpdated(stored: string | null | undefined, current: string | undefined): boolean {
  return stored !== null && stored !== undefined && current !== undefined && stored !== current;
}

export function chapterStatus(chapter: ChapterEntry, stored: StoredLangs | undefined): ChapterStatus {
  const langs = Object.keys(stored ?? {}) as Lang[];
  if (!stored || langs.length === 0) return "none";
  for (const lang of chapter.langs) {
    if (!(lang in stored)) return "updated";
    if (isRevUpdated(stored[lang], chapter.rev?.[lang])) return "updated";
  }
  return "complete";
}

/** True when a chapter has something to download: listed text that isn't stored, or a changed file. */
export const needsDownload = (chapter: ChapterEntry, stored: StoredLangs | undefined): boolean =>
  chapter.langs.length > 0 && chapterStatus(chapter, stored) !== "complete";

/** The key a part is recorded under: its first chapter's id, or "" for chapters before the first part. */
export const partKey = (first: string | undefined): string => first ?? "";

export interface DownloadSummary {
  /** Chapters with at least one stored file. */
  downloaded: number;
  /** Stored chapters whose files changed or gained a language; Update re-downloads these. */
  updated: string[];
  /** Chapters not stored at all, in the novel or parts that were downloaded as a whole. */
  added: string[];
  /** Stored files the manifest no longer lists (the chapter or its language was removed). */
  orphans: { id: string; lang: Lang }[];
}

export function summarize(
  novel: NovelManifest,
  stored: ReadonlyMap<string, StoredLangs>,
  whole: { wholeNovel: boolean; wholeParts: readonly string[] },
): DownloadSummary {
  const updated: string[] = [];
  const added: string[] = [];
  let downloaded = 0;
  const wholeParts = new Set(whole.wholeParts);
  for (const group of chapterGroups(novel)) {
    const groupWhole = whole.wholeNovel || wholeParts.has(partKey(group.part?.first));
    for (const { chapter } of group.chapters) {
      const status = chapterStatus(chapter, stored.get(chapter.id));
      if (status !== "none") downloaded += 1;
      if (status === "updated") updated.push(chapter.id);
      else if (status === "none" && groupWhole && chapter.langs.length > 0) added.push(chapter.id);
    }
  }
  const listed = new Map(novel.chapters.map((c) => [c.id, c]));
  const orphans: { id: string; lang: Lang }[] = [];
  for (const [id, langs] of stored)
    for (const lang of Object.keys(langs) as Lang[])
      if (!listed.get(id)?.langs.includes(lang)) orphans.push({ id, lang });
  return { downloaded, updated, added, orphans };
}
