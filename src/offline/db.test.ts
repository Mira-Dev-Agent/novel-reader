import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
  EpochChangedError,
  MIGRATIONS,
  OfflineDb,
  StorageUnavailableError,
  beginCoverIn,
  coverGateBlocks,
  coverGateOf,
  denialOf,
  isQuotaError,
  observationSource,
  openDatabase,
  request,
  settleCoverIn,
  type Migration,
} from "@/src/offline/db.ts";

const fresh = () => {
  const factory = new IDBFactory();
  return { factory, db: new OfflineDb(() => openDatabase(factory, "test")) };
};

describe("OfflineDb", () => {
  it("stores a chapter's languages together and lists only its meta", async () => {
    const { db } = fresh();
    await db.putChapter("novel", "001", [
      { lang: "en", data: { text: "en" }, rev: "r1", size: 10 },
      { lang: "ja", data: { text: "ja" }, rev: null, size: 20 },
    ]);
    await db.putChapter("other", "001", [{ lang: "en", data: {}, rev: null, size: 5 }]);
    const meta = await db.listChapterMeta("novel");
    expect(meta.map((m) => [m.id, m.lang, m.rev, m.size])).toEqual([
      ["001", "en", "r1", 10],
      ["001", "ja", null, 20],
    ]);
    expect(meta[0]).not.toHaveProperty("data");
    expect((await db.getChapterData("novel", "001", "ja"))?.data).toEqual({ text: "ja" });
    expect(await db.listAllChapterMeta()).toHaveLength(3);
  });

  it("deletes single files, a novel's chapters, or everything of a novel without touching others", async () => {
    const { db } = fresh();
    for (const slug of ["novel", "novel-2"])
      await db.putChapter(slug, "001", [
        { lang: "en", data: {}, rev: null, size: 1 },
        { lang: "ja", data: {}, rev: null, size: 1 },
      ]);
    await db.putCover({ slug: "novel", key: "vol1", size: 100 });
    await db.putNovel({ slug: "novel", wholeNovel: true, wholeParts: [] });

    await db.deleteChapters("novel", [{ id: "001", lang: "en" }]);
    expect((await db.listChapterMeta("novel")).map((m) => m.lang)).toEqual(["ja"]);
    expect(await db.getChapterData("novel", "001", "en")).toBeUndefined();

    await db.deleteNovel("novel");
    expect(await db.listChapterMeta("novel")).toEqual([]);
    expect(await db.listCovers("novel")).toEqual([]);
    expect(await db.getNovel("novel")).toBeUndefined();
    // "novel-2" shares the prefix but is another novel.
    expect(await db.listChapterMeta("novel-2")).toHaveLength(2);
  });

  it("deletes a novel's records only while it has no chapter stored, and never its chapters", async () => {
    const { db } = fresh();
    await db.putChapter("novel", "001", [{ lang: "en", data: {}, rev: null, size: 1 }]);
    await db.putCover({ slug: "novel", key: "vol1", size: 100 });
    await db.putNovel({ slug: "novel", wholeNovel: true, wholeParts: [] });

    expect(await db.deleteNovelIfEmpty("novel")).toBe(false);
    expect(await db.listChapterMeta("novel")).toHaveLength(1);
    expect(await db.listCovers("novel")).toHaveLength(1);
    expect(await db.getNovel("novel")).toBeDefined();

    await db.deleteChapters("novel");
    expect(await db.deleteNovelIfEmpty("novel")).toBe(true);
    expect(await db.listCovers("novel")).toEqual([]);
    expect(await db.getNovel("novel")).toBeUndefined();
  });

  it("keeps whole-download flags that two connections change at the same time", async () => {
    const factory = new IDBFactory();
    const tab = () => new OfflineDb(() => openDatabase(factory, "flags"));
    const [a, b, c] = [tab(), tab(), tab()];
    await Promise.all([
      a.addWholePart("novel", "p1", 0),
      b.addWholePart("novel", "p2", 0),
      c.setWholeNovel("novel", 0),
    ]);
    expect(await a.getNovel("novel")).toEqual({ slug: "novel", wholeNovel: true, wholeParts: ["p1", "p2"] });
    await Promise.all([a.clearWhole("novel", ["p1"]), b.addWholePart("novel", "p3", 0)]);
    expect(await a.getNovel("novel")).toEqual({ slug: "novel", wholeNovel: false, wholeParts: ["p2", "p3"] });
  });

  it("drops a flag, chapter or cover write whose epoch is out of date", async () => {
    const { db } = fresh();
    expect(await db.getEpoch("novel")).toBe(0);
    expect(await db.bumpEpoch("novel")).toBe(1);
    await expect(db.setWholeNovel("novel", 0)).rejects.toBeInstanceOf(EpochChangedError);
    await expect(db.addWholePart("novel", "p1", 0)).rejects.toBeInstanceOf(EpochChangedError);
    await expect(
      db.putChapter("novel", "001", [{ lang: "en", data: {}, rev: null, size: 1 }], 0),
    ).rejects.toBeInstanceOf(EpochChangedError);
    await expect(db.putCover({ slug: "novel", key: "vol1", size: 1 }, 0)).rejects.toBeInstanceOf(
      EpochChangedError,
    );
    expect(await db.getNovel("novel")).toBeUndefined();
    expect(await db.listChapterMeta("novel")).toEqual([]);
    expect(await db.listCovers("novel")).toEqual([]);
    // With the current epoch the writes go through, and deleting the novel keeps the epoch.
    await db.putChapter("novel", "001", [{ lang: "en", data: {}, rev: null, size: 1 }], 1);
    await db.deleteNovel("novel");
    expect(await db.getEpoch("novel")).toBe(1);
  });

  it("keeps snapshots", async () => {
    const { db } = fresh();
    await db.putSnapshot("library.json", { novels: [] }, 12);
    expect(await db.getSnapshot("library.json")).toMatchObject({ data: { novels: [] }, size: 12 });
  });

  it("returns a chapter file only when it was saved with the asked tag and both records are there", async () => {
    const { factory, db } = fresh();
    await db.putChapter("novel", "001", [
      { lang: "en", data: { text: "en" }, rev: "r1", size: 10 },
      { lang: "ja", data: { text: "ja" }, rev: null, size: 20 },
    ]);
    await db.putChapter("novel", "002", [{ lang: "en", data: { text: "two" }, rev: "r1", size: 5 }]);
    await db.putChapter("novel", "003", [{ lang: "en", data: { text: "three" }, rev: "r1", size: 5 }]);
    expect((await db.getCurrentChapter("novel", "001", "en", "r1"))?.data).toEqual({ text: "en" });
    expect(await db.getCurrentChapter("novel", "001", "en", "r2")).toBeUndefined();
    expect(await db.getCurrentChapter("novel", "001", "en", "")).toBeUndefined();
    // A copy saved without a tag never counts as current.
    expect(await db.getCurrentChapter("novel", "001", "ja", "r1")).toBeUndefined();
    expect(await db.getCurrentChapter("novel", "009", "en", "r1")).toBeUndefined();
    // One of the two records missing: no copy.
    const raw = await openDatabase(factory, "test");
    const tx = raw.transaction(["chapterMeta", "chapterData"], "readwrite");
    tx.objectStore("chapterMeta").delete(["novel", "002", "en"]);
    tx.objectStore("chapterData").delete(["novel", "003", "en"]);
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
    });
    raw.close();
    expect(await db.getCurrentChapter("novel", "002", "en", "r1")).toBeUndefined();
    expect(await db.getCurrentChapter("novel", "003", "en", "r1")).toBeUndefined();
  });

  it("keeps a deletion counter per chapter, starting at 0", async () => {
    const { db } = fresh();
    expect(await db.getChapterEpoch("novel", "001")).toBe(0);
    await db.bumpChapterEpochs("novel", ["001", "002"]);
    await db.bumpChapterEpochs("novel", ["001"]);
    expect(await db.getChapterEpoch("novel", "001")).toBe(2);
    expect(await db.getChapterEpoch("novel", "002")).toBe(1);
    expect(await db.getChapterEpoch("other", "001")).toBe(0);
    // A chapter's counter leaves the novel's epoch alone.
    expect(await db.getEpoch("novel")).toBe(0);
  });

  describe("automatic saves", () => {
    const files = [
      { lang: "en" as const, data: { text: "en" }, rev: "r1", size: 10 },
      { lang: "ja" as const, data: { text: "ja" }, rev: "j1", size: 20 },
    ];
    const refused = (promise: Promise<void>) => expect(promise).rejects.toBeInstanceOf(EpochChangedError);

    it("stores a chapter when nothing changed since the capture", async () => {
      const { db } = fresh();
      const guard = await db.captureChapterWrite("novel", "001");
      expect(guard).toEqual({ epoch: 0, novelDeletes: 0, chapterEpoch: 0, denialGeneration: 0, writes: 0 });
      await db.putChapterIfCurrent("novel", "001", files, guard);
      expect(await db.getStoredChapterFile("novel", "001", "ja")).toMatchObject({
        meta: { rev: "j1", size: 20 },
        data: { text: "ja" },
      });
    });

    it("refuses after a chapter delete, a novel delete or a recorded refusal, writing nothing", async () => {
      const { db } = fresh();
      const deleted = await db.captureChapterWrite("novel", "001");
      await db.deleteChapters("novel", [{ id: "001", lang: "en" }], ["001"]);
      await refused(db.putChapterIfCurrent("novel", "001", files, deleted));

      const novelDeleted = await db.captureChapterWrite("novel", "002");
      await db.bumpEpoch("novel");
      await refused(db.putChapterIfCurrent("novel", "002", files, novelDeleted));

      const denied = await db.captureChapterWrite("novel", "003");
      await db.recordDenial("page:1");
      await refused(db.putChapterIfCurrent("novel", "003", files, denied));
      // Captured after the refusal: still refused while the record says denied.
      await refused(
        db.putChapterIfCurrent("novel", "003", files, await db.captureChapterWrite("novel", "003")),
      );

      expect(await db.listChapterMeta("novel")).toEqual([]);
    });

    it("refuses to overwrite a chapter another writer stored or changed since the capture", async () => {
      const { db } = fresh();
      const before = await db.captureChapterWrite("novel", "001");
      await db.putChapter("novel", "001", [{ lang: "en", data: { text: "newer" }, rev: "r2", size: 5 }]);
      await refused(db.putChapterIfCurrent("novel", "001", files, before));
      expect((await db.getStoredChapterFile("novel", "001", "en"))?.data).toEqual({ text: "newer" });
      // Captured after that write, the save goes through.
      await db.putChapterIfCurrent("novel", "001", files, await db.captureChapterWrite("novel", "001"));
      expect((await db.getStoredChapterFile("novel", "001", "en"))?.meta.rev).toBe("r1");
    });

    it("refuses the overwrite even when both writes happen within the same millisecond", async () => {
      const { db } = fresh();
      vi.spyOn(Date, "now").mockReturnValue(1_000);
      try {
        const before = await db.captureChapterWrite("novel", "001");
        await db.putChapterIfCurrent("novel", "001", files, before);
        const stale = await db.captureChapterWrite("novel", "001");
        await db.putChapter("novel", "001", [{ lang: "en", data: { text: "newer" }, rev: "r2", size: 5 }]);
        await refused(db.putChapterIfCurrent("novel", "001", files, stale));
        expect((await db.getStoredChapterFile("novel", "001", "en"))?.meta.rev).toBe("r2");
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("refuses a save captured after a novel delete moved the epoch on but before it deleted the files", async () => {
      const { db } = fresh();
      await db.putChapter("novel", "001", [{ lang: "en", data: { text: "old" }, rev: "r0", size: 1 }]);
      // The delete moves the epoch on first, then waits for its locks; a save is scheduled meanwhile.
      await db.bumpEpoch("novel");
      const during = await db.captureChapterWrite("novel", "001");
      await db.deleteNovel("novel");
      await refused(db.putChapterIfCurrent("novel", "001", files, during));
      expect(await db.listChapterMeta("novel")).toEqual([]);
      // The epoch is unchanged by the delete itself, and a save scheduled afterwards goes through.
      expect(await db.getEpoch("novel")).toBe(1);
      await db.putChapterIfCurrent("novel", "001", files, await db.captureChapterWrite("novel", "001"));
      expect(await db.getStoredChapterFile("novel", "001", "en")).toBeDefined();
    });

    it("moves the counters on in the delete's own transaction", async () => {
      const { db } = fresh();
      await db.deleteChapters("novel", [{ id: "001", lang: "en" }], ["001", "002"]);
      expect(await db.getChapterEpoch("novel", "001")).toBe(1);
      expect(await db.getChapterEpoch("novel", "002")).toBe(1);
      await db.deleteChapters("novel", [{ id: "001", lang: "en" }]);
      expect(await db.getChapterEpoch("novel", "001")).toBe(1);
    });
  });

  it("reads a stored chapter file whatever its tag, and nothing when a record is missing", async () => {
    const { db } = fresh();
    await db.putChapter("novel", "001", [{ lang: "en", data: { text: "en" }, rev: null, size: 3 }]);
    expect(await db.getStoredChapterFile("novel", "001", "en")).toMatchObject({ meta: { rev: null } });
    expect(await db.getStoredChapterFile("novel", "001", "ja")).toBeUndefined();
  });
});

describe("migrations", () => {
  it("runs only the steps a stored database is missing, keeping its data", async () => {
    const factory = new IDBFactory();
    const ran: number[] = [];
    const v1: Migration = (db, tx) => {
      ran.push(1);
      MIGRATIONS[0]?.(db, tx);
    };
    const first = await openDatabase(factory, "migrate", [v1]);
    const tx = first.transaction("snapshots", "readwrite");
    await request(tx.objectStore("snapshots").put({ key: "library.json", data: 1, size: 1, savedAt: 0 }));
    first.close();

    // A later release adds a store and rewrites existing records in its upgrade step.
    const v2: Migration = (db, upgrade) => {
      ran.push(2);
      db.createObjectStore("extra");
      const store = upgrade.objectStore("snapshots");
      store.openCursor().onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
        if (!cursor) return;
        cursor.update({ ...(cursor.value as object), migrated: true });
        cursor.continue();
      };
    };
    const second = await openDatabase(factory, "migrate", [v1, v2]);
    expect(ran).toEqual([1, 2]);
    expect(second.version).toBe(2);
    expect([...second.objectStoreNames].sort()).toEqual(
      ["chapterData", "chapterMeta", "covers", "extra", "novels", "snapshots"].sort(),
    );
    const record: unknown = await request(
      second.transaction("snapshots").objectStore("snapshots").get("library.json"),
    );
    expect(record).toMatchObject({ data: 1, migrated: true });
    second.close();

    // Reopening at the same version runs nothing.
    (await openDatabase(factory, "migrate", [v1, v2])).close();
    expect(ran).toEqual([1, 2]);
  });

  it("closes an open connection when another one upgrades, and reopens on the next access", async () => {
    const factory = new IDBFactory();
    const db = new OfflineDb(() => openDatabase(factory, "shared"));
    await db.putSnapshot("library.json", 1, 1);
    const upgraded = await openDatabase(factory, "shared", [...MIGRATIONS, () => undefined]);
    upgraded.close();
    // The old connection gave way; reading reopens (here at the original version list, which is now older,
    // so the reopen fails rather than blocking the newer database).
    await expect(db.getSnapshot("library.json")).rejects.toBeTruthy();
  });
});

