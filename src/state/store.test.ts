import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BATCH, type SyncState } from "@/shared/sync.ts";
import { APP_VERSION } from "@/src/lib/version.ts";
import { getConnection, observeReports, reportConnection } from "@/src/state/connection.ts";
import { Denial, getDenial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { memoryLocks } from "@/src/offline/locks.ts";
import { SyncStore, compact, compactOutbox, type StoreOptions } from "@/src/state/store.ts";

type Call = { method: string; path: string; body: unknown };

/** A fake server: records requests, answers mutations with `status`, and `GET /api/state` with `state`. */
function server(options: { status?: number; state?: SyncState; fail?: boolean } = {}) {
  const calls: Call[] = [];
  const state: SyncState = options.state ?? { settings: null, covers: [], current: [], read: [] };
  // The store always calls fetch with a path string and a JSON string body.
  const fetchImpl = vi.fn((path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    calls.push({ method, path, body: init?.body ? JSON.parse(init.body) : undefined });
    if (options.fail) return Promise.reject(new TypeError("offline"));
    if (method === "GET") return Promise.resolve(Response.json(state));
    return Promise.resolve(new Response(null, { status: options.status ?? 204 }));
  });
  return { calls, fetch: fetchImpl as unknown as typeof fetch };
}

/** Saved state of the owner's account with nothing in it, as a browser that synced as the owner has. */
const OWNER_COPY = JSON.stringify({
  v: 1,
  scope: "owner",
  snapshot: { settings: null, covers: [], current: [], read: [] },
  acked: [],
  outbox: [],
});

/**
 * A store for the owner against a Worker that names the owner's account on every response (unless a test's
 * response names another), with storage that starts as the owner's copy.
 */
function newStore(options: StoreOptions): SyncStore {
  const inner = options.fetch;
  return new SyncStore({
    ...options,
    storage: options.storage ?? memoryStorage(),
    ...(inner
      ? {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await inner(input, init);
            try {
              if (!response.headers.has("x-sync-scope")) response.headers.set("x-sync-scope", "owner");
            } catch {
              // Immutable headers (a redirect stand-in) carry no scope.
            }
            return response;
          },
        }
      : {}),
  });
}

