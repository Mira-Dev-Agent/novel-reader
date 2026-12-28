import { Fragment, useState, type ChangeEvent } from "react";
import { chapterGroups } from "@/shared/content.ts";
import type { Lang, NovelManifest } from "@/shared/schema.ts";
import { cx } from "@/src/lib/cx.ts";
import {
  chapterNumber,
  chapterTitle,
  partIsOriginal,
  partTitle,
  strings,
  titleIsOriginal,
} from "@/src/lib/i18n.ts";
import { originalTag } from "@/src/lib/original.ts";
import { Link } from "@/src/lib/router.tsx";
import type { NovelDownloads } from "@/src/offline/downloads.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import { store } from "@/src/state/store.ts";
import { Gap } from "@/src/components/Gap/Gap.tsx";
import { ChapterDownload, PartCount, PartDownload } from "@/src/pages/NovelPage/DownloadControls.tsx";
import { SectionHeading } from "@/src/pages/NovelPage/SectionHeading.tsx";
import styles from "@/src/pages/NovelPage/ChapterList.module.css";
import { SELECT_ACTIONS, quickSelect, type SelectAction } from "@/src/pages/NovelPage/quickSelect.ts";

/**
 * The contents page's chapter list, under its part headings. Each row links to its chapter and ends with the
 * chapter's download control; each part heading has the part's download control and count. Edit mode swaps
 * the links for checkboxes (and hides the download controls) to mark chapters read or unread. Without
 * `downloads` (outside the Android app) there are no download controls or counts at all.
 */
export function ChapterList({
  novel,
  lang,
  marks,
  currentId,
  downloads,
}: {
  novel: NovelManifest;
  lang: Lang;
  marks: Readonly<Record<string, string>>;
  currentId: string | undefined;
  downloads: NovelDownloads | null;
}) {
  const t = strings(useInterfaceLang());
  const original = originalTag(novel);
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  const chapters = novel.chapters;
  const groups = chapterGroups(novel);

  const toggle = (index: number, checked: boolean, range: boolean) => {
    const next = new Set(selected);
    // Shift-click applies the clicked row's new state to every row between it and the last one clicked.
    const [from, to] =
      range && anchor !== null ? [Math.min(anchor, index), Math.max(anchor, index)] : [index, index];
    for (const chapter of chapters.slice(from, to + 1)) {
      if (checked) next.add(chapter.id);
      else next.delete(chapter.id);
    }
    setSelected(next);
    setAnchor(index);
  };

  const finish = () => {
    setEditing(false);
    setSelected(new Set());
    setAnchor(null);
  };

  const mark = (state: "read" | "unread") => {
    // Reading order, so batches go out in the same order as the list.
    store.setRead(
      novel.slug,
      chapters.filter((c) => selected.has(c.id)).map((c) => c.id),
      state,
    );
    setSelected(new Set());
    setAnchor(null);
  };

  const onSelect = (e: ChangeEvent<HTMLSelectElement>) => {
    const action = e.target.value as SelectAction;
    if (SELECT_ACTIONS.includes(action)) setSelected(quickSelect(chapters, marks, action));
    setAnchor(null);
    e.target.value = "";
  };

  return (
    <>
      <div className={styles.chaptersHead}>
        <SectionHeading className={styles.headingFlush}>{t.chapters}</SectionHeading>
        <button
          type="button"
          className={styles.editBtn}
          aria-pressed={editing}
          onClick={() => {
            if (editing) finish();
            else setEditing(true);
          }}
        >
          {editing ? t.done : t.edit}
        </button>
      </div>
      <div className={cx(styles.chapterGroups, editing && styles.editing)}>
        {groups.map((group) => (
          <div key={group.part?.first ?? ""} className={styles.group}>
            {/* A gap before a part's first chapter goes above the part's heading. */}
            {group.chapters[0]?.chapter.gap && <Gap gap={group.chapters[0].chapter.gap} />}
            {group.part && (
              <div className={styles.partRow}>
                <h3
                  className={cx(styles.partHeading, partIsOriginal(group.part, lang) && styles.ja)}
                  lang={partIsOriginal(group.part, lang) ? original : undefined}
                >
                  {partTitle(group.part, lang)}
                </h3>
                {!editing && downloads && (
                  <>
                    <PartCount group={group} state={downloads} />
                    <PartDownload novel={novel} group={group} state={downloads} lang={lang} />
                  </>
                )}
              </div>
            )}
            <ul className={styles.chapters}>
              {group.chapters.map(({ chapter, index }, i) => {
                const has = chapter.langs.includes(lang);
                const read = marks[chapter.id] === "read";
                const className = cx(chapter.id === currentId && styles.current, !has && styles.pending);
                const inner = (
                  <>
                    <span className={styles.n} lang={lang === "ja" ? original : undefined}>
                      {chapterNumber(chapter, lang, original)}
                    </span>
                    <span lang={titleIsOriginal(chapter, lang) ? original : undefined}>
                      {chapterTitle(chapter, lang)}
                    </span>
                    {read && (
                      <span className={styles.tick} aria-label={t.readTick} role="img">
                        ✓
                      </span>
                    )}
                  </>
                );
                return (
                  <Fragment key={chapter.id}>
                    {chapter.gap && i > 0 && (
                      <li className={styles.gapRow}>
                        <Gap gap={chapter.gap} />
                      </li>
                    )}
                    <li>
                      {editing ? (
                        <label className={className}>
                          <input
                            type="checkbox"
                            checked={selected.has(chapter.id)}
                            onChange={(e) => {
                              // React reports checkbox changes from the click event, which carries the Shift key.
                              toggle(index, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey);
                            }}
                          />
                          {inner}
                        </label>
                      ) : (
                        <>
                          <Link
                            href={`/${novel.slug}/chapters/${chapter.id}`}
                            className={className || undefined}
                          >
                            {inner}
                          </Link>
                          {downloads && (
                            <ChapterDownload novel={novel} chapter={chapter} state={downloads} lang={lang} />
                          )}
                        </>
                      )}
                    </li>
                  </Fragment>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      {editing && (
        <div className={styles.editBar} role="toolbar" aria-label={t.chapters}>
          <select aria-label={t.selectAll} defaultValue="" onChange={onSelect}>
            <option value="" disabled>
              {t.selectAll}
            </option>
            {SELECT_ACTIONS.map((action) => (
              <option value={action} key={action}>
                {t.selectMenu[action]}
              </option>
            ))}
          </select>
          <span className={styles.count} aria-live="polite">
            {t.selected(selected.size)}
          </span>
          <button
            type="button"
            disabled={!selected.size}
            onClick={() => {
              mark("read");
            }}
          >
            {t.markRead}
          </button>
          <button
            type="button"
            disabled={!selected.size}
            onClick={() => {
              mark("unread");
            }}
          >
            {t.markUnread}
          </button>
        </div>
      )}
    </>
  );
}
