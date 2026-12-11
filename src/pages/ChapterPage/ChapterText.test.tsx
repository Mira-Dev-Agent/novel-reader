// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChapterEntry, NovelManifest } from "@/shared/schema.ts";
import { ChapterText } from "@/src/pages/ChapterPage/ChapterText.tsx";

const loadChapter = vi.hoisted(() => vi.fn(() => new Promise<never>(() => undefined)));
vi.mock("@/src/lib/content.ts", async (original) => ({
  ...(await original<typeof import("@/src/lib/content.ts")>()),
  loadChapter,
}));

afterEach(() => {
  cleanup();
  loadChapter.mockClear();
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
    index={0}
    total={1}
    lang="en"
    keepFractionRef={{ current: null }}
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