function memoryStorage() {
  const data = new Map<string, string>([["novel-reader:sync", OWNER_COPY]]);
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

let ids = 0;
const newId = () => `mutation-${String(++ids)}`;
/** Runs lock tasks at once, so saves happen synchronously in tests. */
const withLock = <T>(_name: string, task: () => Promise<T>) => task();

beforeEach(() => {
  setDenial(new Denial(memoryDenialBackend()));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("SyncStore", () => {
  it("shows a change at once and sends it", async () => {
    const fake = server();
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    store.setCover("novel", "vol2");
    expect(store.getView().covers).toEqual({ novel: "vol2" });
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    });
    expect(fake.calls[0]).toMatchObject({ method: "PUT", path: "/api/state/novels/novel/cover" });
    expect(fake.calls[0]?.body).toMatchObject({ cover: "vol2" });
  });

  it("queues no change naming a slug, cover or chapter id that isn't valid", () => {
    const fake = server({ fail: true });
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    store.setCover("../novel", "vol2");
    store.setCover("novel", "vol 2");
    store.setCurrent("novel", "../001");
    store.autoMarkRead("novel", "a/b");
    store.setRead("novel", ["ok", "bad id"], "read");
    expect(store.getView().covers).toEqual({});
    expect(store.getView().current).toEqual({});
    expect(store.getView().read).toEqual({ novel: { ok: "read" } });
  });

  it("lays queued changes over the server state until the server accepts them", () => {
    const fake = server({ fail: true });
    const storage = memoryStorage();
    const store = newStore({ fetch: fake.fetch, storage, newId, withLock });
    store.setRead("novel", ["a", "b"], "read");
    store.setCurrent("novel", "b");
    expect(store.getView().read).toEqual({ novel: { a: "read", b: "read" } });

    // A reload while offline keeps the queued changes.
    const reloaded = newStore({ fetch: fake.fetch, storage, newId, withLock });
    expect(reloaded.getView().read).toEqual({ novel: { a: "read", b: "read" } });
    expect(reloaded.getView().current).toEqual({ novel: "b" });
  });

  it("replaces the server view once the outbox is empty", async () => {
    const state: SyncState = {
      settings: { value: { lang: "ja", theme: "dark", font: "sans", size: 20, leading: "2" }, updatedAt: 5 },
      covers: [],
      current: [{ slug: "novel", chapter: "c", updatedAt: 9 }],
      read: [{ slug: "novel", id: "c", state: "read", updatedAt: 9 }],
    };
    const fake = server({ state });
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    await store.sync();
    expect(store.getView().settings.lang).toBe("ja");
    expect(store.getView().current).toEqual({ novel: "c" });
    expect(store.getView().read).toEqual({ novel: { c: "read" } });
  });

  it("shows unsent settings changes combined and sends each one", async () => {
    const offline = server({ fail: true });
    const storage = memoryStorage();
    const store = newStore({ fetch: offline.fetch, storage, newId, withLock });
    store.setSettings({ size: 20 });
    store.setSettings({ theme: "sepia" });
    expect(store.getView().settings).toMatchObject({ size: 20, theme: "sepia" });

    const online = server();
    const reloaded = newStore({ fetch: online.fetch, storage, newId, withLock });
    await reloaded.sync();
    expect(online.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toMatchObject([
      { patch: { size: 20 } },
      { patch: { theme: "sepia" } },
    ]);
  });

  it("drops a change the server rejects as malformed and keeps going", async () => {
    const fake = server({ status: 422 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    });
    expect(store.getView().covers).toEqual({});
    warn.mockRestore();
  });

  it("keeps a change after a server error and retries later", async () => {
    vi.useFakeTimers();
    let status = 503;
    const calls: string[] = [];
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init?.method ?? "GET");
      if ((init?.method ?? "GET") === "GET")
        return Promise.resolve(Response.json({ settings: null, covers: [], current: [], read: [] }));
      return Promise.resolve(new Response(null, { status }));
    }) as typeof fetch;
    const store = newStore({ fetch: fetchImpl, storage: null, newId, withLock });
    store.setCurrent("novel", "a");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["PUT"]);
    expect(store.getView().current).toEqual({ novel: "a" });
    status = 204;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual(["PUT", "PUT", "GET"]);
  });

  it("splits large read-mark changes into batches", () => {
    const fake = server({ fail: true });
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    const chapters = Array.from({ length: MAX_BATCH + 3 }, (_, i) => `c${String(i)}`);
    store.setRead("novel", chapters, "read");
    expect(Object.keys(store.getView().read.novel ?? {})).toHaveLength(MAX_BATCH + 3);
  });

  it("does not mark a chapter read automatically after it was marked unread by hand", () => {
    const fake = server({ fail: true });
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    store.setRead("novel", ["a"], "read");
    store.setRead("novel", ["a"], "unread");
    store.autoMarkRead("novel", "a");
    expect(store.getView().read.novel?.a).toBe("unread");
    store.autoMarkRead("novel", "b");
    expect(store.getView().read.novel?.b).toBe("read");
  });

  it("keeps changes from two tabs sharing one saved state", () => {
    const fake = server({ fail: true });
    const storage = memoryStorage();
    const tabA = newStore({ fetch: fake.fetch, storage, newId, withLock });
    const tabB = newStore({ fetch: fake.fetch, storage, newId, withLock });
    tabA.setCurrent("novel", "b");
    tabB.setRead("novel", ["a"], "read");
    const reloaded = newStore({ fetch: fake.fetch, storage, newId, withLock });
    expect(reloaded.getView().current).toEqual({ novel: "b" });
    expect(reloaded.getView().read).toEqual({ novel: { a: "read" } });
  });

  it("keeps an accepted change visible until a fresh snapshot replaces it", async () => {
    const storage = memoryStorage();
    let pulls = 0;
    const fetchImpl = ((_path: string, init?: { method?: string }) => {
      if ((init?.method ?? "GET") !== "GET") return Promise.resolve(new Response(null, { status: 204 }));
      pulls += 1;
      return Promise.reject(new TypeError("offline"));
    }) as unknown as typeof fetch;
    const store = newStore({ fetch: fetchImpl, storage, newId, withLock });
    store.setCurrent("novel", "c");
    await vi.waitFor(() => {
      expect(pulls).toBe(1);
    });
    // The write was accepted but the pull failed; a reload still shows the change.
    const reloaded = newStore({ fetch: fetchImpl, storage: storage, newId, withLock });
    expect(reloaded.getView().current).toEqual({ novel: "c" });
  });

  it("sends settings changes as patches", async () => {
    const fake = server();
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    store.setSettings({ theme: "dark" });
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    });
    expect(fake.calls[0]).toMatchObject({ method: "PATCH", path: "/api/state/settings" });
    expect(fake.calls[0]?.body).toMatchObject({ patch: { theme: "dark" } });
  });

  it("sends a hand-made mark even when this device already shows that state", async () => {
    const fake = server();
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    store.setRead("novel", ["a"], "unread");
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "POST")).toBe(true);
    });
    expect(fake.calls.find((c) => c.method === "POST")?.body).toMatchObject({
      changes: [{ id: "a", state: "unread" }],
    });
  });

  it("keeps a change it can't save pending and saves and sends it once saving works", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shared = memoryStorage();
    let blocked = true;
    const flaky = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (blocked) throw new DOMException("full", "QuotaExceededError");
        shared.setItem(key, value);
      },
    };
    const fake = server();
    const store = newStore({ fetch: fake.fetch, storage: flaky, newId, withLock });
    store.setCurrent("novel", "d");
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getView().current).toEqual({ novel: "d" });
    expect(fake.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    blocked = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.calls.find((c) => c.method === "PUT")).toMatchObject({
      path: "/api/state/novels/novel/current",
    });
    warn.mockRestore();
  });
});

