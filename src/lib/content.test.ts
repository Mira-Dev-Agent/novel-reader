import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type ChapterFile, type Library } from "@/shared/schema.ts";
import {
  BACKGROUND_KEEP,
  ContentError,
  backgroundChapter,
  clearContentCache,
  fetchContent,
  forgetChapter,
  freshChapter,
  loadChapter,
  loadLibrary,
  forgetContent,
  keepSnapshot,
  loadManifest,
  setContentDb,
} from "@/src/lib/content.ts";
import { parseChapter, parseLibrary } from "@/shared/content.ts";
import type { OfflineDb } from "@/src/offline/db.ts";
import { taggedChapter } from "@/src/offline/downloads.ts";
import { getConnection, observeReports, reportConnection } from "@/src/state/connection.ts";
import { Denial, getDenial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { setAppHint } from "@/src/appUpdate/hint.ts";

// Unless a test says otherwise, the page runs inside the Android app, where downloads and stored copies are
// available (offline/enabled.ts).
const IN_APP = { version: "1.1.0", code: 10100 };
beforeEach(() => {
  setAppHint(IN_APP);
});
afterEach(() => {
  setAppHint(null);
});

const library: Library = { schemaVersion: SCHEMA_VERSION, novels: [] };

/** A 200 response whose body starts arriving and then never finishes. */
const stalledBody = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
    }),
    { status: 200 },
  );
const chapter: ChapterFile = {
  schemaVersion: SCHEMA_VERSION,
  body: [{ t: "p", c: [{ k: "t", text: "Stored text" }] }],
  tlNotes: [],
};

/** The upload tool's tag for a file: the first 16 hex digits of the SHA-256 of its JSON. */
async function tagOf(file: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(file)));
  return Array.from(new Uint8Array(digest).subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}
const TAG = await tagOf(chapter);

/** A response as `fetch` with `redirect: "manual"` reports a redirect. */
const opaqueRedirect = () => ({ type: "opaqueredirect", status: 0, ok: false }) as unknown as Response;

/** A stand-in downloads database holding one library snapshot and one chapter. */
function fakeDb(stored: { library?: unknown; chapter?: unknown } = {}) {
  const saved: { key: string; data: unknown; size: number }[] = [];
  const db = {
    getSnapshot: (key: string) =>
      Promise.resolve(
        key === "library.json" && stored.library !== undefined
          ? { key, data: stored.library, size: 1, savedAt: 0 }
          : undefined,
      ),
    putSnapshot: (key: string, data: unknown, size: number) => {
      saved.push({ key, data, size });
      return Promise.resolve();
    },
    getChapterData: (slug: string, id: string, lang: string) =>
      Promise.resolve(stored.chapter !== undefined ? { slug, id, lang, data: stored.chapter } : undefined),
  } as unknown as OfflineDb;
  return { db, saved };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clearContentCache();
  reportConnection("online");
  setDenial(new Denial(memoryDenialBackend()));
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("session and network classification", () => {
  it("asks for manual redirects and treats a sign-in redirect as an expired session", async () => {
    fetchMock.mockResolvedValue(opaqueRedirect());
    const error = await fetchContent("library.json", parseLibrary).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ContentError);
    expect((error as ContentError).kind).toBe("session");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual", credentials: "same-origin" });
    expect(getConnection()).toBe("session");
  });

  it("reports an authenticated answer only for a 2xx, not for a 404 or a 503", async () => {
    const reports: string[] = [];
    const stop = observeReports((reported) => {
      reports.push(reported);
    });
    fetchMock.mockResolvedValueOnce(Response.json({ error: "access_unavailable" }, { status: 503 }));
    await fetchContent("library.json", parseLibrary).catch(() => undefined);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "not_found" }, { status: 404 }));
    await fetchContent("library.json", parseLibrary).catch(() => undefined);
    expect(reports).toEqual(["online", "online"]);
    fetchMock.mockResolvedValueOnce(Response.json(library));
    await fetchContent("library.json", parseLibrary).catch(() => undefined);
    expect(reports.slice(2)).toEqual(["online", "authenticated"]);
    stop();
  });

  it("marks its requests as AJAX, so Access answers an expired session with a 401, which counts as expired", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "unauthenticated" }, { status: 401 }));
    const error = await fetchContent("library.json", parseLibrary).catch((e: unknown) => e);
    expect((error as ContentError).kind).toBe("session");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: { "x-requested-with": "XMLHttpRequest", accept: "application/json" },
    });
    expect(getConnection()).toBe("session");
  });

  it("treats the Worker's 403 as no access and sets the denial flag, not an expired session", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 }));
    await expect(fetchContent("library.json", parseLibrary)).rejects.toMatchObject({ kind: "denied" });
    expect(getConnection()).toBe("online");
    expect(getDenial().isDenied()).toBe(true);
  });

  it("treats another 403 as a server failure that doesn't set the denial flag", async () => {
    setContentDb(fakeDb({ chapter }).db);
    fetchMock.mockResolvedValue(Response.json({ error: "cross_origin" }, { status: 403 }));
    await expect(fetchContent("library.json", parseLibrary)).rejects.toMatchObject({ kind: "failed" });
    // A failure, so the stored copy stands in.
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
    expect(getDenial().isDenied()).toBe(false);
  });

  it("treats a body that stops arriving as offline, and only a body that isn't JSON as invalid", async () => {
    const broken = new Response("{}", { status: 200 });
    vi.spyOn(broken, "text").mockRejectedValue(new TypeError("network error"));
    fetchMock.mockResolvedValue(broken);
    await expect(fetchContent("library.json", parseLibrary)).rejects.toMatchObject({ kind: "offline" });
    expect(getConnection()).toBe("offline");

    fetchMock.mockResolvedValue(new Response("<html>", { status: 200 }));
    await expect(fetchContent("library.json", parseLibrary)).rejects.toMatchObject({ kind: "invalid" });
  });

  it("treats a rejected fetch as offline", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(fetchContent("library.json", parseLibrary)).rejects.toMatchObject({ kind: "offline" });
    expect(getConnection()).toBe("offline");
  });

  it("reports the server reachable again on any answer, and measures the file", async () => {
    reportConnection("offline");
    fetchMock.mockResolvedValue(new Response(JSON.stringify(library), { status: 200 }));
    const result = await fetchContent("library.json", parseLibrary);
    expect(result.value).toEqual(library);
    expect(result.size).toBe(JSON.stringify(library).length);
    expect(getConnection()).toBe("online");
  });
});

