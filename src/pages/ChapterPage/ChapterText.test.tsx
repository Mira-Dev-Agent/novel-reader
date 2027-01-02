// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type ChapterEntry, type ChapterFile, type NovelManifest } from "@/shared/schema.ts";
import { ContentError } from "@/src/lib/content.ts";
import { ChapterText, SPINNER_DELAY_MS } from "@/src/pages/ChapterPage/ChapterText.tsx";

const loadChapter = vi.hoisted(() => vi.fn(() => new Promise<never>(() => undefined)));
vi.mock("@/src/lib/content.ts", async (original) => ({
  ...(await original<typeof import("@/src/lib/content.ts")>()),
  loadChapter,
}));

const prefetchChapters = vi.hoisted(() => vi.fn());
vi.mock("@/src/lib/prefetch.ts", () => ({ prefetchChapters }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  loadChapter.mockReset();
  loadChapter.mockImplementation(() => new Promise<never>(() => undefined));
  prefetchChapters.mockClear();
});

const novel = { slug: "novel" } as NovelManifest;
const entry = (rev?: ChapterEntry["rev"]): ChapterEntry => ({
  id: "001",
  no: "1",
  title: { ja: "一" },
  langs: ["en", "ja"],
  rev,
});

const view = (chapter: ChapterEntry) => (
  <ChapterText
    novel={novel}
    chapter={chapter}
    next={null}
    index={0}
    total={1}
    lang="en"
    anchorRef={{ current: null }}
    controlsRef={{ current: null }}
    onSwitch={() => undefined}
  />
);

describe("ChapterText", () => {
  it("loads the text with the manifest's tag for the language, and again when the tag changes", () => {
    const { rerender } = render(view(entry({ en: "r1", ja: "j1" })));
    expect(loadChapter).toHaveBeenLastCalledWith("novel", "001", "en", "r1");
    rerender(view(entry({ en: "r2", ja: "j1" })));
    expect(loadChapter).toHaveBeenLastCalledWith("novel", "001", "en", "r2");
    rerender(view(entry()));
    expect(loadChapter).toHaveBeenLastCalledWith("novel", "001", "en", undefined);
    expect(loadChapter).toHaveBeenCalledTimes(3);
  });
});

const text: ChapterFile = {
  schemaVersion: SCHEMA_VERSION,
  body: [{ t: "p", c: [{ k: "t", text: "Chapter text" }] }],
  tlNotes: [],
};
const next: ChapterEntry = {
  id: "002",
  no: "2",
  title: { ja: "二" },
  langs: ["en", "ja"],
  rev: { en: "n1", ja: "m1" },
};
const withNext = (chapter: ChapterEntry, after: ChapterEntry | null, lang: "en" | "ja" = "en") => (
  <ChapterText
    novel={novel}
    chapter={chapter}
    next={after}
    index={0}
    total={2}
    lang={lang}
    anchorRef={{ current: null }}
    controlsRef={{ current: null }}
    onSwitch={() => undefined}
  />
);