describe("SyncStore saving", () => {
  it("saves a pending change when storage recovers while still offline", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shared = memoryStorage();
    let blocked = true;
    const flaky = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (blocked) throw new DOMException("full", "QuotaExceededError");
        shared.setItem(key, value);
      },
    };
    const offline = server({ fail: true });
    const tabA = newStore({ fetch: offline.fetch, storage: flaky, newId, withLock });
    const tabB = newStore({ fetch: offline.fetch, storage: shared, newId, withLock });
    tabA.setCurrent("novel", "a1");
    tabB.setCover("novel", "vol2");
    await vi.advanceTimersByTimeAsync(0);
    blocked = false;
    // The retry saves the pending change even though sending still fails.
    await vi.advanceTimersByTimeAsync(2_000);
    const reloaded = newStore({ fetch: offline.fetch, storage: shared, newId, withLock });
    expect(reloaded.getView()).toMatchObject({ covers: { novel: "vol2" }, current: { novel: "a1" } });
    warn.mockRestore();
  });

  it("doesn't replay a snapshot it couldn't save over a newer one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shared = memoryStorage();
    let blocked = false;
    const flaky = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (blocked) throw new DOMException("full", "QuotaExceededError");
        shared.setItem(key, value);
      },
    };
    const older = server({
      state: {
        settings: null,
        covers: [],
        current: [{ slug: "novel", chapter: "a", updatedAt: 1 }],
        read: [],
      },
    });
    const tabA = newStore({ fetch: older.fetch, storage: flaky, newId, withLock });
    blocked = true;
    await tabA.sync();
    blocked = false;
    const newer = server({
      state: {
        settings: null,
        covers: [],
        current: [{ slug: "novel", chapter: "b", updatedAt: 2 }],
        read: [],
      },
    });
    const tabB = newStore({ fetch: newer.fetch, storage: shared, newId, withLock });
    await tabB.sync();
    // Tab A saves a later change; its unsaved snapshot must not replace tab B's newer one.
    tabA.setCover("novel", "vol2");
    const reloaded = newStore({ fetch: newer.fetch, storage: shared, newId, withLock });
    expect(reloaded.getView().current).toEqual({ novel: "b" });
    warn.mockRestore();
  });
});

describe("SyncStore failed writes while syncing", () => {
  function flakyStorage() {
    const shared = memoryStorage();
    const flags = { blocked: false };
    const storage = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (flags.blocked) throw new DOMException("full", "QuotaExceededError");
        shared.setItem(key, value);
      },
    };
    return { shared, flags, storage };
  }

  it("saves a pending change on wake while an earlier request is still in flight", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { shared, flags, storage } = flakyStorage();
    let release: (r: Response) => void = () => undefined;
    const stalled = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchImpl = (() => stalled) as unknown as typeof fetch;
    const store = newStore({ fetch: fetchImpl, storage, newId, withLock });
    const first = store.sync();
    flags.blocked = true;
    store.setCurrent("novel", "a1");
    await Promise.resolve();
    flags.blocked = false;
    await store.sync();
    const reloaded = newStore({ fetch: fetchImpl, storage: shared, newId, withLock });
    expect(reloaded.getView().current).toEqual({ novel: "a1" });
    release(new Response(null, { status: 503 }));
    await first;
    warn.mockRestore();
  });

  it("resends the same change when recording its acceptance fails", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { flags, storage } = flakyStorage();
    const bodies: unknown[] = [];
    let failNextRecord = true;
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET")
        return Promise.resolve(Response.json({ settings: null, covers: [], current: [], read: [] }));
      bodies.push(JSON.parse(init?.body as string));
      if (failNextRecord) {
        failNextRecord = false;
        flags.blocked = true;
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as typeof fetch;
    const store = newStore({ fetch: fetchImpl, storage, newId, withLock });
    store.setCurrent("novel", "a");
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toHaveLength(1);
    flags.blocked = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(bodies).toHaveLength(2);
    expect((bodies[0] as { mutationId?: string }).mutationId).toMatch(/^mutation-\d+$/);
    expect((bodies[1] as { mutationId: string }).mutationId).toBe(
      (bodies[0] as { mutationId: string }).mutationId,
    );
    warn.mockRestore();
  });

  it("keeps the saved snapshot when a pulled one can't be saved, and saves the next pull", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { shared, flags, storage } = flakyStorage();
    let chapter = "a";
    const fetchImpl = (() => {
      const state = {
        settings: null,
        covers: [],
        current: [{ slug: "novel", chapter, updatedAt: 1 }],
        read: [],
      };
      return Promise.resolve(Response.json(state));
    }) as unknown as typeof fetch;
    const store = newStore({ fetch: fetchImpl, storage, newId, withLock });
    await store.sync();
    expect(store.getView().current).toEqual({ novel: "a" });
    chapter = "b";
    flags.blocked = true;
    await store.sync();
    const meanwhile = newStore({ fetch: fetchImpl, storage: shared, newId, withLock });
    expect(meanwhile.getView().current).toEqual({ novel: "a" });
    // The retry fetches again rather than saving the earlier response.
    chapter = "c";
    flags.blocked = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(newStore({ fetch: fetchImpl, storage: shared, newId, withLock }).getView().current).toEqual({
      novel: "c",
    });
    warn.mockRestore();
  });
});

