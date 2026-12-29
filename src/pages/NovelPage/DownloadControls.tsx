/**
 * Download controls on the contents page: one at the end of each chapter row and one beside each part heading.
 *
 * Chapter control, by state:
 * - not stored: a circled down arrow; pressing downloads the chapter (both languages);
 * - waiting or downloading: a ring; pressing takes the chapter out of the download;
 * - stored: a filled check; pressing opens a menu with "Delete download" (and "Download the new version" when
 *   updated). An updated chapter also gets a dot on the check, itself a button that downloads the new version.
 * Chapters with no text yet have nothing to download and get an empty cell, keeping the rows aligned.
 *
 * Part control: the same icons for the whole part (a ring filled to the stored share while its chapters
 * download), opening a menu to download the rest of the part, stop its download, or delete its downloads.
 * Deleting while the part downloads also stops its waiting and in-flight chapters, so none is stored after
 * the delete.
 */
import type { ChapterGroup } from "@/shared/content.ts";
import type { ChapterEntry, Lang, NovelManifest } from "@/shared/schema.ts";
import { ActionMenu, type MenuAction } from "@/src/components/ActionMenu/ActionMenu.tsx";
import { DownloadButton, type DownloadGlyphState } from "@/src/components/DownloadButton/DownloadButton.tsx";
import { chapterLabel, partTitle, strings } from "@/src/lib/i18n.ts";
import { interfaceLang, originalTag } from "@/src/lib/original.ts";
import { downloads, type NovelDownloads } from "@/src/offline/downloads.ts";
import { chapterStatus, needsDownload, partKey } from "@/src/offline/status.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import styles from "@/src/pages/NovelPage/DownloadControls.module.css";

export function ChapterDownload({
  novel,
  chapter,
  state,
  lang,
}: {
  novel: NovelManifest;
  chapter: ChapterEntry;
  state: NovelDownloads;
  lang: Lang;
}) {
  const t = strings(interfaceLang(lang, originalTag(novel)));
  const label = chapterLabel(chapter, lang, originalTag(novel));
  const job = state.job?.running ? state.job : null;
  const status = chapterStatus(chapter, state.stored.get(chapter.id));
  const download = () => void downloads.download(novel, [chapter.id]);

  if (job && (job.active.has(chapter.id) || job.queued.has(chapter.id)))
    return (
      <span className={styles.cell}>
        <DownloadButton
          state={job.active.has(chapter.id) ? { kind: "active" } : { kind: "queued" }}
          label={`${t.downloadingChapter(label)}. ${t.cancelDownload}`}
          onClick={() => {
            downloads.skip(novel.slug, chapter.id);
          }}
        />
      </span>
    );
  if (status === "none") {
    if (chapter.langs.length === 0) return <span className={styles.cell} />;
    return (
      <span className={styles.cell}>
        <DownloadButton state={{ kind: "none" }} label={t.downloadChapter(label)} onClick={download} />
      </span>
    );
  }
  const updated = status === "updated";
  const actions: MenuAction[] = [
    ...(updated ? [{ label: t.updateDownload, onSelect: download }] : []),
    {
      label: t.deleteDownload,
      danger: true,
      onSelect: () => void downloads.remove(novel, [chapter.id]),
    },
  ];
  return (
    <span className={styles.cell}>
      <ActionMenu
        label={t.downloadedChapter(label)}
        actions={actions}
        trigger={({ open, toggle, ref, menuId }) => (
          <DownloadButton
            ref={ref}
            state={{ kind: "complete" }}
            label={t.downloadedChapter(label)}
            expanded={open}
            controls={menuId}
            onClick={toggle}
          />
        )}
      />
      {updated && (
        <button type="button" className={styles.dot} aria-label={t.updateChapter(label)} onClick={download}>
          <span />
        </button>
      )}
    </span>
  );
}

/** The part's chapters that have text, and how many of them are stored. */
function partCounts(group: ChapterGroup, state: NovelDownloads) {
  const chapters = group.chapters.map((c) => c.chapter).filter((c) => c.langs.length > 0);
  const stored = chapters.filter((c) => chapterStatus(c, state.stored.get(c.id)) !== "none");
  const remaining = chapters.filter((c) => needsDownload(c, state.stored.get(c.id)));
  const job = state.job?.running ? state.job : null;
  const inJob = job ? chapters.filter((c) => job.active.has(c.id) || job.queued.has(c.id)) : [];
  return { chapters, stored, remaining, inJob };
}

/** "12/20 downloaded" beside a part heading, once anything in the part is stored. */
export function PartCount({ group, state }: { group: ChapterGroup; state: NovelDownloads }) {
  const t = strings(useInterfaceLang());
  const { chapters, stored } = partCounts(group, state);
  if (!stored.length) return null;
  return <span className={styles.count}>{t.partCount(stored.length, chapters.length)}</span>;
}

export function PartDownload({
  novel,
  group,
  state,
  lang,
}: {
  novel: NovelManifest;
  group: ChapterGroup;
  state: NovelDownloads;
  lang: Lang;
}) {
  const t = strings(interfaceLang(lang, originalTag(novel)));
  const { chapters, stored, remaining, inJob } = partCounts(group, state);
  if (!chapters.length || !group.part) return null;
  const title = partTitle(group.part, lang);
  const glyph: DownloadGlyphState = inJob.length
    ? { kind: "active", progress: (chapters.length - remaining.length) / chapters.length }
    : remaining.length === 0
      ? { kind: "complete" }
      : { kind: "none" };
  const actions: MenuAction[] = [];
  if (remaining.length && !inJob.length)
    actions.push({
      label: t.downloadRest(remaining.length),
      onSelect: () =>
        void downloads.download(
          novel,
          remaining.map((c) => c.id),
          { part: partKey(group.part?.first) },
        ),
    });
  if (inJob.length)
    actions.push({
      label: t.cancelDownload,
      onSelect: () => {
        for (const c of inJob) downloads.skip(novel.slug, c.id);
      },
    });
  if (stored.length)
    actions.push({
      label: inJob.length ? t.stopAndDelete(stored.length) : t.deleteSome(stored.length),
      danger: true,
      // remove() takes the chapters it is given out of the running download first, so the part's waiting and
      // in-flight chapters are passed too; with only the stored ones they would carry on and be stored again.
      onSelect: () => void downloads.remove(novel, [...new Set([...stored, ...inJob].map((c) => c.id))]),
    });
  return (
    <ActionMenu
      label={t.partDownloads(title)}
      actions={actions}
      info={t.partCount(stored.length, chapters.length)}
      trigger={({ open, toggle, ref, menuId }) => (
        <DownloadButton
          ref={ref}
          state={glyph}
          label={`${t.partDownloads(title)}: ${t.partCount(stored.length, chapters.length)}`}
          expanded={open}
          controls={menuId}
          onClick={toggle}
        />
      )}
    />
  );
}