describe("memory cache", () => {
  it("loads a chapter again from the network once it is forgotten", async () => {
    setContentDb(fakeDb().db);
    fetchMock.mockImplementation(() => new Response(JSON.stringify(chapter), { status: 200 }));
    await loadChapter("novel", "001", "en");
    await loadChapter("novel", "001", "en");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    forgetChapter("novel", "001", "en");
    await loadChapter("novel", "001", "en");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("reading as published", () => {
  const manifest = { schemaVersion: SCHEMA_VERSION, slug: "novel", chapters: [], volumes: [] };

  it("refuses a manifest that names another novel, and keeps nothing of it", async () => {
    setContentDb(fakeDb().db);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fetchMock.mockImplementation(() => Response.json({ ...manifest, slug: "other" }));
    await expect(loadManifest("novel")).rejects.toMatchObject({ kind: "invalid" });
    fetchMock.mockImplementation(() => Response.json(manifest));
    await expect(loadManifest("novel")).resolves.toEqual(manifest);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the earlier snapshot when an answer is forgotten before a page showed it", async () => {
    const { db, saved } = fakeDb();
    setContentDb(db);
    fetchMock.mockImplementation(() => Response.json(manifest));
    await loadManifest("novel");
    await Promise.resolve();
    forgetContent("novels/novel/novel.json");
    keepSnapshot("novels/novel/novel.json");
    expect(saved).toEqual([]);
    // Forgotten, so the next load asks the server again.
    await loadManifest("novel");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("passes on a chapter with fields and blocks this build doesn't know", async () => {
    setContentDb(fakeDb().db);
    const later = { ...chapter, body: [{ t: "later-block" }], later: true };
    fetchMock.mockImplementation(() => Response.json(later));
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(later);
  });
});

describe("offline fallback", () => {
  it("uses the stored copy when offline, and tries the network again next time", async () => {
    const { db } = fakeDb({ chapter });
    setContentDb(db);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
    // The fallback wasn't kept in memory: the next load goes to the network and gets the fresh file.
    const fresh = { ...chapter, body: [{ t: "p", c: [{ k: "t", text: "Fresh" }] }] };
    fetchMock.mockResolvedValue(new Response(JSON.stringify(fresh), { status: 200 }));
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses the stored copy when the session has expired or the server fails", async () => {
    setContentDb(fakeDb({ chapter }).db);
    fetchMock.mockResolvedValue(opaqueRedirect());
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
    fetchMock.mockResolvedValue(new Response("", { status: 502 }));
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
  });

  it("uses the stored copy when the connection drops while the body arrives", async () => {
    setContentDb(fakeDb({ chapter }).db);
    const broken = new Response("{}", { status: 200 });
    vi.spyOn(broken, "text").mockRejectedValue(new TypeError("network error"));
    fetchMock.mockResolvedValue(broken);
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
  });

  it("falls back to the stored copy when the body stalls past the deadline, or reports offline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      setContentDb(fakeDb({ chapter }).db);
      fetchMock.mockResolvedValue(stalledBody());
      const stored = loadChapter("novel", "001", "en");
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(stored).resolves.toEqual(chapter);
      expect(getConnection()).toBe("offline");

      reportConnection("online");
      setContentDb(fakeDb().db);
      fetchMock.mockResolvedValue(stalledBody());
      const missing = loadChapter("novel", "002", "en").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await missing).toMatchObject({ kind: "offline" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes a download's own cancel on as an abort, never as a timeout", async () => {
    // The request never answers until it is aborted, as fetch behaves.
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const controller = new AbortController();
    const fetching = fetchContent("library.json", parseLibrary, controller.signal, 1_000).catch(
      (e: unknown) => e,
    );
    controller.abort();
    const error = await fetching;
    expect(error).not.toBeInstanceOf(ContentError);
    expect((error as DOMException).name).toBe("AbortError");
    expect(getConnection()).toBe("online");
  });

  it("keeps the original error when nothing is stored", async () => {
    setContentDb(fakeDb().db);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "offline" });
    fetchMock.mockResolvedValue(opaqueRedirect());
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "session" });
  });

  it("re-reads stored copies and ignores one it can't read", async () => {
    setContentDb(fakeDb({ chapter: { ...chapter, schemaVersion: 99 } }).db);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "offline" });
  });

  it("uses a stored copy with fields this build doesn't know", async () => {
    setContentDb(fakeDb({ chapter: { ...chapter, extra: true } }).db);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadChapter("novel", "001", "en")).resolves.toMatchObject({ extra: true });
  });

  it("never falls back for a missing file", async () => {
    setContentDb(fakeDb({ chapter }).db);
    fetchMock.mockResolvedValue(Response.json({ error: "not_found" }, { status: 404 }));
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "missing" });
  });

  it("snapshots the library once a page has shown it, and serves the snapshot offline", async () => {
    const { db, saved } = fakeDb({ library });
    setContentDb(db);
    fetchMock.mockResolvedValue(new Response(JSON.stringify(library), { status: 200 }));
    await loadLibrary();
    await Promise.resolve();
    expect(saved).toEqual([]);
    keepSnapshot("library.json");
    await vi.waitFor(() => {
      expect(saved).toEqual([{ key: "library.json", data: library, size: JSON.stringify(library).length }]);
    });
    clearContentCache();
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadLibrary()).resolves.toEqual(library);
  });

  it("gives every caller of a shared request the fallback", async () => {
    setContentDb(fakeDb({ chapter }).db);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    const [a, b] = await Promise.all([loadChapter("novel", "001", "en"), loadChapter("novel", "001", "en")]);
    expect(a).toEqual(chapter);
    expect(b).toEqual(chapter);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("outside the Android app", () => {
  beforeEach(() => {
    setAppHint(null);
  });

  it("keeps no snapshots and never reads a stored copy, whatever the failure", async () => {
    const { db, saved } = fakeDb({ chapter, library });
    const reads = [vi.spyOn(db, "getSnapshot"), vi.spyOn(db, "getChapterData")];
    setContentDb(db);
    fetchMock.mockResolvedValue(new Response(JSON.stringify(library), { status: 200 }));
    await expect(loadLibrary()).resolves.toEqual(library);
    clearContentCache();
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadLibrary()).rejects.toMatchObject({ kind: "offline" });
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "offline" });
    fetchMock.mockResolvedValue(opaqueRedirect());
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "session" });
    fetchMock.mockResolvedValue(new Response("", { status: 502 }));
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "failed" });
    expect(saved).toEqual([]);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("still reports the owner denial as a denial", async () => {
    setContentDb(fakeDb({ chapter }).db);
    fetchMock.mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 }));
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "denied" });
  });

  it("reports a denial recorded while a request was out as a denial, not as the network failure", async () => {
    setContentDb(fakeDb({ chapter }).db);
    let fail: (error: unknown) => void = () => undefined;
    fetchMock.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    const loading = loadChapter("novel", "001", "en").catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    // Another tab records a denial; the request then fails at the network level, which reaches the fallback
    // branch, where the denial must win over the download gate's plain rethrow.
    await getDenial().reportDenied();
    fail(new TypeError("offline"));
    expect(await loading).toMatchObject({ kind: "denied" });
  });
});