describe("SyncStore expiry", () => {
  it("drops a change older than 30 days instead of sending it", async () => {
    const storage = memoryStorage();
    const offline = server({ fail: true });
    const old = newStore({ fetch: offline.fetch, storage, newId, withLock });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    old.setCover("novel", "vol9");
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const online = server();
    const store = newStore({ fetch: online.fetch, storage, newId, withLock });
    await store.sync();
    expect(online.calls.map((c) => c.method)).toEqual(["GET"]);
    expect(store.getView().covers).toEqual({});
    warn.mockRestore();
  });
});

describe("compact", () => {
  it("reduces accepted changes to their combined effect", () => {
    const result = compact([
      { kind: "settings", id: "s1", patch: { theme: "dark" } },
      { kind: "cover", id: "c1", slug: "novel", cover: "vol1" },
      { kind: "read", id: "r1", slug: "novel", changes: [{ id: "a", state: "read" }] },
      { kind: "settings", id: "s2", patch: { size: 20 } },
      { kind: "cover", id: "c2", slug: "novel", cover: "vol2" },
      {
        kind: "read",
        id: "r2",
        slug: "novel",
        changes: [
          { id: "a", state: "unread" },
          { id: "b", state: "read" },
        ],
      },
    ]);
    expect(result).toEqual([
      { kind: "settings", id: "s2", patch: { theme: "dark", size: 20 } },
      { kind: "cover", id: "c2", slug: "novel", cover: "vol2" },
      {
        kind: "read",
        id: "r2",
        slug: "novel",
        changes: [
          { id: "a", state: "unread" },
          { id: "b", state: "read" },
        ],
      },
    ]);
  });
});

describe("compactOutbox", () => {
  const marks = (from: number, to: number, state: "read" | "unread") =>
    Array.from({ length: to - from }, (_, i) => ({ id: `c${String(from + i)}`, state }));

  it("splits a novel's combined read marks into batches the state API accepts", () => {
    const result = compactOutbox([
      { kind: "read", id: "r1", slug: "novel", changes: marks(0, 400, "read") },
      { kind: "settings", id: "s1", patch: { theme: "dark" } },
      { kind: "read", id: "r2", slug: "novel", changes: marks(400, 800, "read") },
      { kind: "read", id: "r3", slug: "novel", changes: marks(0, 1, "unread") },
      { kind: "read", id: "o1", slug: "other", changes: marks(0, 2, "read") },
    ]);
    const reads = result.filter((m) => m.kind === "read");
    expect(reads.map((m) => [m.slug, m.changes.length])).toEqual([
      ["novel", 500],
      ["novel", 300],
      ["other", 2],
    ]);
    const novel = new Map(
      reads.filter((m) => m.slug === "novel").flatMap((m) => m.changes.map((c) => [c.id, c.state])),
    );
    expect(novel.size).toBe(800);
    expect(novel.get("c0")).toBe("unread");
    expect(novel.get("c799")).toBe("read");
    expect(result).toContainEqual({ kind: "settings", id: "s1", patch: { theme: "dark" } });
  });

  it("leaves batches within the limit as compact makes them", () => {
    const outbox = [
      { kind: "read" as const, id: "r1", slug: "novel", changes: marks(0, 3, "read") },
      { kind: "read" as const, id: "r2", slug: "novel", changes: marks(1, 2, "unread") },
    ];
    expect(compactOutbox(outbox)).toEqual(compact(outbox));
  });
});