describe("loading state", () => {
  it("shows the spinner only once the load has taken longer than the delay", () => {
    vi.useFakeTimers();
    render(view(entry({ en: "r1", ja: "j1" })));
    expect(screen.queryByRole("status")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(SPINNER_DELAY_MS - 1);
    });
    expect(screen.queryByRole("status")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("shows text that is already loaded without the spinner first", async () => {
    loadChapter.mockImplementation(() => Promise.resolve(text) as Promise<never>);
    render(view(entry({ en: "r1", ja: "j1" })));
    expect(await screen.findByText("Chapter text")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows an error at once", async () => {
    loadChapter.mockImplementation(() => Promise.reject(new ContentError("failed", "x")));
    render(view(entry({ en: "r1", ja: "j1" })));
    expect(await screen.findByRole("alert")).toBeTruthy();
  });
});

describe("background loading", () => {
  it("starts once the text is on screen, with the next chapter, and not again on a re-render", async () => {
    loadChapter.mockImplementation(() => Promise.resolve(text) as Promise<never>);
    const chapter = entry({ en: "r1", ja: "j1" });
    const { rerender } = render(withNext(chapter, next));
    await screen.findByText("Chapter text");
    // The text comes from a resolved promise, so React can commit it (and findByText see it) before it runs the
    // passive effect that starts background loading: wait for the call rather than expecting it at once.
    await vi.waitFor(() => {
      expect(prefetchChapters).toHaveBeenCalledTimes(1);
    });
    expect(prefetchChapters).toHaveBeenLastCalledWith(novel, chapter, next, "en");
    // A re-render with equal entries (a refreshed manifest with nothing changed) schedules nothing new.
    rerender(withNext({ ...chapter }, { ...next }));
    expect(prefetchChapters).toHaveBeenCalledTimes(1);
    // A newer version of the next chapter does.
    const updated = { ...next, rev: { en: "n2", ja: "m1" } };
    rerender(withNext(chapter, updated));
    expect(prefetchChapters).toHaveBeenCalledTimes(2);
    expect(prefetchChapters).toHaveBeenLastCalledWith(novel, chapter, updated, "en");
  });

  it("doesn't start while the text is loading or after it failed", async () => {
    vi.useFakeTimers();
    const { unmount } = render(withNext(entry({ en: "r1", ja: "j1" }), next));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(prefetchChapters).not.toHaveBeenCalled();
    unmount();
    vi.useRealTimers();
    loadChapter.mockImplementation(() => Promise.reject(new ContentError("failed", "x")));
    render(withNext(entry({ en: "r1", ja: "j1" }), next));
    await screen.findByRole("alert");
    expect(prefetchChapters).not.toHaveBeenCalled();
  });

  it("starts again for a language switch or a return visit", async () => {
    loadChapter.mockImplementation(() => Promise.resolve(text) as Promise<never>);
    const chapter = entry({ en: "r1", ja: "j1" });
    // Each visit waits for its call: the passive effect that starts background loading can run after the text shows.
    const visit = async (lang: "en" | "ja", calls: number) => {
      const shown = render(withNext(chapter, next, lang));
      await screen.findByText("Chapter text");
      await vi.waitFor(() => {
        expect(prefetchChapters).toHaveBeenCalledTimes(calls);
      });
      return shown;
    };
    // The page remounts the chapter for each language and each visit.
    (await visit("en", 1)).unmount();
    (await visit("ja", 2)).unmount();
    await visit("en", 3);
    expect(prefetchChapters.mock.calls.map((call: unknown[]) => call[3] as string)).toEqual([
      "en",
      "ja",
      "en",
    ]);
  });

  it("starts from the placeholder of a chapter without the reading language", () => {
    const jaOnly: ChapterEntry = { ...entry({ ja: "j1" }), langs: ["ja"] };
    render(withNext(jaOnly, next));
    expect(loadChapter).not.toHaveBeenCalled();
    expect(prefetchChapters).toHaveBeenCalledTimes(1);
    expect(prefetchChapters).toHaveBeenLastCalledWith(novel, jaOnly, next, "en");
  });
});

describe("a Chinese original", () => {
  const zh = { slug: "novel", original: "zh-Hans" } as NovelManifest;
  const only = (langs: ChapterEntry["langs"]): ChapterEntry => ({
    id: "001",
    no: "7",
    title: { ja: "一" },
    langs,
  });
  const show = (chapter: ChapterEntry, lang: "en" | "ja") =>
    render(
      <ChapterText
        novel={zh}
        chapter={chapter}
        next={null}
        index={0}
        total={1}
        lang={lang}
        anchorRef={{ current: null }}
        controlsRef={{ current: null }}
        onSwitch={() => undefined}
      />,
    );

  it("tags the original text and numbers it in the original's style, with English interface text", () => {
    const { container } = show(only(["en"]), "ja");
    expect(container.querySelector("article")?.getAttribute("lang")).toBe("zh-Hans");
    expect(screen.getByText("第7章 · 1 / 1")).toBeTruthy();
    expect(
      screen
        .getByText("The original text of this chapter isn't available.")
        .closest("[lang]")
        ?.getAttribute("lang"),
    ).toBe("en");
    expect(screen.getByRole("button", { name: "Read in English" }).getAttribute("lang")).toBe("en");
  });

  it("offers the original in Chinese from the English slot and tags the original title", () => {
    show(only(["ja"]), "en");
    expect(screen.getByRole("button", { name: "阅读中文原文" }).getAttribute("lang")).toBe("zh-Hans");
    expect(screen.getByRole("heading", { level: 1 }).getAttribute("lang")).toBe("zh-Hans");
  });
});
