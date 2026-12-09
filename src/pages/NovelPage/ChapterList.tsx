import { useState, type ChangeEvent } from "react";
import { chapterGroups } from "@/shared/content.ts";
import type { Lang, NovelManifest } from "@/shared/schema.ts";
import { cx } from "@/src/lib/cx.ts";
import { chapterNumber, chapterTitle, partIsJa, partTitle, strings } from "@/src/lib/i18n.ts";
import { Link } from "@/src/lib/router.tsx";
import { store } from "@/src/state/store.ts";
import { SectionHeading } from "@/src/pages/NovelPage/SectionHeading.tsx";
import styles from "@/src/pages/NovelPage/ChapterList.module.css";
import { SELECT_ACTIONS, quickSelect, type SelectAction } from "@/src/pages/NovelPage/quickSelect.ts";

export function ChapterList({
  novel,
  lang,
  marks,
  currentId,
}: {
  novel: NovelManifest;
  lang: Lang;
  marks: Readonly<Record<string, string>>;
  currentId: string | undefined;
}) {
  const t = strings(lang);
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
            {group.part && (
              <h3
                className={cx(styles.partHeading, partIsJa(group.part, lang) && styles.ja)}
                lang={partIsJa(group.part, lang) ? "ja" : undefined}
              >
                {partTitle(group.part, lang)}
              </h3>
            )}
            <ul className={styles.chapters}>
              {group.chapters.map(({ chapter, index }) => {
                const has = chapter.langs.includes(lang);
                const read = marks[chapter.id] === "read";
                const className = cx(chapter.id === currentId && styles.current, !has && styles.pending);
                const inner = (
                  <>
                    <span className={styles.n}>{chapterNumber(chapter, lang)}</span>
                    <span>{chapterTitle(chapter, lang)}</span>
                    {read && (
                      <span className={styles.tick} aria-label={t.readTick} role="img">
                        ✓
                      </span>
                    )}
                  </>
                );
                return (
                  <li key={chapter.id}>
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
                      <Link href={`/${novel.slug}/chapters/${chapter.id}`} className={className || undefined}>
                        {inner}
                      </Link>
                    )}
                  </li>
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
