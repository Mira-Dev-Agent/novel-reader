import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type ChapterEntry, type Lang, type NovelManifest } from "@/shared/schema.ts";
import { ContentError } from "@/src/lib/content.ts";
import { clearDiagnostics, diagnosticLog } from "@/src/lib/diagnostics.ts";
import { EpochChangedError, OfflineDb, StorageUnavailableError, openDatabase } from "@/src/offline/db.ts";
import {
  DownloadManager,
  type DownloadChannel,
  type DownloadMessage,
  type DownloadOptions,
  type NovelDownloads,
} from "@/src/offline/downloads.ts";
import { createCoverStore, type CoverCache } from "@/src/offline/covers.ts";
import { downloadLockName, memoryLocks } from "@/src/offline/locks.ts";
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

type Fetcher = (id: string, lang: Lang, signal: AbortSignal) => Promise<unknown>;

/** A promise to hold something up until `release` is called. */
function gate() {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Waits for `until`, or rejects as fetch does once `signal` is aborted. */
function abortable(until: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      reject(new DOMException("aborted", "AbortError"));
    };
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort);
    void until.then(resolve);
  });
}

/** A stand-in for BroadcastChannel between managers in one test: each one hears the others, never itself. */
function channelBus() {
  const handlers = new Set<{ handler: ((message: DownloadMessage) => void) | null }>();
  return (): DownloadChannel => {
    const own: { handler: ((message: DownloadMessage) => void) | null } = { handler: null };
    handlers.add(own);
    return {
      post: (message) => {
        for (const other of handlers)
          if (other !== own)
            queueMicrotask(() => {
              other.handler?.(message);
            });
      },
      listen: (handler) => {
        own.handler = handler;
      },
    };
  };
}

/** Two connections to one database, like two tabs of the app. */
function sharedDb() {
  const factory = new IDBFactory();
  return () => new OfflineDb(() => openDatabase(factory, "shared"));
}

