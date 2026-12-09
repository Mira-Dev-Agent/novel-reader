import type { ChapterEntry, Lang } from "../../../shared/schema.ts";
import { chapterLabel, strings } from "../../lib/i18n.ts";
import { Link } from "../../lib/router.tsx";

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
  const link = (chapter: ChapterEntry | null, cls: string, word: string) =>
    chapter ? (
      <Link className={cls} href={`/${slug}/chapters/${chapter.id}`}>
        <small>{word}</small>
        {chapterLabel(chapter, lang)}
      </Link>
    ) : (
      <span className={`${cls} disabled`} aria-hidden="true">
        <small>{word}</small>—
      </span>
    );
  return (
    <nav className={top ? "chapter-nav top" : "chapter-nav"} aria-label={`${t.previous} / ${t.next}`}>
      {link(prev, "prev", t.previous)}
      {link(next, "next", t.next)}
    </nav>
  );
}
