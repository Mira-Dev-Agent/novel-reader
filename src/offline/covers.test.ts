import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type NovelManifest } from "@/shared/schema.ts";
import { createCoverStore, type CoverCache } from "@/src/offline/covers.ts";
import { OfflineDb, openDatabase } from "@/src/offline/db.ts";
import { coverLockName, memoryLocks } from "@/src/offline/locks.ts";

const novel: NovelManifest = {
  schemaVersion: SCHEMA_VERSION,
  slug: "novel",
  aliases: [],
  title: { en: "Novel", ja: "小説" },
  volumes: [{ key: "vol1", title: { en: "1", ja: "1" }, cover: true }],
  chapters: [],
};
const URL_1 = "/api/content/novels/novel/covers/vol1.webp";

/** A same-origin image response, as the browser reports one. */
const image = (body = "cover") => {
  const response = new Response(body, { status: 200 });
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
};

function memoryCache(): CoverCache & { entries: Map<string, Response> } {
  const entries = new Map<string, Response>();
  return {
    entries,
    match: (url) => Promise.resolve(entries.get(url)?.clone()),
    put: (url, response) => {
      entries.set(url, response);
      return Promise.resolve();
    },
    delete: (url) => Promise.resolve(entries.delete(new URL(url, "https://x.test").pathname)),
    keys: () => Promise.resolve([...entries.keys()].map((url) => ({ url: `https://x.test${url}` }))),
  };
}

function setup(
  fetch: (url: string, init: RequestInit) => Promise<Response> = () => Promise.resolve(image()),
) {
  const db = new OfflineDb(() => openDatabase(new IDBFactory(), "covers"));
  const cache = memoryCache();
  const locks = memoryLocks();
  const store = createCoverStore({ db, locks, openCache: () => Promise.resolve(cache), fetch });
  /** An explicit delete as the download manager runs it: epoch first, then the cover lock. */
  const explicitDelete = async (holding?: Promise<void>) => {
    await db.bumpEpoch("novel");
    await locks.request(coverLockName("novel"), async () => {
      await holding;
      await store.deleteFiles("novel");
      await db.deleteCoverRecords("novel");
    });
  };
  return { db, cache, locks, store, explicitDelete };
}

const signal = () => new AbortController().signal;

describe("cover store", () => {
  it("skips a volume whose key can't form a bucket key and still saves the others", async () => {
    const { cache, store } = setup();
    const mixed = {
      ...novel,
      volumes: [{ key: "Volume 1", title: { en: "0", ja: "0" }, cover: true }, ...novel.volumes],
    } as NovelManifest;
    await store.save(mixed, signal(), 0);
    expect([...cache.entries.keys()]).toEqual([URL_1]);
  });

  it("stores a fetched cover and records its size", async () => {
    const { db, cache, store } = setup();
    await store.save(novel, signal(), 0);
    expect(cache.entries.has(URL_1)).toBe(true);
    expect(await db.listCovers("novel")).toEqual([{ slug: "novel", key: "vol1", size: 5 }]);
    expect(await store.cachedSlugs()).toEqual(["novel"]);
  });

  it("fetches covers as AJAX requests, so an expired session gets a 401 rather than the sign-in page", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(image()),
    );
    const { store } = setup(fetch);
    await store.save(novel, signal(), 0);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      headers: { "x-requested-with": "XMLHttpRequest" },
      redirect: "manual",
    });
  });

  it("writes nothing once aborted, even for a cover whose fetch had already finished", async () => {
    const controller = new AbortController();
    const { db, cache, store } = setup(() => {
      controller.abort();
      return Promise.resolve(image());
    });
    await store.save(novel, controller.signal, 0);
    expect(cache.entries.size).toBe(0);
    expect(await db.listCovers("novel")).toEqual([]);
  });

  it("writes the missing size record of a cover that is already cached, without fetching it", async () => {
    const fetch = vi.fn(() => Promise.resolve(image()));
    const { db, cache, store } = setup(fetch);
    cache.entries.set(URL_1, image("cached"));
    await store.save(novel, signal(), 0);
    expect(fetch).not.toHaveBeenCalled();
    expect(await db.listCovers("novel")).toEqual([{ slug: "novel", key: "vol1", size: 6 }]);
  });

  it("leaves no cover when a save and an explicit delete race under the lock", async () => {
    const { db, cache, locks, store, explicitDelete } = setup();
    let releasePut: () => void = () => undefined;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const put = cache.put.bind(cache);
    cache.put = async (url, response) => {
      await putGate;
      return put(url, response);
    };
    const saving = store.save(novel, signal(), 0);
    // The save holds the cover lock while it writes; the delete bumps the epoch and waits for the lock.
    await vi.waitFor(() => {
      expect(locks.pending()).toEqual([]);
    });
    const deleting = explicitDelete();
    await vi.waitFor(() => {
      expect(locks.pending()).toEqual([coverLockName("novel")]);
    });
    releasePut();
    await Promise.all([saving, deleting]);
    expect(cache.entries.size).toBe(0);
    expect(await db.listCovers("novel")).toEqual([]);
  });

  it("drops a save that was queued behind an explicit delete", async () => {
    let releaseFetch: () => void = () => undefined;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const { db, cache, locks, store, explicitDelete } = setup(async () => {
      await fetchGate;
      return image();
    });
    const saving = store.save(novel, signal(), 0);
    let releaseDelete: () => void = () => undefined;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const deleting = explicitDelete(deleteGate);
    await vi.waitFor(async () => {
      expect(await locks.held()).toEqual([coverLockName("novel")]);
    });
    // The image arrives while the delete holds the lock; the save waits for the lock behind it.
    releaseFetch();
    await vi.waitFor(() => {
      expect(locks.pending()).toEqual([coverLockName("novel")]);
    });
    releaseDelete();
    await Promise.all([saving, deleting]);
    expect(cache.entries.size).toBe(0);
    expect(await db.listCovers("novel")).toEqual([]);
  });
});
