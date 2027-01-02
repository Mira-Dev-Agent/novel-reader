// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChapterEntry,
  LibraryEntry,
  NovelManifest,
  SCHEMA_VERSION,
  type NovelManifest as Manifest,
} from "@/shared/schema.ts";
import { ChapterLabel } from "@/src/components/ChapterLabel/ChapterLabel.tsx";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { chapterLabel, chapterNumber, strings } from "@/src/lib/i18n.ts";
import { interfaceLang, originalOf, originalTag, slotTag } from "@/src/lib/original.ts";
import { OriginalContext } from "@/src/state/original.ts";
import { store } from "@/src/state/store.ts";
import { NovelPage } from "@/src/pages/NovelPage/NovelPage.tsx";
import { NovelRoute } from "@/src/app/NovelRoute.tsx";

// The manifest never arrives unless a test sets one, so a route shows its loading status.
const manifests = vi.hoisted((): { next: unknown } => ({ next: undefined }));
vi.mock("@/src/lib/content.ts", async (original) => ({
  ...(await original<typeof import("@/src/lib/content.ts")>()),
  loadManifest: () =>
    manifests.next === undefined ? new Promise<never>(() => undefined) : Promise.resolve(manifests.next),
}));

const entry = (no: string, en?: string) =>
  ChapterEntry.parse({
    id: `c${no || "x"}`,
    no,
    title: { ...(en ? { en } : {}), ja: "标题" },
    langs: ["ja"],
  });

describe("original language helpers", () => {
  it("defaults to Japanese", () => {
    expect(originalTag({})).toBe("ja");
    expect(originalTag(undefined)).toBe("ja");
    expect(originalTag({ original: "unknown" } as never)).toBe("ja");
    expect(originalOf({}).name).toBe("日本語");
  });

  it("describes a Chinese original", () => {
    const zh = originalOf({ original: "zh-Hans" });
    expect(zh.tag).toBe("zh-Hans");
    expect(zh.name).toBe("中文");
    expect(zh.romanisation).toBe("Pinyin");
    expect(zh.number("12")).toBe("第12章");
  });

  it("keeps the English interface on a Chinese original and tags the text by slot", () => {
    expect(interfaceLang("ja", "ja")).toBe("ja");
    expect(interfaceLang("ja", "zh-Hans")).toBe("en");
    expect(interfaceLang("en", "zh-Hans")).toBe("en");
    expect(slotTag("ja", "zh-Hans")).toBe("zh-Hans");
    expect(slotTag("en", "zh-Hans")).toBe("en");
  });

  it("numbers and labels chapters in the original's style", () => {
    expect(chapterNumber(entry("7"), "ja", "ja")).toBe("7話");
    expect(chapterNumber(entry("7"), "ja", "zh-Hans")).toBe("第7章");
    expect(chapterNumber(entry("7"), "en", "zh-Hans")).toBe("7");
    expect(chapterNumber(entry(""), "ja", "zh-Hans")).toBe("–");
    expect(chapterLabel(entry("7", "Title"), "ja", "zh-Hans")).toBe("第7章\u3000标题");
    expect(chapterLabel(entry("7", "Title"), "en", "zh-Hans")).toBe("Chapter 7: Title");
    expect(chapterLabel(entry("7", "タイトル"), "ja", "ja")).toBe("7話\u3000标题");
  });

  it("words a gap for one chapter and for a range", () => {
    expect(strings("en").gap(10, 20)).toBe("Chapters 10–20 aren't available");
    expect(strings("en").gap(5, 5)).toBe("Chapter 5 isn't available");
  });
});

describe("schema", () => {
  it("accepts an original language and a gap, and rejects others", () => {
    expect(
      ChapterEntry.safeParse({ id: "a", no: "1", title: { ja: "x" }, langs: [], gap: { from: 2, to: 9 } })
        .success,
    ).toBe(true);
    expect(
      ChapterEntry.safeParse({ id: "a", no: "1", title: { ja: "x" }, langs: [], gap: { from: 9, to: 2 } })
        .success,
    ).toBe(false);
    const library = {
      slug: "a",
      aliases: [],
      title: { en: "A", ja: "甲" },
      chapterCount: 0,
      translatedCount: 0,
    };
    expect(LibraryEntry.safeParse({ ...library, original: "zh-Hans" }).success).toBe(true);
    expect(LibraryEntry.safeParse({ ...library, original: "zh" }).success).toBe(false);
  });
});

const chinese: Manifest = NovelManifest.parse({
  schemaVersion: SCHEMA_VERSION,
  slug: "sample-zh",
  aliases: [],
  title: { en: "Sample Novel", ja: "示例小说", romaji: "Shìlì Xiǎoshuō" },
  tagline: { en: "An English tagline", ja: "中文简介" },
  synopsis: { en: ["English synopsis."], ja: ["中文内容简介。"] },
  volumes: [],
  original: "zh-Hans",
  chapters: [
    { id: "001", no: "1", title: { en: "One", ja: "一" }, langs: ["en", "ja"] },
    { id: "002", no: "2", title: { en: "Two", ja: "二" }, langs: ["en", "ja"] },
    {
      id: "end",
      no: "",
      title: { en: "Epilogue", ja: "尾声" },
      langs: ["en", "ja"],
      gap: { from: 3, to: 40 },
    },
  ],
  parts: [
    { title: { en: "Part One", ja: "第一卷" }, first: "001" },
    { title: { ja: "终卷" }, first: "end" },
  ],
});
const chineseEntry: LibraryEntry = {
  slug: "sample-zh",
  aliases: [],
  title: chinese.title,
  colors: undefined,
  chapterCount: 3,
  translatedCount: 3,
  original: "zh-Hans",
};

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  store.setSettings({ lang: "en" });
});
afterEach(() => {
  manifests.next = undefined;
  cleanup();
  vi.unstubAllGlobals();
  store.setSettings({ lang: "en" });
});