describe("denied account", () => {
  it("refuses stored copies after the Worker's 403, and serves nothing cached while denied", async () => {
    setContentDb(fakeDb({ chapter, library }).db);
    fetchMock.mockResolvedValue(Response.json(library));
    await expect(loadLibrary()).resolves.toEqual(library);
    fetchMock.mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 }));
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "denied" });
    fetchMock.mockClear();
    // Neither the memory cache nor the stored copies answer, and nothing is fetched.
    await expect(loadLibrary()).rejects.toMatchObject({ kind: "denied" });
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "denied" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the denial when an answer to a request sent before it succeeds", async () => {
    let respond: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    );
    const loading = loadChapter("novel", "001", "en").catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    await getDenial().reportDenied();
    respond(Response.json(chapter));
    expect(await loading).toMatchObject({ kind: "denied" });
    expect(getDenial().isDenied()).toBe(true);
  });

  it("keeps the denial when a request times out", async () => {
    await getDenial().reportDenied();
    fetchMock.mockResolvedValue(stalledBody());
    await expect(fetchContent("library.json", parseLibrary, undefined, 20)).rejects.toMatchObject({
      kind: "offline",
    });
    expect(getDenial().isDenied()).toBe(true);
  });

  it("clears the denial on a success sent after it was seen", async () => {
    await getDenial().reportDenied();
    fetchMock.mockResolvedValue(Response.json(library));
    await fetchContent("library.json", parseLibrary);
    expect(getDenial().isDenied()).toBe(false);
  });
});