function setup(
  fetcher: Fetcher = () => Promise.resolve({ ok: true }),
  db?: OfflineDb,
  options: Partial<DownloadOptions> = {},
) {
  const store = db ?? new OfflineDb(() => openDatabase(new IDBFactory(), "test"));
  const fetched: string[] = [];
  const persist = vi.fn(() => Promise.resolve());
  const manager = new DownloadManager({
    db: store,
    fetchChapter: async (_slug, id, lang, signal) => {
      fetched.push(`${id}.${lang}`);
      return { value: await fetcher(id, lang, signal), size: 100 };
    },
    saveNovel: () => Promise.resolve(),
    deleteCovers: () => Promise.resolve(),
    listCoverSlugs: () => Promise.resolve([]),
    locks: memoryLocks(),
    persist,
    concurrency: 2,
    ...options,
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
  clearDiagnostics();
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
    expect(state.notice).toBe(2);
    expect(diagnosticLog()).toContain("putChapter saved");
    expect(diagnosticLog()).toContain("job end slug=novel done=2 failed=0 total=2 updated=0");
    expect(state.stored.get("1")).toEqual({ en: "a", ja: "a" });
    expect(state.stored.get("2")).toEqual({ en: null, ja: null });
    expect(state.size).toBe(400);
    expect((await db.getChapterData("novel", "1", "en"))?.data).toEqual({ ok: true });
    await manager.download(novel, ["1", "2"]);
    expect(diagnosticLog()).toContain("reason=nothing-to-do");
    expect(manager.get("novel").notice).toBe(2);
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

  it("stops at once when the database can't be opened, without fetching", async () => {
    const { manager, fetched, settled } = setup(
      undefined,
      new OfflineDb(() => Promise.reject(new Error("no IndexedDB"))),
    );
    await manager.download(manifest([chapter("1"), chapter("2")]), ["1", "2"]);
    const state = await settled();
    expect(state.job).toMatchObject({ error: "storage", running: false, requested: ["1", "2"] });
    expect(fetched).toEqual([]);
  });

  it("stops when the database becomes unavailable during a download", async () => {
    const { manager, db, settled } = setup();
    vi.spyOn(db, "putChapter").mockRejectedValue(new StorageUnavailableError());
    await manager.download(manifest(["1", "2", "3", "4"].map((id) => chapter(id))), ["1", "2", "3", "4"]);
    const state = await settled();
    expect(state.job?.error).toBe("storage");
    expect(state.job?.failed).toBe(0);
  });

  it("doesn't wait for the persistent-storage answer before downloading", async () => {
    const { manager, settled, persist } = setup();
    persist.mockReturnValue(new Promise<void>(() => undefined));
    await manager.download(manifest([chapter("1")]), ["1"]);
    const state = await settled();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(state.stored.has("1")).toBe(true);
  });

  it("drops a stored chapter's old text from the memory cache", async () => {
    const forget = vi.fn();
    const { manager, settled } = setup(undefined, undefined, { forget });
    await manager.download(manifest([chapter("1", "a")]), ["1"]);
    await settled();
    expect(forget.mock.calls.sort()).toEqual([
      ["novel", "1", "en"],
      ["novel", "1", "ja"],
    ]);
  });

  it("stops when the sign-in expires or the app goes offline", async () => {
    for (const kind of ["session", "denied", "offline"] as const) {
      const { manager, settled } = setup(() => Promise.reject(new ContentError(kind, kind)));
      await manager.download(manifest([chapter("1"), chapter("2"), chapter("3")]), ["1", "2", "3"]);
      expect((await settled()).job?.error).toBe(kind);
    }
  });

  it("starts a job stopped by an expired session again once the session is renewed", async () => {
    const state = { expired: true };
    const { manager, settled, fetched } = setup((id) =>
      state.expired && id !== "1"
        ? Promise.reject(new ContentError("session", "expired"))
        : Promise.resolve({ ok: true }),
    );
    const novel = manifest(["1", "2", "3"].map((id) => chapter(id)));
    await manager.download(novel, ["1", "2", "3"]);
    const stopped = await settled();
    expect(stopped.job?.error).toBe("session");
    expect(stopped.stored.has("1")).toBe(true);
    state.expired = false;
    fetched.length = 0;
    manager.resumeSessionStops();
    expect(manager.get("novel").job).toBeNull();
    await vi.waitFor(() => {
      expect(manager.get("novel").stored.size).toBe(3);
    });
    const done = await settled();
    expect(done.job).toBeNull();
    // Chapter 1 was stored before the expiry, so only the rest are fetched again.
    expect(fetched.some((f) => f.startsWith("1."))).toBe(false);
  });

  it("starts a job again whose expiry stop was still finishing a sibling's write when the session was renewed", async () => {
    const state = { expired: true };
    const { manager, db, settled } = setup((id) =>
      state.expired && id === "2"
        ? Promise.reject(new ContentError("session", "expired"))
        : Promise.resolve({ ok: true }),
    );
    // Chapter 1's database write is held open across the expiry and the renewal.
    let releasePut: () => void = () => undefined;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const put = db.putChapter.bind(db);
    let held = false;
    vi.spyOn(db, "putChapter").mockImplementation(async (...args) => {
      if (!held) {
        held = true;
        await putGate;
      }
      return put(...args);
    });
    const novel = manifest(["1", "2", "3"].map((id) => chapter(id)));
    await manager.download(novel, ["1", "2", "3"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job?.error).toBe("session");
    });
    expect(manager.get("novel").job?.running).toBe(true);
    state.expired = false;
    manager.resumeSessionStops();
    releasePut();
    await vi.waitFor(() => {
      expect(manager.get("novel").stored.size).toBe(3);
    });
    expect((await settled()).job).toBeNull();
  });

  it("doesn't restart a job cancelled while it was finishing an expiry stop, even after a renewal", async () => {
    const { manager, db, settled, fetched } = setup((id) =>
      id === "2" ? Promise.reject(new ContentError("session", "expired")) : Promise.resolve({ ok: true }),
    );
    let releasePut: () => void = () => undefined;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const put = db.putChapter.bind(db);
    vi.spyOn(db, "putChapter").mockImplementation(async (...args) => {
      await putGate;
      return put(...args);
    });
    const novel = manifest(["1", "2", "3"].map((id) => chapter(id)));
    await manager.download(novel, ["1", "2", "3"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job?.error).toBe("session");
    });
    manager.resumeSessionStops();
    manager.cancel("novel");
    fetched.length = 0;
    releasePut();
    await settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetched).toEqual([]);
    expect(manager.get("novel").job).toBeNull();
  });

  it("leaves cancelled and dismissed jobs, and jobs stopped for other reasons, alone after a renewal", async () => {
    const reasons = { now: "session" as "session" | "offline" };
    const { manager, settled, fetched } = setup(() => Promise.reject(new ContentError(reasons.now, "stop")));
    const novel = manifest([chapter("1"), chapter("2")]);

    await manager.download(novel, ["1", "2"]);
    await settled();
    manager.dismiss("novel");
    fetched.length = 0;
    manager.resumeSessionStops();
    await Promise.resolve();
    expect(fetched).toEqual([]);
    expect(manager.get("novel").job).toBeNull();

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated = setup(async () => {
      await held;
      throw new ContentError("session", "expired");
    });
    await gated.manager.download(novel, ["1", "2"]);
    gated.manager.cancel("novel");
    release();
    await gated.settled();
    gated.fetched.length = 0;
    gated.manager.resumeSessionStops();
    await Promise.resolve();
    expect(gated.fetched).toEqual([]);
    expect(gated.manager.get("novel").job).toBeNull();

    reasons.now = "offline";
    await manager.download(novel, ["1", "2"]);
    expect((await settled()).job?.error).toBe("offline");
    fetched.length = 0;
    manager.resumeSessionStops();
    await Promise.resolve();
    expect(fetched).toEqual([]);
    expect(manager.get("novel").job?.error).toBe("offline");
  });

  it("resumes only the chapters a stopped job still asks for", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = { expired: true };
    const { manager, settled, fetched } = setup(async (id) => {
      if (!state.expired) return { ok: true };
      if (id === "1") await held;
      throw new ContentError("session", "expired");
    });
    const novel = manifest(["1", "2", "3", "4"].map((id) => chapter(id)));
    await manager.download(novel, ["1", "2", "3", "4"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job?.active.size).toBeGreaterThan(0);
    });
    // Taken out of the download before it stopped.
    manager.skip("novel", "4");
    release();
    expect((await settled()).job?.requested).toEqual(["1", "2", "3"]);
    state.expired = false;
    fetched.length = 0;
    manager.resumeSessionStops();
    await vi.waitFor(() => {
      expect(manager.get("novel").stored.size).toBe(3);
    });
    await settled();
    expect(fetched.some((f) => f.startsWith("4."))).toBe(false);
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
    expect(manager.get("novel").notice).toBeUndefined();
    expect(diagnosticLog()).toContain("cancel slug=novel source=menu");
    release();
    const state = await settled();
    expect(state.stored.size).toBe(0);
    expect(fetched.some((f) => f.startsWith("4."))).toBe(false);
  });

  it("never counts more done than the total when a chapter is skipped while being stored", async () => {
    const { manager, db, settled } = setup();
    let releasePut: () => void = () => undefined;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const put = db.putChapter.bind(db);
    vi.spyOn(db, "putChapter").mockImplementation(async (slug, id, files) => {
      if (id === "1") await putGate;
      return put(slug, id, files);
    });
    const seen: { done: number; total: number }[] = [];
    manager.subscribe(() => {
      const job = manager.get("novel").job;
      if (job) seen.push({ done: job.done, total: job.total });
    });
    await manager.download(manifest([chapter("1"), chapter("2")]), ["1", "2"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job?.done).toBe(1);
    });
    manager.skip("novel", "1");
    releasePut();
    await settled();
    expect(seen.length).toBeGreaterThan(0);
    for (const view of seen) expect(view.done).toBeLessThanOrEqual(view.total);
  });

  it("deletes chapters that are queued or being stored, and doesn't store them afterwards", async () => {
    const { manager, db, fetched, settled } = setup();
    let releasePut: () => void = () => undefined;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const put = db.putChapter.bind(db);
    vi.spyOn(db, "putChapter").mockImplementation(async (slug, id, files) => {
      await putGate;
      return put(slug, id, files);
    });
    const novel = manifest(["1", "2", "3", "4"].map((id) => chapter(id)));
    await manager.download(novel, ["1", "2", "3", "4"]);
    // Chapters 1 and 2 are being written; 3 and 4 wait their turn.
    await vi.waitFor(() => {
      expect(fetched.length).toBe(4);
    });
    const removing = manager.remove(novel, ["1", "3"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job).toMatchObject({ total: 2 });
    });
    releasePut();
    await removing;
    const state = await settled();
    expect([...state.stored.keys()].sort()).toEqual(["2", "4"]);
    expect(fetched.some((f) => f.startsWith("3."))).toBe(false);
    expect(await db.getChapterData("novel", "1", "en")).toBeUndefined();
    expect(await db.getChapterData("novel", "2", "en")).toBeDefined();
  });

  it("keeps the download record after the last chapter when its lock can't exclude other tabs", async () => {
    const { manager, db, settled } = setup(undefined, undefined, { locks: memoryLocks({ crossTab: false }) });
    const novel = manifest([chapter("1")]);
    await manager.download(novel, ["1"], { novel: true });
    await settled();
    await manager.remove(novel, ["1"]);
    // Another tab may have just written its whole-novel flag here; without a shared lock it is kept.
    expect(await db.getNovel("novel")).toBeDefined();
    expect(manager.get("novel").stored.size).toBe(0);
  });

  it("deletes the cover records and download record along with the last chapter, leaving cached images", async () => {
    const deleteCovers = vi.fn(() => Promise.resolve());
    const { manager, db, settled } = setup(undefined, undefined, {
      deleteCovers,
      saveNovel: () => db.putCover({ slug: "novel", key: "vol1", size: 50 }),
    });
    const novel = manifest([chapter("1"), chapter("2")]);
    await manager.download(novel, ["1", "2"], { novel: true });
    await settled();
    await vi.waitFor(() => {
      expect(manager.get("novel").size).toBe(450);
    });
    await manager.remove(novel, ["1"]);
    expect(deleteCovers).not.toHaveBeenCalled();
    await manager.remove(novel, ["2"]);
    // Cached images are only removed by an explicit delete or "Clear unused covers".
    expect(deleteCovers).not.toHaveBeenCalled();
    expect(await db.getNovel("novel")).toBeUndefined();
    expect(await db.listCovers("novel")).toEqual([]);
    expect(manager.get("novel")).toMatchObject({ size: 0, wholeNovel: false });
  });

  it("waits for covers being saved before deleting everything, and doesn't refresh them after", async () => {
    const events: string[] = [];
    let releaseCovers: () => void = () => undefined;
    const coverGate = new Promise<void>((resolve) => {
      releaseCovers = resolve;
    });
    const { manager, db } = setup(undefined, undefined, {
      saveNovel: async (_novel, signal) => {
        await coverGate;
        events.push(signal.aborted ? "covers skipped" : "covers saved");
      },
      deleteCovers: () => {
        events.push("covers deleted");
        return Promise.resolve();
      },
    });
    await manager.download(manifest([chapter("1")]), ["1"]);
    // The chapter download finishes while the covers are still being saved.
    await vi.waitFor(() => {
      expect(manager.get("novel").job).toBeNull();
    });
    const listCovers = vi.spyOn(db, "listCovers");
    const removing = manager.removeAll("novel");
    releaseCovers();
    await removing;
    expect(events).toEqual(["covers skipped", "covers deleted"]);
    expect(listCovers).not.toHaveBeenCalled();
  });

  it("counts a failed chapter asked for again during the same download only if it fails again", async () => {
    let attempts = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { manager, settled } = setup(async (id) => {
      if (id === "1" && ++attempts <= 2) throw new ContentError("failed", "HTTP 502");
      if (id === "2") await gate;
      return {};
    });
    const novel = manifest([chapter("1"), chapter("2")]);
    await manager.download(novel, ["1", "2"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job?.failed).toBe(1);
    });
    await manager.download(novel, ["1"]);
    expect(manager.get("novel").job?.failed).toBe(0);
    release();
    const state = await settled();
    expect(state.job).toBeNull();
    expect(state.stored.size).toBe(2);
  });

  it("waits for every write of a chapter before deleting it, even one from a cancelled download", async () => {
    const { manager, db, settled } = setup();
    const gates: (() => void)[] = [];
    const put = db.putChapter.bind(db);
    vi.spyOn(db, "putChapter").mockImplementation(async (slug, id, files) => {
      await new Promise<void>((resolve) => gates.push(resolve));
      return put(slug, id, files);
    });
    const novel = manifest([chapter("1")]);
    await manager.download(novel, ["1"]);
    await vi.waitFor(() => {
      expect(gates).toHaveLength(1);
    });
    manager.cancel("novel");
    await manager.download(novel, ["1"]);
    await vi.waitFor(() => {
      expect(gates).toHaveLength(2);
    });
    const removing = manager.remove(novel, ["1"]);
    gates[1]?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    gates[0]?.();
    await removing;
    await settled();
    expect(await db.getChapterData("novel", "1", "en")).toBeUndefined();
    expect(manager.get("novel").stored.has("1")).toBe(false);
  });

  it("deletes the cover records and record when a download ends or is cancelled with nothing stored", async () => {
    for (const ending of ["failed", "cancelled"] as const) {
      const deleteCovers = vi.fn(() => Promise.resolve());
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { manager, db, settled } = setup(
        async () => {
          await gate;
          throw new ContentError("failed", "HTTP 502");
        },
        undefined,
        { deleteCovers, saveNovel: () => db.putCover({ slug: "novel", key: "vol1", size: 50 }) },
      );
      await manager.download(manifest([chapter("1")]), ["1"], { novel: true });
      await vi.waitFor(async () => {
        expect(await db.listCovers("novel")).toHaveLength(1);
      });
      if (ending === "cancelled") manager.cancel("novel");
      release();
      await settled();
      await vi.waitFor(async () => {
        expect(await db.getNovel("novel")).toBeUndefined();
        expect(await db.listCovers("novel")).toEqual([]);
      });
      expect(deleteCovers).not.toHaveBeenCalled();
    }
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

  it("keeps another tab's chapter when deleting what this tab thought was the last one", async () => {
    const connect = sharedDb();
    const a = setup(undefined, connect());
    const b = setup(undefined, connect());
    const novel = manifest([chapter("1"), chapter("2")]);
    await a.manager.download(novel, ["1"], { novel: true });
    await a.settled();
    // Tab B stores chapter 2; tab A, with no channel between them, still believes only chapter 1 is stored.
    await b.manager.download(novel, ["2"]);
    await b.settled();
    expect([...a.manager.get("novel").stored.keys()]).toEqual(["1"]);

    await a.manager.remove(novel, ["1"]);
    expect(await b.db.getChapterData("novel", "2", "en")).toBeDefined();
    // The download record isn't deleted while chapter 2 is stored, and tab A now shows chapter 2.
    expect(await a.db.getNovel("novel")).toBeDefined();
    expect([...a.manager.get("novel").stored.keys()]).toEqual(["2"]);
  });

  it("refreshes other tabs when chapters are stored or deleted, keeping their running jobs", async () => {
    const connect = sharedDb();
    const bus = channelBus();
    const locks = memoryLocks();
    const hold = gate();
    const a = setup(
      async (id) => {
        if (id === "3") await hold.promise;
        return {};
      },
      connect(),
      { channel: bus(), locks },
    );
    const b = setup(undefined, connect(), { channel: bus(), locks });
    const novel = manifest([chapter("1"), chapter("2"), chapter("3")]);
    await a.settled();
    await b.manager.download(novel, ["1", "2"]);
    await b.settled();
    await vi.waitFor(() => {
      expect([...a.manager.get("novel").stored.keys()].sort()).toEqual(["1", "2"]);
    });

    await a.manager.download(novel, ["3"]);
    await vi.waitFor(() => {
      expect(a.manager.get("novel").job?.active.has("3")).toBe(true);
    });
    await b.manager.remove(novel, ["1"]);
    await vi.waitFor(() => {
      expect([...a.manager.get("novel").stored.keys()]).toEqual(["2"]);
    });
    expect(a.manager.get("novel").job?.running).toBe(true);
    hold.release();
    const state = await a.settled();
    expect([...state.stored.keys()].sort()).toEqual(["2", "3"]);
    await vi.waitFor(() => {
      expect([...b.manager.get("novel").stored.keys()].sort()).toEqual(["2", "3"]);
    });
  });
});

