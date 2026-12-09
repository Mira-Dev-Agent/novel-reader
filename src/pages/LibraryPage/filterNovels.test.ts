import { describe, expect, it } from "vitest";
import type { LibraryEntry } from "@/shared/schema.ts";
import { filterNovels, fold } from "@/src/pages/LibraryPage/filterNovels.ts";

const novel = (
  slug: string,
  title: LibraryEntry["title"],
  tagline?: LibraryEntry["tagline"],
): LibraryEntry => ({
  slug,
  aliases: [],
  title,
  ...(tagline ? { tagline } : {}),
  colors: undefined,
  chapterCount: 1,
  translatedCount: 0,
});

const novels = [
  novel(
    "stream",
    { en: "The Streamer", ja: "配信者", romaji: "Haishinsha" },
    { en: "A quiet idol", ja: "静かなアイドル" },
  ),
  novel("garden", { en: "Garden Days", ja: "がーでん" }),
];
const slugs = (query: string) => filterNovels(novels, query).map((n) => n.slug);

describe("filterNovels", () => {
  it("keeps every novel for a blank query", () => {
    expect(slugs("  ")).toEqual(["stream", "garden"]);
  });
  it("matches English, Japanese and rōmaji titles and taglines in either language", () => {
    expect(slugs("streamer")).toEqual(["stream"]);
    expect(slugs("配信")).toEqual(["stream"]);
    expect(slugs("haishin")).toEqual(["stream"]);
    expect(slugs("idol")).toEqual(["stream"]);
    expect(slugs("アイドル")).toEqual(["stream"]);
    expect(slugs("days")).toEqual(["garden"]);
  });
  it("requires every word and ignores case, width and Latin accents", () => {
    expect(slugs("THE quiet")).toEqual(["stream"]);
    expect(slugs("the garden")).toEqual([]);
    expect(slugs("ＧＡＲＤＥＮ")).toEqual(["garden"]);
    expect(fold("Rōmaji")).toBe("romaji");
  });
  it("keeps kana voicing marks distinct", () => {
    expect(slugs("かーでん")).toEqual([]);
    expect(slugs("がーでん")).toEqual(["garden"]);
  });
});
