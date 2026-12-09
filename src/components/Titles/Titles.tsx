import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/components/Titles/Titles.module.css";

type Title = LibraryEntry["title"];

/** The sizes the title block is drawn at: `hero` on the contents page, `card` on a library card. */
const VARIANTS = {
  hero: { main: styles.heroMain, alt: styles.heroAlt },
  card: { main: styles.cardMain, alt: styles.cardAlt },
} as const;

/** The novel's title in the reading language, with its other forms on labelled lines below. */
export function Titles({
  title,
  lang,
  variant,
}: {
  title: Title;
  lang: Lang;
  variant: keyof typeof VARIANTS;
}) {
  const main = VARIANTS[variant].main;
  const alt = cx(styles.alt, VARIANTS[variant].alt);
  if (lang === "ja")
    return (
      <>
        <div className={cx(main, styles.ja)} lang="ja">
          {title.ja}
        </div>
        <div className={alt}>
          <span className="tag">EN</span>
          <span>{title.en}</span>
        </div>
      </>
    );
  return (
    <>
      <div className={main}>{title.en}</div>
      {title.romaji && (
        <div className={alt}>
          <span className="tag">Rōmaji</span>
          <span className={styles.romaji}>{title.romaji}</span>
        </div>
      )}
      <div className={alt}>
        <span className="tag">日本語</span>
        <span className={styles.ja} lang="ja">
          {title.ja}
        </span>
      </div>
    </>
  );
}
