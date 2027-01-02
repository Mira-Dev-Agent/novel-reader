import type { LibraryEntry } from "@/shared/schema.ts";

/**
 * Folds text for matching: NFKC (full-width letters and digits become ASCII), lower case, and Latin
 * accents removed so "romaji" finds "rōmaji". Only combining marks in U+0300–U+036F are removed, so the
 * kana voicing marks (U+3099, U+309A) stay and が does not match か.
 */
export function fold(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");
}

/**
 * The novels whose titles (English, Japanese, rōmaji) or tagline (either language) contain every
 * space-separated word of `query`, in library order. A blank query keeps every novel. The library is read as
 * published, so only string titles and taglines are searched; an entry that isn't an object never matches.
 */
export function filterNovels(novels: readonly LibraryEntry[], query: string): LibraryEntry[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...novels];
  return novels.filter((novel) => {
    if (typeof novel !== "object" || (novel as unknown) === null) return false;
    const title = novel.title as Partial<LibraryEntry["title"]> | undefined;
    const text = fold(
      [title?.en, title?.ja, title?.romaji, novel.tagline?.en, novel.tagline?.ja]
        .filter((part) => typeof part === "string")
        .join("\n"),
    );
    return words.every((word) => text.includes(word));
  });
}