describe("explicit deletes and downloads across tabs", () => {
  const COVER = "/api/content/novels/novel/covers/vol1.webp";
  const withCover = (chapters: ChapterEntry[]): NovelManifest => ({
    ...manifest(chapters),
    volumes: [{ key: "vol1", title: { en: "1", ja: "1" }, cover: true }],
  });

  /** Tabs sharing one database, one covers cache, one set of locks and (optionally) one channel. */
  function tabs() {
    const connect = sharedDb();
    const bus = channelBus();
    const locks = memoryLocks();
    const cache = new Map<string, Response>();
    const coverCache: CoverCache = {
      match: (url) => Promise.resolve(cache.get(url)?.clone()),
      put: (url, response) => {
        cache.set(url, response);
        return Promise.resolve();
      },
      delete: (url) => Promise.resolve(cache.delete(new URL(url, "https://x.test").pathname)),
      keys: () => Promise.resolve([...cache.keys()].map((url) => ({ url: `https://x.test${url}` }))),
    };
    const tab = (fetcher?: Fetcher, { channel = true } = {}) => {
      const db = connect();
      const covers = createCoverStore({
        db,
        locks,
        openCache: () => Promise.resolve(coverCache),
        fetch: () => {
          const response = new Response("cover", { status: 200 });
          Object.defineProperty(response, "type", { value: "basic" });
          return Promise.resolve(response);
        },
      });
      return setup(fetcher, db, {
        channel: channel ? bus() : null,
        locks,
        saveNovel: (novel, signal, epoch) => covers.save(novel, signal, epoch),
        deleteCovers: covers.deleteFiles,
        listCoverSlugs: covers.cachedSlugs,
      });
    };
    return { tab, locks, cache };
  }

  it("stops another tab's running job before deleting, leaving no chapter or cover", async () => {
    for (const channel of [true, false]) {
      const { tab, cache } = tabs();
      const hold = gate();
      // Without the stop message the job's fetch isn't aborted, so it is let through once the delete waits.
      const a = tab(
        async (id, _lang, signal) => {
          if (id === "2") await (channel ? abortable(hold.promise, signal) : hold.promise);
          return {};
        },
        { channel },
      );
      const b = tab(undefined, { channel });
      const novel = withCover([chapter("1"), chapter("2")]);
      await a.manager.download(novel, ["1", "2"], { novel: true });
      await vi.waitFor(async () => {
        expect(a.manager.get("novel").stored.has("1")).toBe(true);
        expect(await a.db.listCovers("novel")).toHaveLength(1);
      });
      let jobWhenDeleting: unknown = "not deleted";
      const deleteNovel = b.db.deleteNovel.bind(b.db);
      vi.spyOn(b.db, "deleteNovel").mockImplementation((slug) => {
        jobWhenDeleting = a.manager.get("novel").job?.running ?? null;
        return deleteNovel(slug);
      });
      const removing = b.manager.removeAll("novel");
      if (!channel) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        hold.release();
      }
      await removing;
      hold.release();
      await a.settled();
      expect(jobWhenDeleting).toBeNull();
      expect(await b.db.listChapterMeta("novel")).toEqual([]);
      expect(await b.db.getNovel("novel")).toBeUndefined();
      expect(await b.db.listCovers("novel")).toEqual([]);
      expect(cache.size).toBe(0);
    }
  });

  it("cancels another tab's download in setup, and drops a request that was waiting for the lock", async () => {
    // In setup: tab B holds the lock while it records the whole-novel flag.
    {
      const { tab } = tabs();
      const b = tab();
      const a = tab();
      const hold = gate();
      const setWholeNovel = b.db.setWholeNovel.bind(b.db);
      const spy = vi.spyOn(b.db, "setWholeNovel").mockImplementation(async (slug, epoch) => {
        await hold.promise;
        return setWholeNovel(slug, epoch);
      });
      const novel = withCover([chapter("1")]);
      const downloading = b.manager.download(novel, ["1"], { novel: true });
      await vi.waitFor(() => {
        expect(spy).toHaveBeenCalled();
      });
      const removing = a.manager.removeAll("novel");
      await new Promise((resolve) => setTimeout(resolve, 20));
      hold.release();
      await Promise.all([downloading, removing]);
      await b.settled();
      expect(b.fetched).toEqual([]);
      expect(await a.db.getNovel("novel")).toBeUndefined();
      expect(b.manager.get("novel").job).toBeNull();
    }
    // Waiting: tab B asked before the delete and waits for the lock behind tab C's job. No tab hears the stop
    // message, so only the epoch check can drop B's request.
    {
      const { tab, locks } = tabs();
      const hold = gate();
      const c = tab(
        async () => {
          await hold.promise;
          return {};
        },
        { channel: false },
      );
      const b = tab(undefined, { channel: false });
      const a = tab(undefined, { channel: false });
      const novel = withCover([chapter("1"), chapter("2")]);
      await c.manager.download(novel, ["1"]);
      await vi.waitFor(() => {
        expect(c.manager.get("novel").job?.active.has("1")).toBe(true);
      });
      const queued = b.manager.download(novel, ["2"]);
      await vi.waitFor(() => {
        expect(locks.pending()).toEqual(["novel-reader-download:novel"]);
      });
      const removing = a.manager.removeAll("novel");
      await new Promise((resolve) => setTimeout(resolve, 20));
      hold.release();
      await Promise.all([queued, removing]);
      await c.settled();
      expect(b.fetched).toEqual([]);
      expect(await a.db.listChapterMeta("novel")).toEqual([]);

      // A download asked for after the delete runs normally.
      await b.manager.download(novel, ["2"]);
      expect([...(await b.settled()).stored.keys()]).toEqual(["2"]);
    }
  });

  it("keeps every tab's whole-part and whole-novel flags", async () => {
    const { tab } = tabs();
    const a = tab();
    const b = tab();
    const novel = manifest(
      [chapter("a1"), chapter("b1")],
      [
        { title: { ja: "A" }, first: "a1" },
        { title: { ja: "B" }, first: "b1" },
      ],
    );
    await Promise.all([
      a.manager.download(novel, ["a1"], { part: "a1" }),
      b.manager.download(novel, ["b1"], { part: "b1" }),
      b.manager.download(novel, [], { novel: true }),
    ]);
    await Promise.all([a.settled(), b.settled()]);
    expect(await a.db.getNovel("novel")).toEqual({
      slug: "novel",
      wholeNovel: true,
      wholeParts: ["a1", "b1"],
    });
    await vi.waitFor(() => {
      expect(a.manager.get("novel")).toMatchObject({ wholeNovel: true, wholeParts: ["a1", "b1"] });
    });
  });

  it("keeps the cover of a single-chapter download until Clear unused covers runs after it is deleted", async () => {
    const { tab, cache } = tabs();
    const a = tab();
    const novel = withCover([chapter("1")]);
    await a.manager.download(novel, ["1"]);
    await a.settled();
    await vi.waitFor(() => {
      expect(cache.has(COVER)).toBe(true);
    });
    // In use: the novel has a chapter stored, though no novel record was written.
    expect(await a.db.getNovel("novel")).toBeUndefined();
    await a.manager.clearUnusedCovers();
    expect(cache.has(COVER)).toBe(true);

    // The automatic clean-up after the last chapter leaves the image.
    await a.manager.remove(novel, ["1"]);
    expect(cache.has(COVER)).toBe(true);
    expect(await a.db.listCovers("novel")).toEqual([]);
    await a.manager.clearUnusedCovers();
    expect(cache.has(COVER)).toBe(false);
  });

  it("counts a novel with a download running in another tab as using its covers", async () => {
    const { tab, cache } = tabs();
    const hold = gate();
    const a = tab(async () => {
      await hold.promise;
      return {};
    });
    const b = tab();
    const novel = withCover([chapter("1")]);
    await a.manager.download(novel, ["1"]);
    await vi.waitFor(() => {
      expect(cache.has(COVER)).toBe(true);
    });
    await b.manager.clearUnusedCovers();
    expect(cache.has(COVER)).toBe(true);
    hold.release();
    await a.settled();
  });
});