describe("SyncStore sign-in and network failures", () => {
  const opaqueRedirect = () =>
    ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers() }) as unknown as Response;

  it("asks for manual redirects and reports a sign-in redirect as an expired session, keeping the change", async () => {
    reportConnection("online");
    const init: (RequestInit | undefined)[] = [];
    const fetchImpl = vi.fn((_path: string, options?: RequestInit) => {
      init.push(options);
      return Promise.resolve(opaqueRedirect());
    });
    const storage = memoryStorage();
    const store = newStore({ fetch: fetchImpl as unknown as typeof fetch, storage, newId, withLock });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(getConnection()).toBe("session");
    });
    expect(init[0]).toMatchObject({ redirect: "manual", credentials: "same-origin" });
    // The change is still queued for when the session is renewed.
    const saved = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox?: unknown[] };
    expect(saved.outbox).toHaveLength(1);
    expect(store.getView().covers).toEqual({ novel: "vol2" });
  });

  it("marks pushes and pulls as AJAX, and drains the kept outbox at once on wake after a renewal", async () => {
    reportConnection("online");
    vi.useFakeTimers();
    const state = { expired: true };
    const calls: { method: string; headers: unknown }[] = [];
    const fetchImpl = vi.fn((_path: string, options?: RequestInit) => {
      calls.push({ method: options?.method ?? "GET", headers: options?.headers });
      if (state.expired) return Promise.resolve(Response.json({ error: "unauthenticated" }, { status: 401 }));
      if ((options?.method ?? "GET") === "GET")
        return Promise.resolve(Response.json({ settings: null, covers: [], current: [], read: [] }));
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const storage = memoryStorage();
    const store = newStore({ fetch: fetchImpl as unknown as typeof fetch, storage, newId, withLock });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(getConnection()).toBe("session");
    });
    expect(calls).toHaveLength(1);
    // The session is renewed; the next retry is still a while off, and wake doesn't wait for it.
    state.expired = false;
    await store.wake();
    expect(calls.map((c) => c.method)).toEqual(["PUT", "PUT", "GET"]);
    for (const call of calls) expect(call.headers).toMatchObject({ "x-requested-with": "XMLHttpRequest" });
    const saved = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox?: unknown[] };
    expect(saved.outbox).toHaveLength(0);
    expect(getConnection()).toBe("online");
  });

  it("reports an authenticated answer for an accepted push, not for a 503", async () => {
    const reports: string[] = [];
    const stop = observeReports((reported) => {
      reports.push(reported);
    });
    const fake = server({ status: 503 });
    const store = newStore({ fetch: fake.fetch, storage: null, newId, withLock });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(fake.calls).toHaveLength(1);
    });
    await Promise.resolve();
    expect(reports).not.toContain("authenticated");
    const ok = server();
    const fresh = newStore({ fetch: ok.fetch, storage: null, newId, withLock });
    fresh.setCover("novel", "vol3");
    await vi.waitFor(() => {
      expect(reports).toContain("authenticated");
    });
    stop();
  });

  it("records the Worker's 403 as a denial and reports a pull's TypeError as offline", async () => {
    reportConnection("online");
    const forbidden = vi.fn(() => Promise.resolve(Response.json({ error: "forbidden" }, { status: 403 })));
    await newStore({
      fetch: forbidden,
      storage: null,
      newId,
      withLock,
    }).sync();
    expect(getDenial().isDenied()).toBe(true);
    setDenial(new Denial(memoryDenialBackend()));

    const fake = server({ fail: true });
    await newStore({ fetch: fake.fetch, storage: null, newId, withLock }).sync();
    expect(getConnection()).toBe("offline");

    const ok = server();
    await newStore({ fetch: ok.fetch, storage: null, newId, withLock }).sync();
    expect(getConnection()).toBe("online");
  });
});

