import { useEffect, useRef } from "react";
import type { Lang, NovelManifest } from "@/shared/schema.ts";
import { IconButton } from "@/src/components/IconButton/IconButton.tsx";
import { ICONS } from "@/src/components/IconButton/icons.tsx";
import { cx } from "@/src/lib/cx.ts";
import { chapterNumber, chapterTitle, strings } from "@/src/lib/i18n.ts";
import { Link } from "@/src/lib/router.tsx";
import { useView } from "@/src/state/store.ts";
import styles from "@/src/pages/ChapterPage/Toc.module.css";
import { useDrawerLayout } from "@/src/pages/ChapterPage/useDrawerLayout.ts";

/** The contents sidebar: library and contents-page links, the novel's titles and the chapter list. */
export function Toc({
  novel,
  id,
  lang,
  open,
  onClose,
}: {
  novel: NovelManifest;
  id: string;
  lang: Lang;
  open: boolean;
  onClose: () => void;
}) {
  const t = strings(lang);
  const marks = useView().read[novel.slug] ?? {};
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;
  const currentRef = useRef<HTMLAnchorElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawer = useDrawerLayout();

  // Moves focus into the drawer when it opens.
  useEffect(() => {
    if (open && drawer) closeRef.current?.focus();
  }, [open, drawer]);

  // Keeps the open chapter in view in the list.
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest" });
  }, [id, open]);

  return (
    // A closed drawer is off screen; `inert` keeps its links out of the tab order and away from screen readers.
    <nav className={cx(styles.toc, open && styles.open)} aria-label={t.contents} inert={drawer && !open}>
      <IconButton
        ref={closeRef}
        className={styles.tocClose}
        icon={ICONS.close}
        label={t.closeContents}
        onClick={onClose}
      />
      <div className={styles.tocHead}>
        <div className={styles.tocLinks}>
          <Link href="/" onClick={onClose}>
            ← {t.library}
          </Link>
        </div>
        {lang === "ja" ? (
          <>
            <div className={cx(styles.novelMain, styles.ja)} lang="ja">
              {novel.title.ja}
            </div>
            <div className={styles.alt}>
              <span className="tag">EN</span>
              <span>{novel.title.en}</span>
            </div>
          </>
        ) : (
          <>
            <div className={styles.novelMain}>{novel.title.en}</div>
            {novel.title.romaji && (
              <div className={styles.alt}>
                <span className="tag">Rōmaji</span>
                <span className={styles.romaji}>{novel.title.romaji}</span>
              </div>
            )}
            <div className={styles.alt}>
              <span className="tag">日本語</span>
              <span className={styles.ja} lang="ja">
                {novel.title.ja}
              </span>
            </div>
          </>
        )}
        <div className={styles.meta}>{t.translated(done, novel.chapters.length)}</div>
        <Link className={styles.tocContents} href={`/${novel.slug}`} onClick={onClose}>
          {t.contentsPage} →
        </Link>
      </div>
      <ol>
        {novel.chapters.map((chapter) => {
          const current = chapter.id === id;
          const className = current
            ? styles.current
            : chapter.langs.includes(lang)
              ? undefined
              : styles.pending;
          return (
            <li key={chapter.id}>
              <Link
                href={`/${novel.slug}/chapters/${chapter.id}`}
                className={className}
                aria-current={current ? "page" : undefined}
                ref={current ? currentRef : undefined}
                onClick={onClose}
              >
                <span className={styles.n}>{chapterNumber(chapter, lang)}</span>
                <span>{chapterTitle(chapter, lang)}</span>
                {marks[chapter.id] === "read" && (
                  <span className={styles.read} aria-label={t.readTick} role="img">
                    ✓
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