describe("opening while another tab holds an older version", () => {
  /** A connection like one in another tab that doesn't give way to upgrades. */
  const holdOpen = async (factory: IDBFactory) => {
    const old = await openDatabase(factory, "held", MIGRATIONS);
    old.onversionchange = () => undefined;
    return old;
  };
  const newer = [...MIGRATIONS, () => undefined];

  it("keeps waiting while blocked and opens once the other connection closes", async () => {
    const factory = new IDBFactory();
    const old = await holdOpen(factory);
    let opened = false;
    const opening = openDatabase(factory, "held", newer, 5_000).then((db) => {
      opened = true;
      return db;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(opened).toBe(false);
    old.close();
    const db = await opening;
    expect(db.version).toBe(newer.length);
    db.close();
  });

  it("gives up after the timeout and closes a connection that arrives later", async () => {
    const factory = new IDBFactory();
    const old = await holdOpen(factory);
    await expect(openDatabase(factory, "held", newer, 20)).rejects.toThrow(/another tab/);
    old.close();
    // The late connection was closed, so a further upgrade isn't blocked by it.
    const newest = [...newer, () => undefined];
    const db = await openDatabase(factory, "held", newest, 1_000);
    expect(db.version).toBe(newest.length);
    db.close();
  });

  it("reports a database that can't be opened as storage unavailable", async () => {
    const db = new OfflineDb(() => Promise.reject(new Error("no IndexedDB")));
    await expect(db.listChapterMeta("novel")).rejects.toBeInstanceOf(StorageUnavailableError);
  });
});

describe("isQuotaError", () => {
  it("recognises a full disk", () => {
    expect(isQuotaError(new DOMException("full", "QuotaExceededError"))).toBe(true);
    expect(isQuotaError(new DOMException("other", "AbortError"))).toBe(false);
    expect(isQuotaError("QuotaExceededError")).toBe(false);
  });
});

describe("upgrading a database written by 1.4.0", () => {
  /**
   * Creates a version 1 database exactly as release 1.4.0 did (its schema written out here, not taken from
   * MIGRATIONS) and fills it with records in the shapes 1.4.0 wrote.
   */
  async function seedV1(factory: IDBFactory, name: string): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open(name, 1);
      open.onupgradeneeded = () => {
        const v1 = open.result;
        v1.createObjectStore("chapterMeta", { keyPath: ["slug", "id", "lang"] });
        v1.createObjectStore("chapterData", { keyPath: ["slug", "id", "lang"] });
        v1.createObjectStore("snapshots", { keyPath: "key" });
        v1.createObjectStore("novels", { keyPath: "slug" });
        v1.createObjectStore("covers", { keyPath: ["slug", "key"] });
      };
      open.onsuccess = () => {
        resolve(open.result);
      };
      open.onerror = () => {
        reject(open.error ?? new Error("open failed"));
      };
    });
    const tx = db.transaction(["chapterMeta", "chapterData", "snapshots", "novels", "covers"], "readwrite");
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => {
        resolve();
      };
      tx.onerror = () => {
        reject(tx.error ?? new Error("write failed"));
      };
    });
    for (const lang of ["en", "ja"]) {
      tx.objectStore("chapterMeta").put({ slug: "novel", id: "001", lang, rev: "r1", size: 10, savedAt: 1 });
      tx.objectStore("chapterData").put({ slug: "novel", id: "001", lang, data: { text: lang } });
    }
    tx.objectStore("snapshots").put({
      key: "novels/novel/novel.json",
      data: { slug: "novel" },
      size: 3,
      savedAt: 1,
    });
    tx.objectStore("novels").put({ slug: "novel", wholeNovel: false, wholeParts: ["001"] });
    tx.objectStore("covers").put({ slug: "novel", key: "vol1", size: 42 });
    await committed;
    db.close();
  }

  it("keeps every record, and starts with epoch 0 and no denial", async () => {
    const factory = new IDBFactory();
    await seedV1(factory, "v1");
    const db = new OfflineDb(() => openDatabase(factory, "v1"));

    expect((await db.listChapterMeta("novel")).map((m) => [m.id, m.lang, m.rev, m.size])).toEqual([
      ["001", "en", "r1", 10],
      ["001", "ja", "r1", 10],
    ]);
    expect((await db.getChapterData("novel", "001", "ja"))?.data).toEqual({ text: "ja" });
    expect(await db.getSnapshot("novels/novel/novel.json")).toMatchObject({
      data: { slug: "novel" },
      size: 3,
    });
    expect(await db.getNovel("novel")).toEqual({ slug: "novel", wholeNovel: false, wholeParts: ["001"] });
    expect(await db.listCovers("novel")).toEqual([{ slug: "novel", key: "vol1", size: 42 }]);
    expect(await db.getEpoch("novel")).toBe(0);
    expect(await db.getDenial()).toMatchObject({ generation: 0, denied: false });

    // The upgraded database is at the current version, and the stores added since 1.4.0 take writes.
    const opened = await openDatabase(factory, "v1");
    expect(opened.version).toBe(MIGRATIONS.length);
    opened.close();
    // A download that captured epoch 0 before the upgrade still writes.
    await db.addWholePart("novel", "002", 0);
    expect((await db.getNovel("novel"))?.wholeParts).toEqual(["001", "002"]);
    expect((await db.recordDenial("first")).record).toMatchObject({ generation: 1, denied: true });
    // The same observation again, even after a clear, adds no generation.
    await db.clearDenial(1);
    expect(await db.recordDenial("first")).toEqual({
      record: { generation: 1, denied: false, last: "first", recorded: { first: 1 } },
      advanced: false,
    });
  });
});