describe("stalled connections", () => {
  it("retries a push whose response was lost with the same mutation id, which the server applies once", async () => {
    const applied = new Set<string>();
    const sent: string[] = [];
    let first = true;
    const fetchImpl = vi.fn((_path: string, init?: { method?: string; body?: string }) => {
      if ((init?.method ?? "GET") === "GET")
        return Promise.resolve(Response.json({ settings: null, covers: [], current: [], read: [] }));
      const id = (JSON.parse(init?.body ?? "{}") as { mutationId: string }).mutationId;
      sent.push(id);
      // The server commits the change and its id together and answers a repeat with success.
      applied.add(id);
      if (first) {
        first = false;
        // The response never arrives.
        return new Promise<Response>(() => undefined);
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const storage = memoryStorage();
    const store = newStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      timeoutMs: 30,
    });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(getConnection()).toBe("offline");
    });
    // The change is still queued, under the same id.
    const queued = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox: { id: string }[] };
    expect(queued.outbox.map((m) => m.id)).toEqual([sent[0]]);

    await store.sync();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(applied.size).toBe(1);
    const saved = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox: unknown[] };
    expect(saved.outbox).toEqual([]);
    expect(getConnection()).toBe("online");
  });

  it("retries a pull whose body stalls", async () => {
    const state: SyncState = {
      settings: null,
      covers: [{ slug: "novel", cover: "vol3", updatedAt: 1 }],
      current: [],
      read: [],
    };
    let first = true;
    const fetchImpl = vi.fn(() => {
      if (!first) return Promise.resolve(Response.json(state));
      first = false;
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
            },
          }),
          { status: 200 },
        ),
      );
    });
    const store = newStore({
      fetch: fetchImpl,
      storage: null,
      newId,
      withLock,
      timeoutMs: 30,
    });
    await store.sync();
    expect(store.getView().covers).toEqual({});
    expect(getConnection()).toBe("offline");
    await store.sync();
    expect(store.getView().covers).toEqual({ novel: "vol3" });
  });
  it("gives up on a 403 whose body stalls at the deadline, releasing the send lock, and retries the same id", async () => {
    const locks = memoryLocks();
    const sent: string[] = [];
    let first = true;
    const fetchImpl = vi.fn((_path: string, init?: { method?: string; body?: string }) => {
      if ((init?.method ?? "GET") === "GET")
        return Promise.resolve(Response.json({ settings: null, covers: [], current: [], read: [] }));
      sent.push((JSON.parse(init?.body ?? "{}") as { mutationId: string }).mutationId);
      if (!first) return Promise.resolve(new Response(null, { status: 204 }));
      first = false;
      // The headers arrive at once; the body that would say whether it is the owner denial never does.
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"error":'));
            },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
      );
    });
    const storage = memoryStorage();
    const store = newStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock: locks.request,
      timeoutMs: 30,
    });
    store.setCover("novel", "vol2");
    await store.sync();
    expect(sent).toHaveLength(1);
    expect(await locks.held()).toEqual([]);
    expect(getConnection()).toBe("offline");
    expect(getDenial().isDenied()).toBe(false);

    await store.sync();
    expect(sent).toEqual([sent[0], sent[0]]);
    const saved = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox: unknown[] };
    expect(saved.outbox).toEqual([]);
  });
});

describe("denied account", () => {
  it("sends and pulls nothing while denied, keeping the outbox, and syncs once the flag clears", async () => {
    await getDenial().reportDenied();
    const fake = server();
    const storage = memoryStorage();
    const store = newStore({ fetch: fake.fetch, storage, newId, withLock });
    store.setCover("novel", "vol2");
    await store.sync();
    expect(fake.calls).toEqual([]);
    const saved = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox: unknown[] };
    expect(saved.outbox).toHaveLength(1);

    await getDenial().confirmAuthorised(getDenial().stamp());
    await store.sync();
    expect(fake.calls.map((c) => c.method)).toEqual(["PUT", "GET"]);
  });

  it("stops a drain at the next request once a denial comes in, keeping the rest queued", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (_path: string, init?: { method?: string }) => {
      calls.push(init?.method ?? "GET");
      // Another tab records a denial while the first change is being sent.
      if (calls.length === 1) await getDenial().reportDenied();
      return new Response(null, { status: 204 });
    });
    const storage = memoryStorage();
    const store = newStore({ fetch: fetchImpl as unknown as typeof fetch, storage, newId, withLock });
    store.setCover("novel", "vol2");
    store.setCurrent("novel", "c1");
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await store.sync();
    expect(calls).toEqual(["PUT"]);
    const saved = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox: unknown[] };
    expect(saved.outbox).toHaveLength(1);
  });

  it("doesn't take sync's cross-origin 403 for a denial, and keeps the change queued", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(Response.json({ error: "cross_origin" }, { status: 403 })));
    const storage = memoryStorage();
    const store = newStore({ fetch: fetchImpl, storage, newId, withLock });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalled();
    });
    await store.sync();
    expect(getDenial().isDenied()).toBe(false);
    const saved = JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox: unknown[] };
    expect(saved.outbox).toHaveLength(1);
  });
});

