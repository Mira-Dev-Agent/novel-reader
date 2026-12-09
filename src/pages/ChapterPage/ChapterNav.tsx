import type { ChapterEntry, Lang } from "@/shared/schema.ts";
import { chapterLabel, strings } from "@/src/lib/i18n.ts";
import { cx } from "@/src/lib/cx.ts";
import { Link } from "@/src/lib/router.tsx";
import styles from "@/src/pages/ChapterPage/ChapterNav.module.css";

/** Previous and next chapter links; the compact copy sits above the chapter text. */
export function ChapterNav({
  slug,
  prev,
  next,
  lang,
  top,
}: {
  slug: string;
  prev: ChapterEntry | null;
  next: ChapterEntry | null;
  lang: Lang;
  top?: boolean;
}) {
  const t = strings(lang);
  const link = (chapter: ChapterEntry | null, cls: string | undefined, word: string) =>
    chapter ? (
      <Link className={cls} href={`/${slug}/chapters/${chapter.id}`}>
        <small>{word}</small>
        {chapterLabel(chapter, lang)}
      </Link>
    ) : (
      <span className={styles.disabled} aria-hidden="true">
        <small>{word}</small>—
      </span>
    );
  return (
    <nav className={cx(styles.chapterNav, top && styles.top)} aria-label={`${t.previous} / ${t.next}`}>
      {link(prev, undefined, t.previous)}
      {link(next, styles.next, t.next)}
    </nav>
  );
}
