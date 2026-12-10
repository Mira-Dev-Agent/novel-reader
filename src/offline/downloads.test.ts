import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type ChapterEntry, type Lang, type NovelManifest } from "@/shared/schema.ts";
import { ContentError } from "@/src/lib/content.ts";
import { OfflineDb, openDatabase } from "@/src/offline/db.ts";
import { DownloadManager, type NovelDownloads } from "@/src/offline/downloads.ts";
import { summarize } from "@/src/offline/status.ts";

const chapter = (id: string, rev?: string): ChapterEntry => ({
  id,
  no: id,
  title: { ja: id },
  langs: ["en", "ja"],
  ...(rev ? { rev: { en: rev, ja: rev } } : {}),
});

const manifest = (chapters: ChapterEntry[], parts?: NovelManifest["parts"]): NovelManifest => ({
  schemaVersion: SCHEMA_VERSION,
  slug: "novel",
  aliases: [],
  title: { en: "Novel", ja: "小説" },
  volumes: [],
  chapters,
  ...(parts ? { parts } : {}),
});

type Fetcher = (id: string, lang: Lang) => Promise<unknown>;

function setup(fetcher: Fetcher = () => Promise.resolve({ ok: true }), db?: OfflineDb) {
  const store = db ?? new OfflineDb(() => openDatabase(new IDBFactory(), "test"));
  const fetched: string[] = [];
  const persist = vi.fn(() => Promise.resolve());
  const manager = new DownloadManager({
    db: store,
    fetchChapter: async (_slug, id, lang) => {
      fetched.push(`${id}.${lang}`);
      return { value: await fetcher(id, lang), size: 100 };
    },
    saveNovel: () => Promise.resolve(),
    deleteCovers: () => Promise.resolve(),
    persist,
    concurrency: 2,
  });
  /** Resolves once the novel's job has stopped running. */
  const settled = async (): Promise<NovelDownloads> => {
    await vi.waitFor(() => {
      const state = manager.get("novel");
      expect(state.loaded).toBe(true);
      expect(state.job?.running ?? false).toBe(false);
    });
    return manager.get("novel");
  };
  return { manager, db: store, fetched, persist, settled };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("DownloadManager", () => {
  it("downloads both languages of each chapter, asks for persistent storage once, and records the tags", async () => {
    const { manager, fetched, persist, settled, db } = setup();
    const novel = manifest([chapter("1", "a"), chapter("2")]);
    await manager.download(novel, ["1", "2"]);
    const state = await settled();
    expect(fetched.sort()).toEqual(["1.en", "1.ja", "2.en", "2.ja"]);
    expect(state.job).toBeNull();
    expect(state.stored.get("1")).toEqual({ en: "a", ja: "a" });
    expect(state.stored.get("2")).toEqual({ en: null, ja: null });
    expect(state.size).toBe(400);
    expect((await db.getChapterData("novel", "1", "en"))?.data).toEqual({ ok: true });
    await manager.download(novel, ["1", "2"]);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("resumes after failures, fetching only what is missing", async () => {
    let failing = true;
    const { manager, fetched, settled } = setup((id) =>
      failing && id === "2" ? Promise.reject(new ContentError("failed", "HTTP 502")) : Promise.resolve({}),
    );
    const novel = manifest([chapter("1"), chapter("2"), chapter("3")]);
    await manager.download(novel, ["1", "2", "3"]);
    let state = await settled();
    expect(state.job).toMatchObject({ error: "failed", failed: 1, done: 2, total: 3 });
    expect([...state.stored.keys()].sort()).toEqual(["1", "3"]);

    failing = false;
    fetched.length = 0;
    await manager.download(novel, state.job?.requested ?? []);
    state = await settled();
    expect(fetched.sort()).toEqual(["2.en", "2.ja"]);
    expect(state.job).toBeNull();
    expect(state.stored.size).toBe(3);
  });

  it("re-downloads only chapters whose tags changed", async () => {
    const { manager, fetched, settled } = setup();
    await manager.download(manifest([chapter("1", "a"), chapter("2", "a")]), ["1", "2"]);
    await settled();
    fetched.length = 0;
    const changed = manifest([chapter("1", "b"), chapter("2", "a")]);
    const summary = summarize(changed, manager.get("novel").stored, manager.get("novel"));
    expect(summary.updated).toEqual(["1"]);
    await manager.download(changed, summary.updated);
    const state = await settled();
    expect(fetched.sort()).toEqual(["1.en", "1.ja"]);
    expect(state.stored.get("1")).toEqual({ en: "b", ja: "b" });
  });

  it("stops on a full disk and keeps the error", async () => {
    const { manager, settled, db, fetched } = setup();
    let puts = 0;
    vi.spyOn(db, "putChapter").mockImplementation(() =>
      ++puts > 1 ? Promise.reject(new DOMException("full", "QuotaExceededError")) : Promise.resolve(),
    );
    await manager.download(manifest(["1", "2", "3", "4", "5"].map((id) => chapter(id))), [
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    const state = await settled();
    expect(state.job?.error).toBe("quota");
    // The job stopped instead of fetching every remaining chapter.
    expect(fetched.length).toBeLessThan(10);
  });

  it("stops when the sign-in expires or the app goes offline", async () => {
    for (const kind of ["session", "offline"] as const) {
      const { manager, settled } = setup(() => Promise.reject(new ContentError(kind, kind)));
      await manager.download(manifest([chapter("1"), chapter("2"), chapter("3")]), ["1", "2", "3"]);
      expect((await settled()).job?.error).toBe(kind);
    }
  });

  it("takes a single chapter out of a running download, and cancels the rest", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { manager, settled, fetched } = setup(async () => {
      await gate;
      return {};
    });
    const novel = manifest(["1", "2", "3", "4"].map((id) => chapter(id)));
    await manager.download(novel, ["1", "2", "3", "4"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job?.active.size).toBe(2);
    });
    manager.skip("novel", "4");
    expect(manager.get("novel").job).toMatchObject({ total: 3 });
    expect(manager.get("novel").job?.queued.has("4")).toBe(false);
    manager.cancel("novel");
    expect(manager.get("novel").job).toBeNull();
    release();
    const state = await settled();
    expect(state.stored.size).toBe(0);
    expect(fetched.some((f) => f.startsWith("4."))).toBe(false);
  });

  it("records whole downloads and forgets a part once one of its chapters is deleted", async () => {
    const { manager, settled } = setup();
    const novel = manifest(
      [chapter("a1"), chapter("a2"), chapter("b1")],
      [
        { title: { ja: "A" }, first: "a1" },
        { title: { ja: "B" }, first: "b1" },
      ],
    );
    await manager.download(novel, ["a1", "a2"], { part: "a1" });
    await manager.download(novel, ["b1"], { part: "b1" });
    let state = await settled();
    expect(state.wholeParts).toEqual(["a1", "b1"]);
    await manager.remove(novel, ["a2"]);
    state = manager.get("novel");
    expect(state.wholeParts).toEqual(["b1"]);
    expect([...state.stored.keys()].sort()).toEqual(["a1", "b1"]);
  });

  it("deletes everything of a novel and reports usage per novel", async () => {
    const { manager, settled } = setup();
    await manager.download(manifest([chapter("1"), chapter("2")]), ["1", "2"], { novel: true });
    await settled();
    expect(await manager.usage()).toEqual([{ slug: "novel", chapters: 2, size: 400 }]);
    await manager.removeAll("novel");
    expect(manager.get("novel")).toMatchObject({ size: 0, wholeNovel: false });
    expect(manager.get("novel").stored.size).toBe(0);
    expect(await manager.usage()).toEqual([]);
  });

  it("reads what an earlier session stored", async () => {
    const db = new OfflineDb(() => openDatabase(new IDBFactory(), "test"));
    await db.putChapter("novel", "1", [{ lang: "en", data: {}, rev: "x", size: 7 }]);
    await db.putNovel({ slug: "novel", wholeNovel: true, wholeParts: [] });
    const { manager } = setup(undefined, db);
    expect(manager.get("novel").loaded).toBe(false);
    await vi.waitFor(() => {
      expect(manager.get("novel")).toMatchObject({ loaded: true, size: 7, wholeNovel: true });
    });
    expect(manager.get("novel").stored.get("1")).toEqual({ en: "x" });
  });
});
