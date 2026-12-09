// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type LibraryEntry, type NovelManifest } from "@/shared/schema.ts";
import { store } from "@/src/state/store.ts";
import { NovelPage } from "@/src/pages/NovelPage/NovelPage.tsx";
import { quickSelect } from "@/src/pages/NovelPage/quickSelect.ts";

const chapters = ["a", "b", "c", "d", "e"].map((id, index) => ({
  id,
  no: String(index + 1),
  title: { en: `Title ${id}`, ja: `題 ${id}` },
  langs: ["en" as const, "ja" as const],
}));

const novel: NovelManifest = {
  schemaVersion: SCHEMA_VERSION,
  slug: "novel",
  aliases: [],
  title: { en: "Novel", ja: "小説" },
  volumes: [],
  chapters,
};
const entry: LibraryEntry = {
  slug: "novel",
  aliases: [],
  title: novel.title,
  colors: undefined,
  chapterCount: 5,
  translatedCount: 5,
};

beforeEach(() => {
  // The sync API is unreachable in tests; changes stay queued in the store.
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("quickSelect", () => {
  const marks = { b: "read", d: "read", e: "unread" };
  it.each([
    ["all", ["a", "b", "c", "d", "e"]],
    ["none", []],
    ["read", ["b", "d"]],
    ["unread", ["a", "c", "e"]],
    ["upToLatest", ["a", "b", "c", "d"]],
  ] as const)("%s", (action, ids) => {
    expect([...quickSelect(chapters, marks, action)]).toEqual(ids);
  });

  it("selects nothing up to the latest read when nothing is read", () => {
    expect(quickSelect(chapters, {}, "upToLatest").size).toBe(0);
  });
});

describe("contents page edit mode", () => {
  it("selects a range with shift-click and marks it read", () => {
    render(<NovelPage entry={entry} novel={novel} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const boxes = screen.getAllByRole<HTMLInputElement>("checkbox");
    expect(boxes).toHaveLength(5);
    fireEvent.click(boxes[1] as HTMLInputElement);
    fireEvent.click(boxes[3] as HTMLInputElement, { shiftKey: true });
    expect(boxes.map((box) => box.checked)).toEqual([false, true, true, true, false]);
    expect(screen.getByText("3 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));
    expect(store.getView().read.novel).toMatchObject({ b: "read", c: "read", d: "read" });
    expect(screen.getByText("0 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getAllByRole("img", { name: "Read" })).toHaveLength(3);
  });

  it("shows part headings and selects a range across them", () => {
    const parts = [
      { title: { en: "Part One", ja: "第一部" }, first: "b" },
      { title: { ja: "第二部" }, first: "d" },
    ];
    render(<NovelPage entry={entry} novel={{ ...novel, parts }} />);
    expect(screen.getByRole("heading", { level: 3, name: "Part One" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 3, name: "第二部" }).getAttribute("lang")).toBe("ja");
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const boxes = screen.getAllByRole<HTMLInputElement>("checkbox");
    fireEvent.click(boxes[0] as HTMLInputElement);
    fireEvent.click(boxes[4] as HTMLInputElement, { shiftKey: true });
    expect(boxes.map((box) => box.checked)).toEqual([true, true, true, true, true]);
  });
});
