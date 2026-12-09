import { useEffect, useRef } from "react";
import type { Lang, NovelManifest } from "@/shared/schema.ts";
import { cx } from "@/src/lib/cx.ts";
import { chapterNumber, chapterTitle, strings } from "@/src/lib/i18n.ts";
import { Link } from "@/src/lib/router.tsx";
import { useView } from "@/src/state/store.ts";
import styles from "@/src/pages/ChapterPage/Toc.module.css";

/**
 * A chapter page's section of the site menu: the novel's titles, translation progress, a link to the
 * contents page and the chapter list with the open chapter marked and read chapters ticked.
 */
export function Toc({ novel, id, lang }: { novel: NovelManifest; id: string; lang: Lang }) {
  const t = strings(lang);
  const marks = useView().read[novel.slug] ?? {};
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;
  const currentRef = useRef<HTMLAnchorElement>(null);

  // Keeps the open chapter in view in the menu, which stays mounted (and keeps its scroll) while closed.
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest" });
  }, [id]);

  return (
    <section className={styles.toc} aria-label={t.contents}>
      <div className={styles.tocHead}>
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
        <Link className={styles.tocContents} href={`/${novel.slug}`}>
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
    </section>
  );
}
