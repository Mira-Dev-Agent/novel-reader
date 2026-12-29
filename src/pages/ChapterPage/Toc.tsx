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
import { originalOf } from "@/src/lib/original.ts";
import { Link } from "@/src/lib/router.tsx";
import { useInterfaceLang } from "@/src/state/original.ts";
import { useView } from "@/src/state/store.ts";
import { Gap } from "@/src/components/Gap/Gap.tsx";
import styles from "@/src/pages/ChapterPage/Toc.module.css";

/**
 * A chapter page's section of the site menu: the novel's titles, translation progress, a link to the
 * contents page and the chapter list, under its part headings, with the open chapter marked and read
 * chapters ticked.
 */
export function Toc({ novel, id, lang }: { novel: NovelManifest; id: string; lang: Lang }) {
  const t = strings(useInterfaceLang());
  const original = originalOf(novel);
  const marks = useView().read[novel.slug] ?? {};
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;

  return (
    <nav className={styles.toc} aria-label={t.contents}>
      <div className={styles.tocHead}>
        {lang === "ja" ? (
          <>
            <div className={cx(styles.novelMain, styles.ja)} lang={original.tag}>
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
                <span className="tag">{original.romanisation}</span>
                <span className={styles.romaji}>{novel.title.romaji}</span>
              </div>
            )}
            <div className={styles.alt}>
              <span className="tag" lang={original.tag}>
                {original.name}
              </span>
              <span className={styles.ja} lang={original.tag}>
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
      {chapterGroups(novel).map((group) => (
        <div key={group.part?.first ?? ""} className={styles.group}>
          {/* A gap before a part's first chapter goes above the part's heading. */}
          {group.chapters[0]?.chapter.gap && <Gap gap={group.chapters[0].chapter.gap} />}
          {group.part && (
            <h2
              className={cx(styles.partHeading, partIsOriginal(group.part, lang) && styles.ja)}
              lang={partIsOriginal(group.part, lang) ? original.tag : undefined}
            >
              {partTitle(group.part, lang)}
            </h2>
          )}
          <ol>
            {group.chapters.map(({ chapter }, i) => {
              const current = chapter.id === id;
              const className = current
                ? styles.current
                : chapter.langs.includes(lang)
                  ? undefined
                  : styles.pending;
              return (
                <li key={chapter.id}>
                  {chapter.gap && i > 0 && <Gap gap={chapter.gap} />}
                  <Link
                    href={`/${novel.slug}/chapters/${chapter.id}`}
                    className={className}
                    aria-current={current ? "page" : undefined}
                  >
                    <span className={styles.n} lang={lang === "ja" ? original.tag : undefined}>
                      {chapterNumber(chapter, lang, original.tag)}
                    </span>
                    <span lang={titleIsOriginal(chapter, lang) ? original.tag : undefined}>
                      {chapterTitle(chapter, lang)}
                    </span>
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
        </div>
      ))}
    </nav>
  );
}
