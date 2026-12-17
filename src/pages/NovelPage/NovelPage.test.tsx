// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type LibraryEntry, type NovelManifest } from "@/shared/schema.ts";
import { store } from "@/src/state/store.ts";
import { NovelPage } from "@/src/pages/NovelPage/NovelPage.tsx";
import { quickSelect } from "@/src/pages/NovelPage/quickSelect.ts";
import { setAppHint } from "@/src/appUpdate/hint.ts";
import { downloads } from "@/src/offline/downloads.ts";
import { DownloadNotices } from "@/src/pages/NovelPage/NovelDownloads.tsx";

// DownloadNotices renders nothing for a novel with no download state, so whether the page renders it at all
// is checked through a spy that keeps its behaviour.
vi.mock("@/src/pages/NovelPage/NovelDownloads.tsx", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/pages/NovelPage/NovelDownloads.tsx")>();
  return { ...original, DownloadNotices: vi.fn(original.DownloadNotices) };
});

// Unless a test says otherwise, the page runs inside the Android app, where downloads and stored copies are
// available (offline/enabled.ts).
const IN_APP = { version: "1.1.0", code: 10100 };
beforeEach(() => {
  setAppHint(IN_APP);
  vi.mocked(DownloadNotices).mockClear();
});
afterEach(() => {
  setAppHint(null);
});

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

describe("contents page download controls", () => {
  it("gives each chapter, each part and the top bar a download control, hidden in edit mode", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const parts = [{ title: { en: "Part One", ja: "第一部" }, first: "b" }];
    render(<NovelPage entry={entry} novel={{ ...novel, parts }} />);
    expect(DownloadNotices).toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: /^Download Chapter \d: Title [a-e]$/ })).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Downloads: Part One: 0/4 downloaded" })).toBeTruthy();
    const trigger = screen.getByRole("button", { name: "Download options" });
    expect(trigger.getAttribute("aria-controls")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "Download all (5)" })).toBeTruthy();
    const menu = screen.getByRole("menu", { name: "Download options" });
    expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
    // The size line is shown with the menu but isn't one of its items.
    expect(menu.textContent).not.toContain("Stored on this device");
    expect(menu.parentElement?.textContent).toContain("Stored on this device: 0 B");
    // A blur with no new focus target (Safari blurs pressed buttons) leaves it open; focus moving out closes it.
    fireEvent.focusOut(screen.getByRole("menuitem", { name: "Download all (5)" }), { relatedTarget: null });
    expect(screen.getByRole("menu", { name: "Download options" })).toBeTruthy();
    // Pressing the trigger then closes its own menu.
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu", { name: "Download options" })).toBeNull();
    fireEvent.click(trigger);
    fireEvent.focusOut(screen.getByRole("menuitem", { name: "Download all (5)" }), {
      relatedTarget: document.body,
    });
    expect(screen.queryByRole("menu", { name: "Download options" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.queryAllByRole("button", { name: /^Download Chapter/ })).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Downloads: Part One/ })).toBeNull();
  });
});

describe("contents page outside the Android app", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows no download menu, notices, chapter or part controls, and never reads the downloads", () => {
    setAppHint(null);
    const get = vi.spyOn(downloads, "get");
    const subscribe = vi.spyOn(downloads, "subscribe");
    const parts = [{ title: { en: "Part One", ja: "第一部" }, first: "b" }];
    render(<NovelPage entry={entry} novel={{ ...novel, parts }} />);
    expect(screen.getByRole("link", { name: /Title a/ })).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /^Download Chapter/ })).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Downloads: Part One/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Download options" })).toBeNull();
    expect(DownloadNotices).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });
});

it("shows the completed count and offers diagnostics on an empty stop", () => {
  const state = { loaded: true, stored: new Map(), size: 0, wholeNovel: false, wholeParts: [], job: null };
  const { rerender } = render(<DownloadNotices novel={novel} state={{ ...state, notice: 2 }} />);
  expect(screen.getByText("Downloaded 2 chapters")).toBeTruthy();
  rerender(<DownloadNotices novel={novel} state={{ ...state, notice: 0 }} />);
  expect(screen.getByText(/Download stopped/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy diagnostics" })).toBeTruthy();
});
