import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, type ChapterEntry, type NovelManifest } from "@/shared/schema.ts";
import {
  chapterStatus,
  isRevUpdated,
  needsDownload,
  summarize,
  type StoredLangs,
} from "@/src/offline/status.ts";

const entry = (id: string, extra: Partial<ChapterEntry> = {}): ChapterEntry => ({
  id,
  no: id,
  title: { ja: id },
  langs: ["en", "ja"],
  ...extra,
});

describe("isRevUpdated", () => {
  it("counts only two different tags as an update", () => {
    expect(isRevUpdated("a1", "b2")).toBe(true);
    expect(isRevUpdated("a1", "a1")).toBe(false);
    // A missing tag on either side never counts.
    expect(isRevUpdated(null, "b2")).toBe(false);
    expect(isRevUpdated(undefined, "b2")).toBe(false);
    expect(isRevUpdated("a1", undefined)).toBe(false);
  });
});

describe("chapterStatus", () => {
  const tagged = entry("1", { rev: { en: "e2", ja: "j1" } });

  it("is none with nothing stored", () => {
    expect(chapterStatus(tagged, undefined)).toBe("none");
    expect(chapterStatus(tagged, {})).toBe("none");
  });

  it("is complete when every listed language is stored at its current tag", () => {
    expect(chapterStatus(tagged, { en: "e2", ja: "j1" })).toBe("complete");
  });

  it("is updated when a tag changed", () => {
    expect(chapterStatus(tagged, { en: "e1", ja: "j1" })).toBe("updated");
  });

  it("isn't updated for files stored before tags existed, or a manifest without tags", () => {
    expect(chapterStatus(tagged, { en: null, ja: null })).toBe("complete");
    expect(chapterStatus(entry("1"), { en: "e1", ja: "j1" })).toBe("complete");
  });

  it("is updated when a language was added since the download", () => {
    expect(chapterStatus(tagged, { ja: "j1" })).toBe("updated");
  });

  it("needs nothing downloaded for a chapter with no text yet", () => {
    expect(needsDownload(entry("1", { langs: [] }), undefined)).toBe(false);
    expect(needsDownload(tagged, undefined)).toBe(true);
    expect(needsDownload(tagged, { en: "e2", ja: "j1" })).toBe(false);
    expect(needsDownload(tagged, { en: "e1", ja: "j1" })).toBe(true);
  });
});

describe("summarize", () => {
  const novel: NovelManifest = {
    schemaVersion: SCHEMA_VERSION,
    slug: "novel",
    aliases: [],
    title: { en: "Novel", ja: "小説" },
    volumes: [],
    chapters: [
      entry("p1", { rev: { en: "x2", ja: "y1" } }),
      entry("p2"),
      entry("a1"),
      entry("a2"),
      entry("a3", { langs: [] }),
      entry("b1"),
      entry("b2"),
    ],
    parts: [
      { title: { ja: "A" }, first: "a1" },
      { title: { ja: "B" }, first: "b1" },
    ],
  };
  const stored = new Map<string, StoredLangs>([
    ["p1", { en: "x1", ja: "y1" }],
    ["a1", { en: null, ja: null }],
    ["b1", { en: null, ja: null }],
    ["gone", { en: null }],
    ["p2", { en: null, ja: null, fr: null } as StoredLangs],
  ]);

  it("lists updated chapters and files the contents no longer list", () => {
    const summary = summarize(novel, stored, { wholeNovel: false, wholeParts: [] });
    expect(summary.downloaded).toBe(4);
    expect(summary.updated).toEqual(["p1"]);
    expect(summary.added).toEqual([]);
    expect(summary.orphans).toEqual([
      { id: "gone", lang: "en" },
      { id: "p2", lang: "fr" },
    ]);
  });

  it("offers new chapters only in parts downloaded as a whole, skipping chapters without text", () => {
    expect(summarize(novel, stored, { wholeNovel: false, wholeParts: ["a1"] }).added).toEqual(["a2"]);
    expect(summarize(novel, stored, { wholeNovel: true, wholeParts: [] }).added).toEqual(["a2", "b2"]);
    // Chapters before the first part are the "" part.
    expect(summarize(novel, new Map(), { wholeNovel: false, wholeParts: [""] }).added).toEqual(["p1", "p2"]);
  });
});