describe("a Chinese novel's pages", () => {
  it("label the language switch with Chinese and keep the English interface on the original", () => {
    render(
      <OriginalContext value="zh-Hans">
        <TopBar title="Title" novel={chinese.title} />
      </OriginalContext>,
    );
    const toggle = screen.getByRole("button", { name: "Language: English, switch to Chinese" });
    expect(screen.getByText("中文").getAttribute("lang")).toBe("zh-Hans");
    expect(screen.getByText("Pinyin")).toBeTruthy();
    fireEvent.click(toggle);
    expect(store.getView().settings.lang).toBe("ja");
    screen.getByRole("button", { name: "Language: Chinese, switch to English" });
    expect(screen.getByRole("button", { name: "Reading settings" })).toBeTruthy();
    expect(screen.getByText("示例小说").getAttribute("lang")).toBe("zh-Hans");
  });

  it("show the original's chapter numbers, Chinese tags, the English tagline and the gap above its part", () => {
    store.setSettings({ lang: "ja" });
    const { container } = render(
      <OriginalContext value="zh-Hans">
        <NovelPage entry={chineseEntry} novel={chinese} />
      </OriginalContext>,
    );
    // Interface strings stay English.
    expect(screen.getByText("Chapters")).toBeTruthy();
    expect(screen.getByText("第1章")).toBeTruthy();
    expect(screen.getByText("一").getAttribute("lang")).toBe("zh-Hans");
    const synopsis = screen.getByText("中文内容简介。").closest("section");
    expect(synopsis?.getAttribute("lang")).toBe("zh-Hans");
    expect(screen.getByText("An English tagline").getAttribute("lang")).toBe("en");
    expect(screen.queryByText("中文简介")).toBeNull();

    const gap = screen.getByText("Chapters 3–40 aren't available");
    const heading = screen.getByText("终卷");
    expect(heading.getAttribute("lang")).toBe("zh-Hans");
    // The gap line comes right before the part heading it precedes.
    expect(gap.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelectorAll("li").length).toBeGreaterThan(0);
  });

  it("tag an English title fallback with the original language", () => {
    const untitled = NovelManifest.parse({
      ...chinese,
      chapters: [{ id: "001", no: "1", title: { ja: "一" }, langs: ["ja"] }],
      parts: [],
    });
    render(
      <OriginalContext value="zh-Hans">
        <NovelPage entry={chineseEntry} novel={untitled} />
      </OriginalContext>,
    );
    expect(screen.getByText("1")).toBeTruthy();
    expect(screen.getByText("一").getAttribute("lang")).toBe("zh-Hans");
  });
});

describe("chapter labels as markup", () => {
  it("tag the whole label in the original slot and only a fallback title in English", () => {
    const { container } = render(
      <OriginalContext value="zh-Hans">
        <p>
          <ChapterLabel entry={entry("3")} lang="ja" />
        </p>
        <p>
          <ChapterLabel entry={entry("3")} lang="en" />
        </p>
        <p>
          <ChapterLabel entry={entry("4", "Four")} lang="en" />
        </p>
      </OriginalContext>,
    );
    const [ja, fallback, english] = [...container.querySelectorAll("p")];
    expect(ja?.querySelector("span")?.getAttribute("lang")).toBe("zh-Hans");
    expect(ja?.textContent).toBe("第3章\u3000标题");
    expect(fallback?.textContent).toBe("Chapter 3: 标题");
    expect(fallback?.querySelector("span")?.textContent).toBe("标题");
    expect(fallback?.querySelector("span")?.getAttribute("lang")).toBe("zh-Hans");
    expect(english?.textContent).toBe("Chapter 4: Four");
    expect(english?.querySelector("span")).toBeNull();
  });
});

describe("a Chinese novel's route", () => {
  it("shows its loading status in English and sets the page language before the manifest arrives", () => {
    store.setSettings({ lang: "ja" });
    render(
      <NovelRoute
        route={{ page: "novel", slug: "sample-zh" }}
        entry={chineseEntry}
        libraryPending={false}
        lang="ja"
      />,
    );
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dataset.original).toBe("zh-Hans");
    expect(screen.queryByText("読み込み中…")).toBeNull();
  });

  it("takes the original from the manifest once it loads, over a library entry without one", async () => {
    store.setSettings({ lang: "ja" });
    const stale: LibraryEntry = { ...chineseEntry };
    delete stale.original;
    manifests.next = chinese;
    render(
      <NovelRoute
        route={{ page: "novel", slug: "sample-zh" }}
        entry={stale}
        libraryPending={false}
        lang="ja"
      />,
    );
    expect(await screen.findByText("An English tagline")).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dataset.original).toBe("zh-Hans");
  });
});

describe("a gap inside a part", () => {
  it("gets its own full-width row in the chapter list", () => {
    const midGap = NovelManifest.parse({ ...chinese, parts: [] });
    render(
      <OriginalContext value="zh-Hans">
        <NovelPage entry={chineseEntry} novel={midGap} />
      </OriginalContext>,
    );
    const row = screen.getByText("Chapters 3–40 aren't available").closest("li");
    expect(row?.querySelector("a")).toBeNull();
    expect(row?.nextElementSibling?.querySelector("a")?.textContent).toContain("Epilogue");
  });
});
