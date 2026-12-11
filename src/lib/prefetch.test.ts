import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { SCHEMA_VERSION, type ChapterEntry, type ChapterFile, type NovelManifest } from "@/shared/schema.ts";
import { setAppHint } from "@/src/appUpdate/hint.ts";
import { chapterRev, clearContentCache, loadChapter } from "@/src/lib/content.ts";
import { BACKGROUND_REQUESTS, prefetchChapters, resetPrefetch, setPrefetchDeps } from "@/src/lib/prefetch.ts";
import type { ChapterFileToStore, OfflineDb } from "@/src/offline/db.ts";
import type { AutomaticCapture } from "@/src/offline/downloads.ts";
import { reportConnection } from "@/src/state/connection.ts";
import { Denial, getDenial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";

const file = (text: string): ChapterFile => ({
  schemaVersion: SCHEMA_VERSION,
  body: [{ t: "p", c: [{ k: "t", text }] }],
  tlNotes: [],
});
const TEXT = {
  "001.en": file("one en"),
  "001.ja": file("one ja"),
  "002.en": file("two en"),
  "002.ja": file("two ja"),
};
type FileId = keyof typeof TEXT;
const TAGS = Object.fromEntries(
  await Promise.all(Object.entries(TEXT).map(async ([id, data]) => [id, await chapterRev(data)])),
) as Record<FileId, string>;

const entry = (id: "001" | "002", langs: ("en" | "ja")[] = ["en", "ja"]): ChapterEntry => ({
  id,
  no: id,
  title: { ja: id },
  langs,
  rev: { en: TAGS[`${id}.en`], ja: TAGS[`${id}.ja`] },
});
const novel: NovelManifest = {
  schemaVersion: SCHEMA_VERSION,
  slug: "novel",
  aliases: [],
  title: { en: "Novel", ja: "小説" },
  volumes: [],
  chapters: [entry("001"), entry("002")],
};

const IN_APP = { version: "1.1.0", code: 10100 };

let fetchMock: Mock<(url: string) => Promise<Response>>;
/** Chapter files requested, as "<id>.<lang>", in order. */
let asked: string[];
/** Requests in flight at once, at most. */
let peak: number;

/** A stand-in downloads database holding `stored` files under the given tags. */
function storedDb(stored: Partial<Record<FileId, { data: unknown; rev: string | null }>> = {}) {
  const db = {
    getStoredChapterFile: (_slug: string, id: string, lang: string) => {
      const one = stored[`${id}.${lang}` as FileId];
      return Promise.resolve(one ? { meta: { rev: one.rev, size: 7 }, data: one.data } : undefined);
    },
  } as unknown as OfflineDb;
  return db;
}

function saverFake(
  capture: AutomaticCapture | null = {
    epoch: 0,
    novelDeletes: 0,
    chapterEpoch: 0,
    denialGeneration: 0,
    writes: 0,
  },
) {
  const saves: { id: string; files: readonly ChapterFileToStore[] }[] = [];
  const saver = {
    captureAutomatic: vi.fn(() => Promise.resolve(capture)),
    saveAutomatic: vi.fn((_slug: string, id: string, files: readonly ChapterFileToStore[]) => {
      saves.push({ id, files });
      return Promise.resolve();
    }),
  };
  return { saver, saves };
}

/** Lets queued promise callbacks and timers run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  clearContentCache();
  resetPrefetch();
  reportConnection("online");
  setDenial(new Denial(memoryDenialBackend()));
  asked = [];
  peak = 0;
  let inFlight = 0;
  fetchMock = vi.fn(async (url: string) => {
    const id = /chapters\/(.+)\.json/.exec(url)?.[1] ?? url;
    asked.push(id);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    // Each answer waits a moment, so requests started together overlap.
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight -= 1;
    const data = (TEXT as Partial<Record<string, ChapterFile>>)[id];
    return data ? Response.json(data) : Response.json({ error: "not_found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  setAppHint(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("outside the app", () => {
  it("loads the current chapter's other language and the next chapter, reading language first, storing nothing", async () => {
    const { saver } = saverFake();
    setPrefetchDeps({ saver, db: storedDb() });
    prefetchChapters(novel, entry("001"), entry("002"), "ja");
    await vi.waitFor(() => {
      expect(asked).toHaveLength(4);
    });
    expect(asked).toEqual(["001.ja", "002.ja", "001.en", "002.en"]);
    expect(peak).toBeLessThanOrEqual(BACKGROUND_REQUESTS);
    await flush();
    expect(saver.captureAutomatic).not.toHaveBeenCalled();
    expect(saver.saveAutomatic).not.toHaveBeenCalled();
  });

  it("makes no request for the file the page already loaded, nor for a language a chapter doesn't have", async () => {
    setPrefetchDeps({ saver: saverFake().saver, db: storedDb() });
    await loadChapter("novel", "001", "en", TAGS["001.en"]);
    asked.length = 0;
    prefetchChapters(novel, entry("001"), entry("002", ["ja"]), "en");
    await flush();
    expect(asked).toEqual(["001.ja", "002.ja"]);
  });

  it("lets the next page use what it loaded, without another request", async () => {
    setPrefetchDeps({ saver: saverFake().saver, db: storedDb() });
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await flush();
    asked.length = 0;
    await expect(loadChapter("novel", "002", "en", TAGS["002.en"])).resolves.toEqual(TEXT["002.en"]);
    await expect(loadChapter("novel", "002", "ja", TAGS["002.ja"])).resolves.toEqual(TEXT["002.ja"]);
    expect(asked).toEqual([]);
  });

  it("stays quiet on failure, and tries again only when asked again", async () => {
    setPrefetchDeps({ saver: saverFake().saver, db: storedDb() });
    fetchMock.mockRejectedValue(new TypeError("offline"));
    // An unhandled rejection would fail the run.
    prefetchChapters(novel, entry("001"), null, "en");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    prefetchChapters(novel, entry("001"), null, "en");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("doesn't queue a file twice while it is still queued or loading", async () => {
    setPrefetchDeps({ saver: saverFake().saver, db: storedDb() });
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await flush();
    expect([...asked].sort()).toEqual(["001.en", "001.ja", "002.en", "002.ja"]);
  });
});

describe("inside the app", () => {
  beforeEach(() => {
    setAppHint(IN_APP);
  });

  it("saves both chapters with every language they have", async () => {
    const { saver, saves } = saverFake();
    setPrefetchDeps({ saver, db: storedDb() });
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await vi.waitFor(() => {
      expect(saves).toHaveLength(2);
    });
    const one = saves.find((save) => save.id === "001");
    expect(one?.files.map((f) => [f.lang, f.rev, f.data])).toEqual([
      ["en", TAGS["001.en"], TEXT["001.en"]],
      ["ja", TAGS["001.ja"], TEXT["001.ja"]],
    ]);
    expect(one?.files.every((f) => f.size > 0)).toBe(true);
  });

  it("makes no request and saves nothing when every file is stored at its current version", async () => {
    const { saver } = saverFake();
    const stored = Object.fromEntries(
      Object.entries(TEXT).map(([id, data]) => [id, { data, rev: TAGS[id as FileId] }]),
    );
    setPrefetchDeps({ saver, db: storedDb(stored) });
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await flush();
    expect(asked).toEqual([]);
    expect(saver.saveAutomatic).not.toHaveBeenCalled();
  });

  it("fetches only a missing, untagged, outdated or mismatched language, and saves the chapter whole", async () => {
    const { saver, saves } = saverFake();
    setPrefetchDeps({
      saver,
      db: storedDb({
        "001.en": { data: TEXT["001.en"], rev: TAGS["001.en"] },
        // 001.ja missing.
        "002.en": { data: TEXT["002.en"], rev: null },
        "002.ja": { data: TEXT["001.ja"], rev: TAGS["002.ja"] },
      }),
    });
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await vi.waitFor(() => {
      expect(saves).toHaveLength(2);
    });
    expect([...asked].sort()).toEqual(["001.ja", "002.en", "002.ja"]);
    const one = saves.find((save) => save.id === "001");
    // The kept language is saved again with the fetched one, with its stored size.
    expect(one?.files.map((f) => [f.lang, f.size === 7])).toEqual([
      ["en", true],
      ["ja", false],
    ]);
  });

  it("saves nothing for a chapter when any of its files fails, or the save couldn't be scheduled", async () => {
    const failing = saverFake();
    setPrefetchDeps({ saver: failing.saver, db: storedDb() });
    fetchMock.mockImplementation((url: string) =>
      url.includes("001.ja")
        ? Promise.reject(new TypeError("offline"))
        : Promise.resolve(Response.json(TEXT[/chapters\/(.+)\.json/.exec(url)?.[1] as FileId])),
    );
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await vi.waitFor(() => {
      expect(failing.saves.map((save) => save.id)).toEqual(["002"]);
    });
    await flush();
    expect(failing.saves).toHaveLength(1);

    resetPrefetch();
    clearContentCache();
    const unscheduled = saverFake(null);
    setPrefetchDeps({ saver: unscheduled.saver, db: storedDb() });
    prefetchChapters(novel, entry("002"), null, "en");
    await flush();
    expect(unscheduled.saver.saveAutomatic).not.toHaveBeenCalled();
  });

  it("captures what a save must still find before any file is requested", async () => {
    const order: string[] = [];
    const { saver } = saverFake();
    saver.captureAutomatic.mockImplementation(() => {
      order.push("capture");
      return Promise.resolve({ epoch: 0, novelDeletes: 0, chapterEpoch: 0, denialGeneration: 0, writes: 0 });
    });
    fetchMock.mockImplementation((url: string) => {
      order.push("fetch");
      return Promise.resolve(Response.json(TEXT[/chapters\/(.+)\.json/.exec(url)?.[1] as FileId]));
    });
    setPrefetchDeps({ saver, db: storedDb() });
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await flush();
    expect(order.slice(0, 2)).toEqual(["capture", "capture"]);
  });

  it("doesn't save a fetched file whose text isn't the version its tag names", async () => {
    const { saver, saves } = saverFake();
    setPrefetchDeps({ saver, db: storedDb() });
    fetchMock.mockImplementation((url: string) => {
      const id = /chapters\/(.+)\.json/.exec(url)?.[1] as FileId;
      // The address of 001.ja still serves other text than the manifest's tag names.
      return Promise.resolve(Response.json(id === "001.ja" ? TEXT["002.ja"] : TEXT[id]));
    });
    prefetchChapters(novel, entry("001"), entry("002"), "en");
    await vi.waitFor(() => {
      expect(saves.map((save) => save.id)).toEqual(["002"]);
    });
    await flush();
    expect(saves).toHaveLength(1);
  });

  it("asks the server again after a mismatched answer, and saves the corrected one", async () => {
    const { saver, saves } = saverFake();
    setPrefetchDeps({ saver, db: storedDb() });
    let wrong = true;
    fetchMock.mockImplementation((url: string) => {
      const id = /chapters\/(.+)\.json/.exec(url)?.[1] as FileId;
      return Promise.resolve(Response.json(id === "001.en" && wrong ? TEXT["002.en"] : TEXT[id]));
    });
    prefetchChapters(novel, entry("001"), null, "en");
    await flush();
    expect(saves).toEqual([]);
    // The upload finishes; the next visit in this tab gets the right text and saves it.
    wrong = false;
    prefetchChapters(novel, entry("001"), null, "en");
    await vi.waitFor(() => {
      expect(saves.map((save) => save.id)).toEqual(["001"]);
    });
  });

  it("saves nothing once the account is denied", async () => {
    const { saver } = saverFake();
    setPrefetchDeps({ saver, db: storedDb() });
    fetchMock.mockImplementation(async (url: string) => {
      // Another request (or tab) finds the account refused while these are in flight.
      await getDenial().reportDenied();
      return Response.json(TEXT[/chapters\/(.+)\.json/.exec(url)?.[1] as FileId]);
    });
    prefetchChapters(novel, entry("001"), null, "en");
    await flush();
    expect(getDenial().isDenied()).toBe(true);
    expect(saver.saveAutomatic).not.toHaveBeenCalled();
  });
});