describe("one account per browser", () => {
  const MIRA = "p-0123456789abcdef0123456789abcdef";
  const emptyState: SyncState = { settings: null, covers: [], current: [], read: [] };

  /** A Worker signed in as `signedIn.scope`: refuses another scope with 409 naming it, stores covers per scope. */
  function worker(signedIn: { scope: string }) {
    const covers = new Map<string, Map<string, string>>();
    const fetchImpl = vi.fn((path: string, init?: RequestInit) => {
      const headers = { "x-sync-scope": signedIn.scope };
      if (new Headers(init?.headers).get("x-sync-scope") !== signedIn.scope)
        return Promise.resolve(Response.json({ error: "scope_mismatch" }, { status: 409, headers }));
      const mine = covers.get(signedIn.scope) ?? new Map<string, string>();
      covers.set(signedIn.scope, mine);
      if ((init?.method ?? "GET") === "GET")
        return Promise.resolve(
          Response.json(
            { ...emptyState, covers: [...mine].map(([slug, cover]) => ({ slug, cover, updatedAt: 1 })) },
            { headers },
          ),
        );
      const slug = /novels\/([^/]+)\/cover$/.exec(path)?.[1] ?? "";
      mine.set(slug, (JSON.parse(init?.body as string) as { cover: string }).cover);
      return Promise.resolve(new Response(null, { status: 204, headers }));
    });
    return { fetch: fetchImpl as unknown as typeof fetch, covers };
  }

  const saved = (storage: { getItem: (key: string) => string | null }) =>
    JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { scope?: string | null; outbox: unknown[] };

  it("starts over for another account, never applying the previous account's queued change to it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = memoryStorage();
    const signedIn = { scope: "owner" };
    const fake = worker(signedIn);
    let online = false;
    const offlineTries = vi.fn();
    const fetchImpl = ((path: string, init?: RequestInit) => {
      if (online) return fake.fetch(path, init);
      offlineTries();
      return Promise.reject(new TypeError("offline"));
    }) as typeof fetch;
    const store = new SyncStore({ fetch: fetchImpl, storage, newId, withLock });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(offlineTries).toHaveBeenCalled();
    });
    expect(saved(storage).outbox).toHaveLength(1);
    // Mira signs in on this browser.
    signedIn.scope = MIRA;
    online = true;
    await vi.waitFor(async () => {
      await store.sync();
      expect(saved(storage)).toMatchObject({ scope: MIRA, outbox: [] });
    });
    expect(fake.covers.get(MIRA)?.get("novel")).toBeUndefined();
    expect(store.getView().covers).toEqual({});
    vi.mocked(console.warn).mockRestore();
  });

  it("adopts the first account named on a browser with nothing saved, keeping what was done meanwhile", async () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
    const fake = worker({ scope: MIRA });
    const store = new SyncStore({ fetch: fake.fetch, storage, newId, withLock });
    store.setCover("novel", "vol3");
    await vi.waitFor(() => {
      expect(saved(storage)).toMatchObject({
        scope: MIRA,
        outbox: [],
        acked: [],
        snapshot: { covers: [{ slug: "novel", cover: "vol3" }] },
      });
    });
    expect(fake.covers.get(MIRA)?.get("novel")).toBe("vol3");
  });

  it("doesn't queue a change on a copy another tab switched to another account before this tab heard of it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = memoryStorage();
    let otherTabSwitches = false;
    const store = new SyncStore({
      // Mira's Worker, so the sync after the discarded change settles instead of retrying.
      fetch: worker({ scope: MIRA }).fetch,
      storage,
      newId,
      // Another tab held the state lock and switched the copy to Mira; this tab's storage event hasn't run
      // yet when it gets the lock.
      withLock: (name, task) => {
        if (otherTabSwitches) {
          otherTabSwitches = false;
          storage.setItem(
            "novel-reader:sync",
            JSON.stringify({ v: 1, scope: MIRA, snapshot: emptyState, acked: [], outbox: [] }),
          );
        }
        return withLock(name, task);
      },
    });
    otherTabSwitches = true;
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect((store as unknown as { pending: unknown[] }).pending).toEqual([]);
    });
    expect(saved(storage)).toMatchObject({ scope: MIRA, outbox: [] });
    vi.mocked(console.warn).mockRestore();
  });

  it("keeps state saved before accounts were named as the owner's", async () => {
    const storage = memoryStorage();
    storage.setItem(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: { ...emptyState, covers: [{ slug: "novel", cover: "vol1", updatedAt: 1 }] },
        acked: [],
        outbox: [{ kind: "cover", id: "c1", slug: "other", cover: "vol4" }],
      }),
    );
    const fake = worker({ scope: "owner" });
    const store = new SyncStore({ fetch: fake.fetch, storage, newId, withLock });
    expect(store.getView().covers).toEqual({ novel: "vol1", other: "vol4" });
    await store.sync();
    expect(fake.covers.get("owner")?.get("other")).toBe("vol4");
  });

  it("drops this tab's unsaved changes when another tab switched the copy to another account", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shared = memoryStorage();
    let full = false;
    const storage = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (full) throw new Error("quota");
        shared.setItem(key, value);
      },
    };
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
    });
    // A change this tab couldn't save yet.
    full = true;
    store.setCover("novel", "vol2");
    expect(store.getView().covers).toEqual({ novel: "vol2" });
    // Another tab switches the copy to Mira.
    shared.setItem(
      "novel-reader:sync",
      JSON.stringify({ v: 1, scope: MIRA, snapshot: emptyState, acked: [], outbox: [] }),
    );
    store.refresh();
    expect(store.getView().covers).toEqual({});
    full = false;
    expect((store as unknown as { pending: unknown[] }).pending).toEqual([]);
    vi.mocked(console.warn).mockRestore();
  });
});