describe("denial observations", () => {
  it("never records an observation again once recorded, however many others came after it", async () => {
    const { db } = fresh();
    // 33 contexts each observe a denial; the first one's write is retried after all of them and a clear.
    const first = `${crypto.randomUUID()}:1`;
    await db.recordDenial(first);
    for (let i = 0; i < 32; i += 1) await db.recordDenial(`${crypto.randomUUID()}:1`);
    expect(await db.clearDenial(33)).toMatchObject({
      changed: true,
      record: { generation: 33, denied: false },
    });
    expect(await db.recordDenial(first)).toMatchObject({
      advanced: false,
      record: { generation: 33, denied: false },
    });
  });

  it("treats an observation as recorded once a later one of the same context is", async () => {
    const { db } = fresh();
    const next = observationSource();
    const ids = Array.from({ length: 40 }, () => next());
    // The context's later observation is written first (by another tab), then cleared.
    await db.recordDenial(ids[39] ?? "");
    await db.clearDenial(1);
    for (const id of ids) expect((await db.recordDenial(id)).advanced).toBe(false);
    expect(await db.getDenial()).toMatchObject({ generation: 1, denied: false });
  });

  it("reports whether a clear wrote", async () => {
    const { db } = fresh();
    await db.recordDenial("a:1");
    expect((await db.clearDenial(1)).changed).toBe(true);
    expect((await db.clearDenial(1)).changed).toBe(false);
  });

  it("reads a record from an earlier build that kept a list of ids", () => {
    expect(denialOf({ generation: 2, denied: true, observations: ["x", "y:3"] })).toEqual({
      generation: 2,
      denied: true,
      last: "y:3",
      recorded: { x: 1, y: 3 },
    });
  });
});

