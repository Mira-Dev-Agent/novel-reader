import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type NovelManifest } from "@/shared/schema.ts";
import { cacheCovers } from "@/src/offline/covers.ts";
import type { OfflineDb } from "@/src/offline/db.ts";

const novel: NovelManifest = {
  schemaVersion: SCHEMA_VERSION,
  slug: "novel",
  aliases: [],
  title: { en: "Novel", ja: "小説" },
  volumes: [{ key: "vol1", title: { en: "1", ja: "1" }, cover: true }],
  chapters: [],
};

/** A cover response as the browser reports a same-origin image. */
const image = () =>
  ({
    ok: true,
    status: 200,
    type: "basic",
    clone: () => ({ blob: () => Promise.resolve(new Blob(["cover"])) }),
  }) as unknown as Response;

function stubs() {
  const put = vi.fn(() => Promise.resolve());
  vi.stubGlobal("caches", {
    open: () => Promise.resolve({ match: () => Promise.resolve(undefined), put }),
  });
  const putCover = vi.fn(() => Promise.resolve());
  return { put, putCover, db: { putCover } as unknown as OfflineDb };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("cacheCovers", () => {
  it("stores a fetched cover and records its size", async () => {
    const { put, putCover, db } = stubs();
    vi.stubGlobal("fetch", () => Promise.resolve(image()));
    await cacheCovers(novel, db);
    expect(put).toHaveBeenCalledTimes(1);
    expect(putCover).toHaveBeenCalledWith({ slug: "novel", key: "vol1", size: 5 });
  });

  it("writes nothing once aborted, even for a cover whose fetch had already finished", async () => {
    const { put, putCover, db } = stubs();
    const controller = new AbortController();
    vi.stubGlobal("fetch", () => {
      controller.abort();
      return Promise.resolve(image());
    });
    await cacheCovers(novel, db, controller.signal);
    expect(put).not.toHaveBeenCalled();
    expect(putCover).not.toHaveBeenCalled();
  });
});