describe("automatic clean-up and other tabs", () => {
  it("doesn't delete the whole-part flag of a download another tab is setting up", async () => {
    const connect = sharedDb();
    const locks = memoryLocks();
    const hold = gate();
    const a = setup(undefined, connect(), { locks });
    // Tab B stops after writing its flag, before its first chapter is stored.
    const b = setup(
      async () => {
        await hold.promise;
        return {};
      },
      connect(),
      { locks },
    );
    const novel = manifest(
      [chapter("a1"), chapter("b1")],
      [
        { title: { ja: "A" }, first: "a1" },
        { title: { ja: "B" }, first: "b1" },
      ],
    );
    await a.manager.download(novel, ["a1"]);
    await a.settled();
    await b.manager.download(novel, ["b1"], { part: "b1" });
    await vi.waitFor(() => {
      expect(b.fetched.length).toBeGreaterThan(0);
    });
    expect((await b.db.getNovel("novel"))?.wholeParts).toEqual(["b1"]);
    // Tab A deletes its last chapter: the stored count drops to 0 while B's download is under way.
    const removing = a.manager.remove(novel, ["a1"]);
    await vi.waitFor(() => {
      expect(locks.pending()).toContain(downloadLockName("novel"));
    });
    expect((await b.db.getNovel("novel"))?.wholeParts).toEqual(["b1"]);
    hold.release();
    await Promise.all([removing, b.settled()]);
    expect(await b.db.getNovel("novel")).toEqual({ slug: "novel", wholeNovel: false, wholeParts: ["b1"] });
    // Chapter b1 in both languages; a1 is gone.
    expect(await b.db.countChapters("novel")).toBe(2);
    expect(await b.db.getChapterData("novel", "a1", "en")).toBeUndefined();
  });

  it("tells subscribers about another tab's changes to a novel this tab hasn't loaded", async () => {
    const connect = sharedDb();
    const bus = channelBus();
    const a = setup(undefined, connect(), { channel: bus() });
    const b = setup(undefined, connect(), { channel: bus() });
    const listener = vi.fn();
    a.manager.subscribe(listener);
    const before = a.manager.getVersion();
    await b.manager.download(manifest([chapter("1")]), ["1"]);
    await b.settled();
    await vi.waitFor(() => {
      expect(a.manager.getVersion()).toBeGreaterThan(before);
    });
    expect(listener).toHaveBeenCalled();
    expect(await a.manager.usage()).toEqual([{ slug: "novel", chapters: 1, size: 200 }]);
  });

  it("reads a novel again when another tab changes it during the first read", async () => {
    const connect = sharedDb();
    const bus = channelBus();
    const hold = gate();
    const db = connect();
    let first = true;
    // The first read of the chapter list finishes before tab B stores its chapter, but reports after.
    const slowDb = Object.assign(Object.create(db) as OfflineDb, {
      listChapterMeta: async (slug: string) => {
        const meta = await db.listChapterMeta(slug);
        if (first) {
          first = false;
          await hold.promise;
        }
        return meta;
      },
    });
    const a = setup(undefined, slowDb, { channel: bus() });
    const b = setup(undefined, connect(), { channel: bus() });
    expect(a.manager.get("novel").loaded).toBe(false);
    await vi.waitFor(() => {
      expect(first).toBe(false);
    });
    await b.manager.download(manifest([chapter("1")]), ["1"]);
    await b.settled();
    hold.release();
    await vi.waitFor(() => {
      expect([...a.manager.get("novel").stored.keys()]).toEqual(["1"]);
    });
  });
});