describe("stored copies and the denial record", () => {
  it("doesn't return a stored copy when a denial arrives while it is being read", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = {
      getChapterData: async (slug: string, id: string, lang: string) => {
        await held;
        return { slug, id, lang, data: chapter };
      },
    } as unknown as OfflineDb;
    setContentDb(db);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    const loading = loadChapter("novel", "001", "en").catch((e: unknown) => e);
    // The network failed and the stored copy is being read; another tab records a denial meanwhile.
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    await getDenial().reportDenied();
    release();
    expect(await loading).toMatchObject({ kind: "denied" });
  });

  it("never returns a stored copy after the owner denial while the write recording it is still pending", async () => {
    vi.useFakeTimers();
    setContentDb(fakeDb({ chapter }).db);
    const backend = memoryDenialBackend();
    // The database takes the denial only after the content deadline has passed.
    const denial = new Denial(
      { ...backend, recordDenial: () => new Promise(() => undefined) },
      null,
      () => false,
    );
    await denial.ready();
    setDenial(denial);
    fetchMock.mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 }));
    const loading = loadChapter("novel", "001", "en").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await loading).toMatchObject({ kind: "denied" });
    expect(denial.isDenied()).toBe(true);
  });

  it("holds stored copies back while the denial record can't be read", async () => {
    setContentDb(fakeDb({ chapter }).db);
    const backend = memoryDenialBackend({ generation: 1, denied: true });
    const denial = new Denial(
      { ...backend, getDenial: () => Promise.reject(new Error("unreadable")) },
      null,
      () => false,
    );
    setDenial(denial);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    // Unknown is not "allowed": the network error is reported, not the stored copy.
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "offline" });
    // Network answers still go through, since the server decides those itself.
    fetchMock.mockResolvedValue(Response.json(chapter));
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
  });
});

describe("answers kept from before the denial state turned unsure", () => {
  /** A denial state whose record reads can be made to fail. */
  function unsure() {
    const backend = memoryDenialBackend();
    const reads = { fail: false };
    const denial = new Denial(
      {
        ...backend,
        getDenial: () => (reads.fail ? Promise.reject(new Error("unreadable")) : backend.getDenial()),
      },
      null,
      () => false,
    );
    setDenial(denial);
    return { denial, reads };
  }

  it("fetches afresh instead of using the memory cache while the state is unsure", async () => {
    const { denial, reads } = unsure();
    await denial.ready();
    fetchMock.mockResolvedValueOnce(Response.json(chapter));
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
    // Another context announces a change, and the record can't be read.
    reads.fail = true;
    void denial.changed();
    expect(denial.isBlocked()).toBe(true);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({ kind: "offline" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("asks again when the state turns unsure while a shared request is out", async () => {
    const { denial, reads } = unsure();
    await denial.ready();
    let respond: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    );
    const first = loadChapter("novel", "001", "en");
    const second = loadChapter("novel", "001", "en").catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    reads.fail = true;
    void denial.changed();
    fetchMock.mockRejectedValue(new TypeError("offline"));
    respond(Response.json(chapter));
    // The caller that asked gets the server's answer; the one that joined it asks the server itself.
    await expect(first).resolves.toEqual(chapter);
    expect(await second).toMatchObject({ kind: "offline" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("a 403 whose body doesn't arrive", () => {
  it("fails without the stored copy, and without counting as a denial", async () => {
    vi.useFakeTimers();
    setContentDb(fakeDb({ chapter }).db);
    const denial = new Denial(memoryDenialBackend(), null, () => false);
    await denial.ready();
    setDenial(denial);
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
          },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    );
    const loading = loadChapter("novel", "001", "en").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await loading).toMatchObject({ kind: "failed" });
    expect(denial.isDenied()).toBe(false);
  });
});

describe("a 403 whose body can't be read", () => {
  it("fails without the stored copy, and without counting as a denial", async () => {
    setContentDb(fakeDb({ chapter }).db);
    const denial = new Denial(memoryDenialBackend(), null, () => false);
    await denial.ready();
    setDenial(denial);
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError("connection dropped"));
          },
        }),
        { status: 403 },
      ),
    );
    await expect(loadChapter("novel", "001", "en")).rejects.toMatchObject({
      kind: "failed",
      fallback: false,
    });
    expect(denial.isDenied()).toBe(false);
  });

  it("still falls back for a 403 read in full that isn't the owner denial", async () => {
    setContentDb(fakeDb({ chapter }).db);
    fetchMock.mockResolvedValue(new Response("<html>blocked</html>", { status: 403 }));
    await expect(loadChapter("novel", "001", "en")).resolves.toEqual(chapter);
  });
});

