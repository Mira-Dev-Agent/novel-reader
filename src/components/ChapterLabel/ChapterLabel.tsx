import type { ChapterEntry, Lang } from "@/shared/schema.ts";
import { chapterPrefix, chapterTitle, titleIsOriginal } from "@/src/lib/i18n.ts";
import { useOriginal } from "@/src/state/original.ts";

/**
 * `chapterLabel` as markup, with the original's language tag on the parts written in it: the whole label in the
 * original slot, and only a fallback original title after an English number.
 */
export function ChapterLabel({ entry, lang }: { entry: ChapterEntry; lang: Lang }) {
  const original = useOriginal();
  const prefix = chapterPrefix(entry, lang, original);
  const title = chapterTitle(entry, lang);
  if (lang === "ja") return <span lang={original}>{prefix + title}</span>;
  return (
    <>
      {prefix}
      {titleIsOriginal(entry, lang) ? <span lang={original}>{title}</span> : title}
    </>
  );
}