describe("automatic saves", () => {
  const files = [
    { lang: "en" as const, data: { text: "en" }, rev: "a", size: 10 },
    { lang: "ja" as const, data: { text: "ja" }, rev: "a", size: 20 },
  ];

  it("stores both languages without a job, and shows them in this tab and others", async () => {
    const connect = sharedDb();
    const bus = channelBus();
    const a = setup(undefined, connect(), { channel: bus() });
    const b = setup(undefined, connect(), { channel: bus() });
    await a.settled();
    await b.settled();
    const captured = await a.manager.captureAutomatic("novel", "1");
    expect(captured).toEqual({ epoch: 0, novelDeletes: 0, chapterEpoch: 0, denialGeneration: 0, writes: 0 });
    if (!captured) return;
    await a.manager.saveAutomatic("novel", "1", files, captured);
    const state = a.manager.get("novel");
    expect(state.job).toBeNull();
    expect(state.stored.get("1")).toEqual({ en: "a", ja: "a" });
    expect(state.size).toBe(30);
    expect(a.persist).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(b.manager.get("novel").stored.get("1")).toEqual({ en: "a", ja: "a" });
    });
  });

  it("stores nothing when the chapter was deleted in another tab after the save was scheduled", async () => {
    const connect = sharedDb();
    const a = setup(undefined, connect());
    const b = setup(undefined, connect());
    const novel = manifest([chapter("1", "a"), chapter("2", "a")]);
    await b.manager.download(novel, ["1"]);
    await b.settled();
    const captured = await a.manager.captureAutomatic("novel", "1");
    if (!captured) throw new Error("no capture");
    await b.manager.remove(novel, ["1"]);
    await expect(a.manager.saveAutomatic("novel", "1", files, captured)).rejects.toThrow();
    expect(await a.db.getStoredChapterFile("novel", "1", "en")).toBeUndefined();
    // A save scheduled after the delete goes through.
    const again = await a.manager.captureAutomatic("novel", "1");
    if (!again) throw new Error("no capture");
    await a.manager.saveAutomatic("novel", "1", files, again);
    expect(await a.db.getStoredChapterFile("novel", "1", "en")).toBeDefined();
  });

  it("stores nothing when the save commits after a delete in this tab began", async () => {
    const { manager, db, settled } = setup();
    await settled();
    const novel = manifest([chapter("1", "a")]);
    const captured = await manager.captureAutomatic("novel", "1");
    if (!captured) throw new Error("no capture");
    const deleting = manager.remove(novel, ["1"]);
    await expect(manager.saveAutomatic("novel", "1", files, captured)).rejects.toThrow();
    await deleting;
    expect(await db.getStoredChapterFile("novel", "1", "ja")).toBeUndefined();
    expect(manager.get("novel").stored.has("1")).toBe(false);
  });

  it("deletes what a save in progress wrote when the delete starts after it", async () => {
    const { manager, db, settled } = setup();
    await settled();
    const novel = manifest([chapter("1", "a")]);
    const captured = await manager.captureAutomatic("novel", "1");
    if (!captured) throw new Error("no capture");
    const saving = manager.saveAutomatic("novel", "1", files, captured);
    await manager.remove(novel, ["1"]);
    await saving.catch(() => undefined);
    expect(await db.getStoredChapterFile("novel", "1", "en")).toBeUndefined();
    expect(manager.get("novel").stored.has("1")).toBe(false);
  });

  it("a delete in another tab after a save removes what the save stored", async () => {
    const connect = sharedDb();
    const bus = channelBus();
    const a = setup(undefined, connect(), { channel: bus() });
    const b = setup(undefined, connect(), { channel: bus() });
    await a.settled();
    await b.settled();
    const novel = manifest([chapter("1", "a")]);
    const captured = await a.manager.captureAutomatic("novel", "1");
    if (!captured) throw new Error("no capture");
    await a.manager.saveAutomatic("novel", "1", files, captured);
    await b.manager.remove(novel, ["1"]);
    expect(await a.db.getStoredChapterFile("novel", "1", "en")).toBeUndefined();
    expect(await a.db.getStoredChapterFile("novel", "1", "ja")).toBeUndefined();
    await vi.waitFor(() => {
      expect(a.manager.get("novel").stored.has("1")).toBe(false);
    });
  });

  it("gives a manual download each file's version tag, so it can share a request already made for it", async () => {
    const tags: (string | undefined)[] = [];
    const { manager, settled } = setup(undefined, undefined, {
      fetchChapter: (_slug, _id, _lang, _signal, rev) => {
        tags.push(rev);
        return Promise.resolve({ value: {}, size: 1 });
      },
    });
    await manager.download(manifest([chapter("1", "a"), chapter("2")]), ["1", "2"]);
    await settled();
    expect(tags.sort()).toEqual(["a", "a", undefined, undefined]);
  });

  it("deleting one chapter leaves an unrelated download of the novel running to the end", async () => {
    const hold = gate();
    const { manager, settled } = setup(async (id) => {
      if (id === "2") await hold.promise;
      return {};
    });
    const novel = manifest([chapter("1", "a"), chapter("2", "a")]);
    await manager.download(novel, ["1"]);
    await settled();
    await manager.download(novel, ["2"]);
    await vi.waitFor(() => {
      expect(manager.get("novel").job?.active.has("2")).toBe(true);
    });
    await manager.remove(novel, ["1"]);
    hold.release();
    const state = await settled();
    expect([...state.stored.keys()]).toEqual(["2"]);
    expect(state.job).toBeNull();
  });
});