describe("app version", () => {
  it("names the app version on every state request", async () => {
    const seen: (string | null)[] = [];
    const store = newStore({
      fetch: ((_path: string, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("x-client-version"));
        return Promise.resolve(
          init?.method
            ? new Response(null, { status: 204 })
            : Response.json((JSON.parse(OWNER_COPY) as { snapshot: SyncState }).snapshot),
        );
      }) as typeof fetch,
      newId,
      withLock,
    });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(seen).toHaveLength(2);
    });
    expect(seen).toEqual([APP_VERSION, APP_VERSION]);
  });

  it("asks for the current build when refused as too old, keeping the change queued", async () => {
    const storage = memoryStorage();
    const onUpdateRequired = vi.fn();
    let current = false;
    const store = newStore({
      fetch: ((_path: string, init?: RequestInit) => {
        if (!current) return Promise.resolve(Response.json({ error: "update_required" }, { status: 426 }));
        return Promise.resolve(
          init?.method ? new Response(null, { status: 204 }) : Response.json(emptySnapshot),
        );
      }) as typeof fetch,
      storage,
      newId,
      withLock,
      onUpdateRequired,
    });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(onUpdateRequired).toHaveBeenCalled();
    });
    expect(outboxOf(storage)).toHaveLength(1);
    expect(store.getView().covers).toEqual({ novel: "vol2" });
    // The current build sends the queued change.
    current = true;
    await store.sync();
    expect(outboxOf(storage)).toEqual([]);
  });

  it("doesn't ask for a reload while a change exists only in this page", async () => {
    const shared = memoryStorage();
    let full = true;
    const storage = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (full) throw new Error("quota");
        shared.setItem(key, value);
      },
    };
    const onUpdateRequired = vi.fn();
    let refusals = 0;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = newStore({
      fetch: ((_path: string, init?: RequestInit) => {
        if (refusals < 2) {
          refusals += 1;
          return Promise.resolve(Response.json({ error: "update_required" }, { status: 426 }));
        }
        return Promise.resolve(
          init?.method ? new Response(null, { status: 204 }) : Response.json(emptySnapshot),
        );
      }) as typeof fetch,
      storage,
      newId,
      withLock,
      onUpdateRequired,
    });
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(refusals).toBe(1);
    });
    expect(onUpdateRequired).not.toHaveBeenCalled();
    // Once the change is saved, the next refusal asks for the current build.
    full = false;
    await store.sync();
    expect(onUpdateRequired).toHaveBeenCalledTimes(1);
    expect(outboxOf(shared)).toHaveLength(1);
    await store.sync();
    expect(outboxOf(shared)).toEqual([]);
    vi.mocked(console.warn).mockRestore();
  });
});

describe("app version without storage", () => {
  const refusing = (() =>
    Promise.resolve(Response.json({ error: "update_required" }, { status: 426 }))) as typeof fetch;

  it("asks for the current build when nothing is queued", async () => {
    const onUpdateRequired = vi.fn();
    const store = new SyncStore({ fetch: refusing, storage: null, newId, withLock, onUpdateRequired });
    await store.sync();
    expect(onUpdateRequired).toHaveBeenCalledTimes(1);
  });

  it("doesn't, while a change is queued only in memory", async () => {
    const onUpdateRequired = vi.fn();
    const store = new SyncStore({ fetch: refusing, storage: null, newId, withLock, onUpdateRequired });
    store.setCover("novel", "vol2");
    await store.sync();
    expect(onUpdateRequired).not.toHaveBeenCalled();
  });
});

const emptySnapshot: SyncState = { settings: null, covers: [], current: [], read: [] };
const outboxOf = (storage: { getItem: (key: string) => string | null }) =>
  (JSON.parse(storage.getItem("novel-reader:sync") ?? "{}") as { outbox: unknown[] }).outbox;