describe("the worker's cover gate", () => {
  it("holds covers back for an unresolved 403 until a request that began after it gets a fresh cover", () => {
    let gate = coverGateOf(undefined);
    const first = beginCoverIn(gate, "run");
    const second = beginCoverIn(first.gate, "run");
    gate = second.gate;
    // The run's own open requests don't hold covers back.
    expect(coverGateBlocks(gate, "run")).toBe(false);
    gate = settleCoverIn(gate, first.generation, "unresolved");
    expect(coverGateBlocks(gate, "run")).toBe(true);
    // The second request began before the 403 was found unresolved, so its fresh cover doesn't end it.
    gate = settleCoverIn(gate, second.generation, "fresh");
    expect(coverGateBlocks(gate, "run")).toBe(true);
    const third = beginCoverIn(gate, "run");
    gate = settleCoverIn(third.gate, third.generation, "fresh");
    expect(gate.entries).toEqual([]);
  });

  it("keeps another run's open request open while that run isn't known to have stopped", () => {
    const left = beginCoverIn(coverGateOf(undefined), "other").gate;
    const fresh = beginCoverIn(left, "run");
    const gate = settleCoverIn(fresh.gate, fresh.generation, "fresh");
    expect(gate.entries).toEqual([{ generation: 1, run: "other", clearedFrom: null }]);
    expect(coverGateBlocks(gate, "run")).toBe(true);
  });

  it("holds covers back for a request a stopped run left open, until a request of this run gets a fresh cover", () => {
    const left = beginCoverIn(coverGateOf(undefined), "stopped").gate;
    expect(coverGateBlocks(left, "run")).toBe(true);
    // An offline request of the new run ends with no answer; the entry left open still holds covers back.
    const offline = beginCoverIn(left, "run", new Set(["stopped"]));
    let gate = settleCoverIn(offline.gate, offline.generation, "settled");
    expect(coverGateBlocks(gate, "run")).toBe(true);
    const fresh = beginCoverIn(gate, "run");
    gate = settleCoverIn(fresh.gate, fresh.generation, "fresh");
    expect(gate.entries).toEqual([]);
  });

  it("keeps the gate in the database, carrying a mark from an earlier build into it", async () => {
    const { factory, db } = fresh();
    const raw = await openDatabase(factory, "test");
    await request(
      raw.transaction("state", "readwrite").objectStore("state").put({ key: "cover-unresolved", at: 5 }),
    );
    raw.close();
    expect(coverGateBlocks(await db.getCoverGate(), "run")).toBe(true);
    const offline = await db.beginCover("run", new Set());
    await db.settleCover(offline, "settled");
    expect(coverGateBlocks(await db.getCoverGate(), "run")).toBe(true);
    const later = await db.beginCover("run", new Set());
    await db.settleCover(later, "fresh");
    expect(await db.getCoverGate()).toEqual({ next: later + 1, entries: [] });
  });
});