describe("download diagnostics", () => {
  const novel = manifest([chapter("1")]);
  it.each([
    "epoch-null",
    "epoch-read",
    "epoch-mismatch",
    "record-epoch",
    "unavailable",
    "setup-exception",
  ] as const)("explains %s before fetching", async (reason) => {
    const { manager, db, fetched } = setup();
    const fail = new Error("private");
    if (reason === "unavailable") vi.spyOn(db, "listChapterMeta").mockRejectedValue(fail);
    if (reason === "epoch-null") vi.spyOn(db, "getEpoch").mockRejectedValueOnce(fail);
    if (reason === "epoch-read")
      vi.spyOn(db, "getEpoch").mockResolvedValueOnce(0).mockRejectedValueOnce(fail);
    if (reason === "epoch-mismatch")
      vi.spyOn(db, "getEpoch").mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    if (reason === "record-epoch")
      vi.spyOn(db, "setWholeNovel").mockRejectedValueOnce(new EpochChangedError());
    if (reason === "setup-exception") vi.spyOn(db, "getEpoch").mockResolvedValueOnce(0);
    const instance =
      reason === "setup-exception"
        ? setup(undefined, db, { locks: { ...memoryLocks(), request: () => Promise.reject(fail) } }).manager
        : manager;
    await instance.download(novel, ["1"], { novel: true });
    expect(diagnosticLog()).toContain("reason=" + reason);
    expect(diagnosticLog()).not.toContain("private");
    expect(fetched).toEqual([]);
    expect(instance.get("novel").job?.error ?? instance.get("novel").notice).toBe(
      ["epoch-null", "epoch-read", "unavailable"].includes(reason) ? "storage" : 0,
    );
  });
  it("keeps the epoch exception and zero-store notice when a write loses a race", async () => {
    const { manager, db, settled } = setup();
    vi.spyOn(db, "putChapter").mockRejectedValueOnce(new EpochChangedError());
    await manager.download(novel, ["1"]);
    expect((await settled()).notice).toBe(0);
    expect(diagnosticLog()).toContain("putChapter failed slug=novel id=1 epoch=0 error=EpochChangedError");
    expect(diagnosticLog()).toContain("reason=epoch");
    manager.dismiss("novel");
    expect(manager.get("novel").notice).toBeUndefined();
  });
  it("distinguishes busy chapters from a running job at another epoch", async () => {
    const hold = gate();
    const { manager, db, settled } = setup(() => hold.promise);
    await manager.download(novel, ["1"]);
    await manager.download(novel, ["1"]);
    expect(diagnosticLog()).toContain("reason=already-running");
    await db.bumpEpoch("novel");
    await manager.download(novel, ["1"]);
    expect(diagnosticLog()).toContain("reason=running-epoch");
    hold.release();
    await settled();
  });
  it.each(["storage", "lock", "reload", "record", "epoch"])(
    "identifies cross-tab cancellation during %s",
    async (stage) => {
      let stop: () => void = () => undefined;
      const { manager, db, fetched } = setup(undefined, undefined, {
        channel: {
          post: () => undefined,
          listen(handler) {
            stop = () => {
              handler({ type: "stop", slug: "novel" });
            };
          },
        },
      });
      const epoch = db.getEpoch.bind(db);
      const meta = db.listChapterMeta.bind(db);
      const whole = db.setWholeNovel.bind(db);
      let reads = 0;
      vi.spyOn(db, "getEpoch").mockImplementation(async (slug) => {
        if (stage === "storage") {
          stop();
          throw new Error();
        }
        if (stage === "lock" || (stage === "epoch" && reads === 1)) stop();
        reads++;
        return epoch(slug);
      });
      let loads = 0;
      vi.spyOn(db, "listChapterMeta").mockImplementation((slug) => {
        if (stage === "reload" && ++loads === 2) stop();
        return meta(slug);
      });
      vi.spyOn(db, "setWholeNovel").mockImplementation((slug, value) => {
        if (stage === "record") stop();
        return whole(slug, value);
      });
      await manager.download(novel, ["1"], { novel: true });
      expect(fetched).toEqual([]);
      expect(diagnosticLog()).toContain("reason=cancel-" + stage);
      expect(manager.get("novel").notice).toBeUndefined();
    },
  );
});