describe("current downloads read before the network", () => {
  const newer: ChapterFile = { ...chapter, body: [{ t: "p", c: [{ k: "t", text: "Newer text" }] }] };
  /** A downloads database holding one chapter saved with tag `rev`; `held` delays its current-copy read. */
  function taggedDb(stored: { data?: unknown; rev?: string; held?: Promise<void>; fail?: boolean } = {}) {
    const reads = { current: 0, any: 0 };
    const db = {
      getCurrentChapter: async (slug: string, id: string, lang: string, rev: string) => {
        reads.current += 1;
        await stored.held;
        if (stored.fail) throw new Error("unreadable");
        return stored.data !== undefined && stored.rev === rev
          ? { slug, id, lang, data: stored.data }
          : undefined;
      },
      getChapterData: (slug: string, id: string, lang: string) => {
        reads.any += 1;
        return Promise.resolve(stored.data !== undefined ? { slug, id, lang, data: stored.data } : undefined);
      },
    } as unknown as OfflineDb;
    setContentDb(db);
    return reads;
  }

  /** A promise and the function that settles it. */
  function gate() {
    let open: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { held, open };
  }

  it("returns a copy saved with the current tag without any request or connection report", async () => {
    taggedDb({ data: chapter, rev: TAG });
    const reports: string[] = [];
    const stop = observeReports((reported) => {
      reports.push(reported);
    });
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(chapter);
    stop();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reports).toEqual([]);
  });

  it("asks the network first once after Try again forgot the file, then reads the copy first again", async () => {
    fetchMock.mockImplementation(() => Response.json(newer));
    taggedDb({ data: chapter, rev: TAG });
    forgetContent("novels/novel/chapters/001.en.json");
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(newer);
    clearContentCache();
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(chapter);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lets a load that overlaps the network-first retry join its request", async () => {
    fetchMock.mockImplementation(() => Response.json(newer));
    taggedDb({ data: chapter, rev: TAG });
    forgetContent("novels/novel/chapters/001.en.json");
    const [a, b] = await Promise.all([
      loadChapter("novel", "001", "en", TAG),
      loadChapter("novel", "001", "en", TAG),
    ]);
    expect(a).toEqual(newer);
    expect(b).toEqual(newer);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps network-first in force until the last overlapping retry load settles", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Both versions share one address; the second request is the one held.
    fetchMock
      .mockImplementation(() => Response.json(newer))
      .mockImplementationOnce(() => Response.json(newer))
      .mockReturnValueOnce(held.then(() => Response.json(newer)));
    taggedDb({ data: chapter, rev: TAG });
    forgetContent("novels/novel/chapters/001.en.json");
    const first = loadChapter("novel", "001", "en", TAG);
    const second = loadChapter("novel", "001", "en", "r2");
    await first;
    // The second load is still out, so a third load for the stored tag goes to the network too.
    const third = loadChapter("novel", "001", "en", TAG);
    release();
    await expect(third).resolves.toEqual(newer);
    await second;
  });

  it("keeps a second Try again made while the first retry's load is still out", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchMock
      .mockImplementation(() => Response.json(newer))
      .mockReturnValueOnce(held.then(() => Response.json(newer)));
    taggedDb({ data: chapter, rev: TAG });
    forgetContent("novels/novel/chapters/001.en.json");
    const first = loadChapter("novel", "001", "en", TAG);
    // The first retry's request is out when the second Try again comes.
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    forgetContent("novels/novel/chapters/001.en.json");
    release();
    await first;
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(newer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails a manual download whose answer doesn't match its tag", async () => {
    fetchMock.mockImplementation(() => Response.json(newer));
    taggedDb();
    await expect(
      taggedChapter("novel", "001", "en", TAG, new AbortController().signal),
    ).rejects.toMatchObject({
      kind: "failed",
    });
    fetchMock.mockImplementation(() => Response.json(chapter));
    await expect(
      taggedChapter("novel", "001", "en", TAG, new AbortController().signal),
    ).resolves.toMatchObject({
      value: chapter,
    });
  });

  it("fetches when the tag differs, no tag is known or nothing is stored", async () => {
    fetchMock.mockImplementation(() => Response.json(newer));
    taggedDb({ data: chapter, rev: TAG });
    await expect(loadChapter("novel", "001", "en", "r2")).resolves.toEqual(newer);
    const reads = taggedDb({ data: chapter, rev: TAG });
    await expect(loadChapter("novel", "002", "en")).resolves.toEqual(newer);
    expect(reads.current).toBe(0);
    taggedDb();
    await expect(loadChapter("novel", "003", "en", TAG)).resolves.toEqual(newer);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("fetches when the stored text isn't the text the tag names", async () => {
    // Saved under the manifest's tag, but holding other text (downloaded while the upload was half done).
    taggedDb({ data: newer, rev: TAG });
    fetchMock.mockImplementation(() => Response.json(chapter));
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(chapter);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("matches the tag of a file that was parsed, uploaded, then parsed again on download", async () => {
    // Keys out of schema order, as a converter might write them.
    const source = {
      tlNotes: [],
      body: [{ c: [{ text: "Round trip", k: "t" }], t: "p" }],
      schemaVersion: SCHEMA_VERSION,
    };
    const uploaded = parseChapter(source);
    if (!uploaded.ok) throw new Error("fixture");
    const downloaded = parseChapter(JSON.parse(JSON.stringify(uploaded.value)));
    if (!downloaded.ok) throw new Error("fixture");
    const tag = await tagOf(uploaded.value);
    taggedDb({ data: downloaded.value, rev: tag });
    await expect(loadChapter("novel", "001", "en", tag)).resolves.toEqual(uploaded.value);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches when the current copy fails its check or can't be read", async () => {
    fetchMock.mockImplementation(() => Response.json(newer));
    taggedDb({ data: { not: "a chapter" }, rev: TAG });
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(newer);
    taggedDb({ data: chapter, rev: TAG, fail: true });
    await expect(loadChapter("novel", "002", "en", TAG)).resolves.toEqual(newer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("still serves a copy with another tag when offline", async () => {
    taggedDb({ data: chapter, rev: TAG });
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(loadChapter("novel", "001", "en", "r2")).resolves.toEqual(chapter);
  });

  it("reads nothing stored outside the Android app", async () => {
    setAppHint(null);
    const reads = taggedDb({ data: chapter, rev: TAG });
    fetchMock.mockImplementation(() => Response.json(newer));
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(newer);
    expect(reads).toEqual({ current: 0, any: 0 });
  });

  it("refuses a denied account with no stored read and no request", async () => {
    const reads = taggedDb({ data: chapter, rev: TAG });
    await getDenial().reportDenied();
    await expect(loadChapter("novel", "001", "en", TAG)).rejects.toMatchObject({ kind: "denied" });
    expect(reads.current).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips the stored read and asks the server while the denial record can't be read", async () => {
    const reads = taggedDb({ data: chapter, rev: TAG });
    const backend = memoryDenialBackend();
    setDenial(
      new Denial({ ...backend, getDenial: () => Promise.reject(new Error("unreadable")) }, null, () => false),
    );
    fetchMock.mockImplementation(() => Response.json(newer));
    await expect(loadChapter("novel", "001", "en", TAG)).resolves.toEqual(newer);
    expect(reads.current).toBe(0);
  });

  it("answers a denial heard of during the stored read as a denial, with no request", async () => {
    for (const data of [chapter, undefined]) {
      clearContentCache();
      setDenial(new Denial(memoryDenialBackend()));
      const { held, open } = gate();
      const reads = taggedDb({ data, rev: TAG, held });
      const loading = loadChapter("novel", "001", "en", TAG).catch((e: unknown) => e);
      await vi.waitFor(() => {
        expect(reads.current).toBe(1);
      });
      await getDenial().reportDenied();
      open();
      expect(await loading).toMatchObject({ kind: "denied" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops the stored copy and anything cached when the state turns unsure during the read", async () => {
    const backend = memoryDenialBackend();
    const failing = { reads: false };
    const denial = new Denial(
      {
        ...backend,
        getDenial: () => (failing.reads ? Promise.reject(new Error("unreadable")) : backend.getDenial()),
      },
      null,
      () => false,
    );
    await denial.ready();
    setDenial(denial);
    // An answer for this tag is cached from an earlier load, made before the copy was downloaded.
    taggedDb();
    fetchMock.mockResolvedValueOnce(Response.json(newer));
    await loadChapter("novel", "001", "en", TAG);
    const { held, open } = gate();
    const reads = taggedDb({ data: chapter, rev: TAG, held });
    const loading = loadChapter("novel", "001", "en", TAG);
    await vi.waitFor(() => {
      expect(reads.current).toBe(1);
    });
    failing.reads = true;
    void denial.changed();
    expect(denial.isBlocked()).toBe(true);
    fetchMock.mockResolvedValueOnce(Response.json(newer));
    open();
    await expect(loading).resolves.toEqual(newer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shares one request between concurrent misses for the same tag, but not across tags", async () => {
    taggedDb();
    let respond: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    );
    const first = loadChapter("novel", "001", "en", TAG);
    const second = loadChapter("novel", "001", "en", TAG);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    fetchMock.mockResolvedValueOnce(Response.json(newer));
    // A newer tag while the older request is still out asks again.
    await expect(loadChapter("novel", "001", "en", "r2")).resolves.toEqual(newer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    respond(Response.json(chapter));
    await expect(first).resolves.toEqual(chapter);
    await expect(second).resolves.toEqual(chapter);
  });

  it("forgets the copies kept for every tag of a chapter, and the untagged one", async () => {
    taggedDb();
    fetchMock.mockImplementation(() => Response.json(newer));
    const loads = () =>
      Promise.all([
        loadChapter("novel", "001", "en", "r1"),
        loadChapter("novel", "001", "en", "r2"),
        loadChapter("novel", "001", "en"),
      ]);
    await loads();
    await loads();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    forgetChapter("novel", "001", "en");
    await loads();
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("keeps a newer request's answer when an older one for the same tag fails afterwards", async () => {
    taggedDb();
    const backend = memoryDenialBackend();
    const failing = { reads: false };
    const denial = new Denial(
      {
        ...backend,
        getDenial: () => (failing.reads ? Promise.reject(new Error("unreadable")) : backend.getDenial()),
      },
      null,
      () => false,
    );
    await denial.ready();
    setDenial(denial);
    let fail: (error: unknown) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((_, reject) => {
        fail = reject;
      }),
    );
    const older = loadChapter("novel", "001", "en", "r1").catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    // While the state is unsure, a load skips the request in flight and replaces its cache entry.
    failing.reads = true;
    void denial.changed();
    fetchMock.mockResolvedValueOnce(Response.json(newer));
    await expect(loadChapter("novel", "001", "en", "r1")).resolves.toEqual(newer);
    fail(new TypeError("offline"));
    await older;
    failing.reads = false;
    await denial.changed();
    expect(denial.isBlocked()).toBe(false);
    await expect(loadChapter("novel", "001", "en", "r1")).resolves.toEqual(newer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("background chapter loads", () => {
  /** Answers every chapter request with `chapter` and records the requested chapter ids. */
  function answering() {
    const asked: string[] = [];
    fetchMock.mockImplementation((url: string) => {
      asked.push(/chapters\/([^.]+)\./.exec(url)?.[1] ?? url);
      return Response.json(chapter);
    });
    return asked;
  }

  // Outside the app, so the page's own loads go to the network and the memory cache only.
  beforeEach(() => {
    setAppHint(null);
  });

  it("joins the page's load of the same version and gives the parsed file with its size", async () => {
    const asked = answering();
    await expect(loadChapter("novel", "001", "en", "r1")).resolves.toEqual(chapter);
    const fetched = await backgroundChapter("novel", "001", "en", "r1");
    expect(fetched.value).toEqual(chapter);
    expect(fetched.size).toBeGreaterThan(0);
    expect(asked).toEqual(["001"]);
    // Another version tag is another request.
    await backgroundChapter("novel", "001", "en", "r2");
    expect(asked).toEqual(["001", "001"]);
  });

  it("is joined by the page's load while in flight", async () => {
    const asked = answering();
    const background = backgroundChapter("novel", "001", "en", "r1");
    await expect(loadChapter("novel", "001", "en", "r1")).resolves.toEqual(chapter);
    await background;
    expect(asked).toEqual(["001"]);
  });

  it("keeps only the newest unused background answers, and never drops one a page has used", async () => {
    const asked = answering();
    await backgroundChapter("novel", "001", "en", "r");
    await loadChapter("novel", "001", "en", "r");
    for (let n = 2; n <= BACKGROUND_KEEP + 2; n += 1)
      await backgroundChapter("novel", String(n).padStart(3, "0"), "en", "r");
    asked.length = 0;
    // 001 was used by a page; 002 is the oldest unused answer and was dropped; the newest is kept.
    await loadChapter("novel", "001", "en", "r");
    await loadChapter("novel", String(BACKGROUND_KEEP + 2).padStart(3, "0"), "en", "r");
    expect(asked).toEqual([]);
    await loadChapter("novel", "002", "en", "r");
    expect(asked).toEqual(["002"]);
  });

  it("forgets a failed request, so the next attempt asks again", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(backgroundChapter("novel", "001", "en", "r")).rejects.toMatchObject({ kind: "offline" });
    const asked = answering();
    await backgroundChapter("novel", "001", "en", "r");
    expect(asked).toEqual(["001"]);
  });

  it("never answers with a stored copy inside the app", async () => {
    setAppHint(IN_APP);
    setContentDb(fakeDb({ chapter }).db);
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(backgroundChapter("novel", "001", "en", TAG)).rejects.toMatchObject({ kind: "offline" });
  });

  it("refuses a joined request when a denial arrives while it is pending", async () => {
    let respond: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    );
    const first = backgroundChapter("novel", "001", "en", "r").catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const joined = backgroundChapter("novel", "001", "en", "r").catch((e: unknown) => e);
    await getDenial().reportDenied();
    respond(Response.json(chapter));
    expect(await joined).toMatchObject({ kind: "denied" });
    expect(await first).toMatchObject({ kind: "denied" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fetches an untagged file afresh, refusing an answer that arrives once the account is denied", async () => {
    const asked = answering();
    await loadChapter("novel", "001", "en");
    await freshChapter("novel", "001", "en");
    expect(asked).toEqual(["001", "001"]);

    let respond: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    );
    const pending = freshChapter("novel", "002", "en").catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    await getDenial().reportDenied();
    respond(Response.json(chapter));
    expect(await pending).toMatchObject({ kind: "denied" });
  });

  it("refuses while the account is denied, without a request", async () => {
    const denial = new Denial(memoryDenialBackend({ generation: 1, denied: true }), null, () => true);
    setDenial(denial);
    await expect(backgroundChapter("novel", "001", "en", "r")).rejects.toMatchObject({ kind: "denied" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("quiet background requests", () => {
  beforeEach(() => {
    setAppHint(null);
  });

  it("don't report a failure to the connection state", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(backgroundChapter("novel", "001", "en", "r")).rejects.toMatchObject({ kind: "offline" });
    expect(getConnection()).toBe("online");
  });

  it("report it for a page load that joins the failed request", async () => {
    let fail: (error: Error) => void = () => undefined;
    fetchMock.mockReturnValue(
      new Promise<Response>((_resolve, reject) => {
        fail = reject;
      }),
    );
    const background = backgroundChapter("novel", "001", "en", "r").catch(() => undefined);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const page = loadChapter("novel", "001", "en", "r").catch((e: unknown) => e);
    fail(new TypeError("Failed to fetch"));
    expect(await page).toMatchObject({ kind: "offline" });
    await background;
    expect(getConnection()).toBe("offline");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("report it for a caller that asks to, such as a manual download", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(backgroundChapter("novel", "001", "en", "r", true)).rejects.toMatchObject({
      kind: "offline",
    });
    expect(getConnection()).toBe("offline");
  });
});

describe("reporting a quiet request's failure", () => {
  beforeEach(() => {
    setAppHint(null);
  });

  it("stops once the caller's cancel signal has aborted", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(backgroundChapter("novel", "001", "en", "r", cancelled.signal)).rejects.toMatchObject({
      kind: "offline",
    });
    expect(getConnection()).toBe("online");
    await expect(
      backgroundChapter("novel", "002", "en", "r", new AbortController().signal),
    ).rejects.toMatchObject({ kind: "offline" });
    expect(getConnection()).toBe("offline");
  });

  it("doesn't call the app offline for a body that failed for another reason", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      type: "basic",
      headers: new Headers(),
      text: () => Promise.reject(new RangeError("bad body")),
    });
    await expect(backgroundChapter("novel", "001", "en", "r", true)).rejects.toMatchObject({
      kind: "offline",
    });
    expect(getConnection()).toBe("online");
  });
});
