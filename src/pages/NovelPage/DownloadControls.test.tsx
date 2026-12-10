// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chapterGroups } from "@/shared/content.ts";
import { SCHEMA_VERSION, type NovelManifest } from "@/shared/schema.ts";
import { downloads, type NovelDownloads } from "@/src/offline/downloads.ts";
import { PartDownload } from "@/src/pages/NovelPage/DownloadControls.tsx";

const novel: NovelManifest = {
  schemaVersion: SCHEMA_VERSION,
  slug: "novel",
  aliases: [],
  title: { en: "Novel", ja: "小説" },
  volumes: [],
  chapters: ["a", "b", "c", "d"].map((id, index) => ({
    id,
    no: String(index + 1),
    title: { en: id, ja: id },
    langs: ["en", "ja"],
  })),
  parts: [{ title: { en: "Part One", ja: "第一部" }, first: "a" }],
};
const group = chapterGroups(novel)[0];

/** Part One while its download runs: a stored, b being fetched, c and d waiting. */
const downloading: NovelDownloads = {
  loaded: true,
  stored: new Map([["a", { en: null, ja: null }]]),
  size: 100,
  wholeNovel: false,
  wholeParts: ["a"],
  job: {
    running: true,
    total: 4,
    done: 1,
    failed: 0,
    active: new Set(["b"]),
    queued: new Set(["c", "d"]),
    requested: ["a", "b", "c", "d"],
    error: null,
  },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("part download menu", () => {
  it("stops the part's pending chapters when deleting its downloads during a download", () => {
    if (!group) throw new Error("no group");
    const remove = vi.spyOn(downloads, "remove").mockResolvedValue();
    render(<PartDownload novel={novel} group={group} state={downloading} lang="en" />);
    fireEvent.click(screen.getByRole("button", { name: /^Downloads: Part One/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop and delete 1 download" }));
    expect(remove).toHaveBeenCalledTimes(1);
    expect([...(remove.mock.calls[0]?.[1] ?? [])].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("deletes only the stored chapters when nothing is downloading", () => {
    if (!group) throw new Error("no group");
    const remove = vi.spyOn(downloads, "remove").mockResolvedValue();
    render(<PartDownload novel={novel} group={group} state={{ ...downloading, job: null }} lang="en" />);
    fireEvent.click(screen.getByRole("button", { name: /^Downloads: Part One/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete 1 download" }));
    expect(remove.mock.calls[0]?.[1]).toEqual(["a"]);
  });
});
