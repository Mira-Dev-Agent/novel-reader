import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BATCH, type SyncState } from "@/shared/sync.ts";
import { getConnection, observeReports, reportConnection } from "@/src/state/connection.ts";
import { Denial, getDenial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { memoryLocks } from "@/src/offline/locks.ts";
import { SyncStore, compact, type Identity, type StoreOptions } from "@/src/state/store.ts";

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

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

/** The account named by the shared saved scope record, or null when none is saved. */
function scopeIn(storage: { getItem: (key: string) => string | null }): string | null {
  const raw = storage.getItem("novel-reader:sync-scope");
  if (!raw) return null;
  try {
    return (JSON.parse(raw) as { scope: string }).scope;
  } catch {
    // A bare scope id, as another tab of an earlier version writes it.
    return raw;
  }
}

let ids = 0;
/**
 * Store options for a signed-in owner against a Worker that names the owner scope: the account check answers
 * at once, and every response from the test's fake carries the owner's scope header.
 */
function owned(options: StoreOptions): StoreOptions {
  const inner = options.fetch;
  return {
    identify: () => Promise.resolve("owner"),
    ...options,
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
  };
}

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
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
    store.setCover("novel", "vol2");
    expect(store.getView().covers).toEqual({ novel: "vol2" });
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    });
    expect(fake.calls[0]).toMatchObject({ method: "PUT", path: "/api/state/novels/novel/cover" });
    expect(fake.calls[0]?.body).toMatchObject({ cover: "vol2" });
  });

  it("lays queued changes over the server state until the server accepts them", async () => {
    const fake = server({ fail: true });
    const storage = memoryStorage();
    const store = new SyncStore(owned({ fetch: fake.fetch, storage, newId, withLock }));
    await store.ready();
    store.setRead("novel", ["a", "b"], "read");
    store.setCurrent("novel", "b");
    expect(store.getView().read).toEqual({ novel: { a: "read", b: "read" } });

    // A reload while offline keeps the queued changes.
    const reloaded = new SyncStore(owned({ fetch: fake.fetch, storage, newId, withLock }));
    await reloaded.ready();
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
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
    await store.sync();
    expect(store.getView().settings.lang).toBe("ja");
    expect(store.getView().current).toEqual({ novel: "c" });
    expect(store.getView().read).toEqual({ novel: { c: "read" } });
  });

  it("shows unsent settings changes combined and sends each one", async () => {
    const offline = server({ fail: true });
    const storage = memoryStorage();
    const store = new SyncStore(owned({ fetch: offline.fetch, storage, newId, withLock }));
    await store.ready();
    store.setSettings({ size: 20 });
    store.setSettings({ theme: "sepia" });
    expect(store.getView().settings).toMatchObject({ size: 20, theme: "sepia" });

    const online = server();
    const reloaded = new SyncStore(owned({ fetch: online.fetch, storage, newId, withLock }));
    await reloaded.ready();
    await reloaded.sync();
    expect(online.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toMatchObject([
      { patch: { size: 20 } },
      { patch: { theme: "sepia" } },
    ]);
  });

  it("drops a change the server rejects as malformed and keeps going", async () => {
    const fake = server({ status: 422 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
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
    const store = new SyncStore(owned({ fetch: fetchImpl, storage: null, newId, withLock }));
    await store.ready();
    store.setCurrent("novel", "a");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["PUT"]);
    expect(store.getView().current).toEqual({ novel: "a" });
    status = 204;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual(["PUT", "PUT", "GET"]);
  });

  it("splits large read-mark changes into batches", async () => {
    const fake = server({ fail: true });
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
    const chapters = Array.from({ length: MAX_BATCH + 3 }, (_, i) => `c${String(i)}`);
    store.setRead("novel", chapters, "read");
    expect(Object.keys(store.getView().read.novel ?? {})).toHaveLength(MAX_BATCH + 3);
  });

  it("does not mark a chapter read automatically after it was marked unread by hand", async () => {
    const fake = server({ fail: true });
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
    store.setRead("novel", ["a"], "read");
    store.setRead("novel", ["a"], "unread");
    store.autoMarkRead("novel", "a");
    expect(store.getView().read.novel?.a).toBe("unread");
    store.autoMarkRead("novel", "b");
    expect(store.getView().read.novel?.b).toBe("read");
  });

  it("keeps changes from two tabs sharing one saved state", async () => {
    const fake = server({ fail: true });
    const storage = memoryStorage();
    const tabA = new SyncStore(owned({ fetch: fake.fetch, storage, newId, withLock }));
    await tabA.ready();
    const tabB = new SyncStore(owned({ fetch: fake.fetch, storage, newId, withLock }));
    await tabB.ready();
    tabA.setCurrent("novel", "b");
    tabB.setRead("novel", ["a"], "read");
    const reloaded = new SyncStore(owned({ fetch: fake.fetch, storage, newId, withLock }));
    await reloaded.ready();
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
    const store = new SyncStore(owned({ fetch: fetchImpl, storage, newId, withLock }));
    await store.ready();
    store.setCurrent("novel", "c");
    await vi.waitFor(() => {
      expect(pulls).toBe(1);
    });
    // The write was accepted but the pull failed; a reload still shows the change.
    const reloaded = new SyncStore(owned({ fetch: fetchImpl, storage: storage, newId, withLock }));
    await reloaded.ready();
    expect(reloaded.getView().current).toEqual({ novel: "c" });
  });

  it("sends settings changes as patches", async () => {
    const fake = server();
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
    store.setSettings({ theme: "dark" });
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    });
    expect(fake.calls[0]).toMatchObject({ method: "PATCH", path: "/api/state/settings" });
    expect(fake.calls[0]?.body).toMatchObject({ patch: { theme: "dark" } });
  });

  it("sends a hand-made mark even when this device already shows that state", async () => {
    const fake = server();
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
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
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: flaky, newId, withLock }));
    await store.ready();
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
    const tabA = new SyncStore(owned({ fetch: offline.fetch, storage: flaky, newId, withLock }));
    await tabA.ready();
    const tabB = new SyncStore(owned({ fetch: offline.fetch, storage: shared, newId, withLock }));
    await tabB.ready();
    tabA.setCurrent("novel", "a1");
    tabB.setCover("novel", "vol2");
    await vi.advanceTimersByTimeAsync(0);
    blocked = false;
    // A retry saves the pending change even though sending still fails. (Tab A also follows tab B's saved
    // account, whose extra sync attempt lengthens the retry delay.)
    await vi.advanceTimersByTimeAsync(10_000);
    const reloaded = new SyncStore(owned({ fetch: offline.fetch, storage: shared, newId, withLock }));
    await reloaded.ready();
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
    const tabA = new SyncStore(owned({ fetch: older.fetch, storage: flaky, newId, withLock }));
    await tabA.ready();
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
    const tabB = new SyncStore(owned({ fetch: newer.fetch, storage: shared, newId, withLock }));
    await tabB.ready();
    await tabB.sync();
    // Tab A saves a later change; its unsaved snapshot must not replace tab B's newer one.
    tabA.setCover("novel", "vol2");
    const reloaded = new SyncStore(owned({ fetch: newer.fetch, storage: shared, newId, withLock }));
    await reloaded.ready();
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
    const store = new SyncStore(owned({ fetch: fetchImpl, storage, newId, withLock }));
    await store.ready();
    const first = store.sync();
    flags.blocked = true;
    store.setCurrent("novel", "a1");
    await Promise.resolve();
    flags.blocked = false;
    await store.sync();
    const reloaded = new SyncStore(owned({ fetch: fetchImpl, storage: shared, newId, withLock }));
    await reloaded.ready();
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
    const store = new SyncStore(owned({ fetch: fetchImpl, storage, newId, withLock }));
    await store.ready();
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
    const store = new SyncStore(owned({ fetch: fetchImpl, storage, newId, withLock }));
    await store.ready();
    await store.sync();
    expect(store.getView().current).toEqual({ novel: "a" });
    chapter = "b";
    flags.blocked = true;
    await store.sync();
    const meanwhile = new SyncStore(owned({ fetch: fetchImpl, storage: shared, newId, withLock }));
    await meanwhile.ready();
    expect(meanwhile.getView().current).toEqual({ novel: "a" });
    // The retry fetches again rather than saving the earlier response.
    chapter = "c";
    flags.blocked = false;
    await vi.advanceTimersByTimeAsync(2_000);
    const after = new SyncStore(owned({ fetch: fetchImpl, storage: shared, newId, withLock }));
    await after.ready();
    expect(after.getView().current).toEqual({ novel: "c" });
    warn.mockRestore();
  });
});

describe("SyncStore expiry", () => {
  it("drops a change older than 30 days instead of sending it", async () => {
    const storage = memoryStorage();
    const offline = server({ fail: true });
    const old = new SyncStore(owned({ fetch: offline.fetch, storage, newId, withLock }));
    await old.ready();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    old.setCover("novel", "vol9");
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const online = server();
    const store = new SyncStore(owned({ fetch: online.fetch, storage, newId, withLock }));
    await store.ready();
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
    const store = new SyncStore(
      owned({ fetch: fetchImpl as unknown as typeof fetch, storage, newId, withLock }),
    );
    await store.ready();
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
    const store = new SyncStore(
      owned({ fetch: fetchImpl as unknown as typeof fetch, storage, newId, withLock }),
    );
    await store.ready();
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
    const store = new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock }));
    await store.ready();
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(fake.calls).toHaveLength(1);
    });
    await Promise.resolve();
    expect(reports).not.toContain("authenticated");
    const ok = server();
    const fresh = new SyncStore(owned({ fetch: ok.fetch, storage: null, newId, withLock }));
    await fresh.ready();
    fresh.setCover("novel", "vol3");
    await vi.waitFor(() => {
      expect(reports).toContain("authenticated");
    });
    stop();
  });

  it("records the Worker's 403 as a denial and reports a pull's TypeError as offline", async () => {
    reportConnection("online");
    const forbidden = vi.fn(() => Promise.resolve(Response.json({ error: "forbidden" }, { status: 403 })));
    await new SyncStore(
      owned({
        fetch: forbidden,
        storage: null,
        newId,
        withLock,
      }),
    ).sync();
    expect(getDenial().isDenied()).toBe(true);
    setDenial(new Denial(memoryDenialBackend()));

    const fake = server({ fail: true });
    await new SyncStore(owned({ fetch: fake.fetch, storage: null, newId, withLock })).sync();
    expect(getConnection()).toBe("offline");

    const ok = server();
    await new SyncStore(owned({ fetch: ok.fetch, storage: null, newId, withLock })).sync();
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
    const store = new SyncStore(
      owned({
        fetch: fetchImpl as unknown as typeof fetch,
        storage,
        newId,
        withLock,
        timeoutMs: 30,
      }),
    );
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
    const store = new SyncStore(
      owned({
        fetch: fetchImpl,
        storage: null,
        newId,
        withLock,
        timeoutMs: 30,
      }),
    );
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
    const store = new SyncStore(
      owned({
        fetch: fetchImpl as unknown as typeof fetch,
        storage,
        newId,
        withLock: locks.request,
        timeoutMs: 30,
      }),
    );
    await store.ready();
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
    const store = new SyncStore(owned({ fetch: fake.fetch, storage, newId, withLock }));
    await store.ready();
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
    const store = new SyncStore(
      owned({ fetch: fetchImpl as unknown as typeof fetch, storage, newId, withLock }),
    );
    await store.ready();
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
    const store = new SyncStore(owned({ fetch: fetchImpl, storage, newId, withLock }));
    await store.ready();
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

describe("per-account state", () => {
  const SCOPE = "x-sync-scope";
  const MIRA = "p-0123456789abcdef0123456789abcdef";
  const emptyState: SyncState = { settings: null, covers: [], current: [], read: [] };

  /** A Worker signed in as `signedIn`: refuses requests for another scope, and stores covers per scope. */
  function server(signedIn: { scope: string }) {
    const covers = new Map<string, Map<string, string>>();
    const calls: { method: string; scope: string | null }[] = [];
    const fetchImpl = vi.fn((path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const asked = new Headers(init?.headers).get(SCOPE);
      calls.push({ method, scope: asked });
      const headers = { [SCOPE]: signedIn.scope };
      if (asked !== signedIn.scope)
        return Promise.resolve(Response.json({ error: "scope_mismatch" }, { status: 409, headers }));
      const mine = covers.get(signedIn.scope) ?? new Map<string, string>();
      covers.set(signedIn.scope, mine);
      if (method === "GET") {
        const state = { ...emptyState, covers: [...mine].map(([slug, cover]) => ({ slug, cover })) };
        return Promise.resolve(Response.json(state, { headers }));
      }
      const slug = /novels\/([^/]+)\/cover$/.exec(path)?.[1] ?? "";
      mine.set(slug, (JSON.parse(init?.body as string) as { cover: string }).cover);
      return Promise.resolve(new Response(null, { status: 204, headers }));
    });
    return { fetch: fetchImpl as unknown as typeof fetch, calls, covers };
  }

  it("shows and saves nothing until the account is known, then saves early changes for that account", async () => {
    const storage = memoryStorage();
    storage.setItem(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: { ...emptyState, covers: [{ slug: "novel", cover: "vol1", updatedAt: 1 }] },
        acked: [],
        outbox: [],
      }),
    );
    let answer: (scope: string | null) => void = () => undefined;
    let asked = false;
    const identify = () =>
      new Promise<string | null>((resolve) => {
        asked = true;
        answer = resolve;
      });
    const mira = server({ scope: MIRA });
    const store = new SyncStore({ fetch: mira.fetch, storage, newId, withLock, identify });
    // The owner's saved cover isn't shown to whoever opened the page; an edit made meanwhile shows from memory.
    expect(store.getView().covers).toEqual({});
    store.setCover("other", "vol3");
    expect(store.getView().covers).toEqual({ other: "vol3" });
    const synced = store.sync();
    await vi.waitFor(() => {
      expect(asked).toBe(true);
    });
    answer(MIRA);
    await synced;
    await vi.waitFor(() => {
      expect(mira.covers.get(MIRA)?.get("other")).toBe("vol3");
    });
    // The early edit went to Mira's state; the owner's saved copy is untouched.
    expect(JSON.parse(storage.getItem("novel-reader:sync") ?? "{}")).toMatchObject({ outbox: [] });
    expect(scopeIn(storage)).toBe(MIRA);
    expect(mira.calls.every((c) => c.scope === MIRA)).toBe(true);
  });

  it("switches account on a scope refusal, keeping the other account's queued change for it", async () => {
    const storage = memoryStorage();
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    const store = new SyncStore({
      fetch: fake.fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve("owner"),
    });
    await store.ready();
    signedIn.scope = MIRA;
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(scopeIn(storage)).toBe(MIRA);
    });
    expect(fake.covers.get(MIRA)?.size ?? 0).toBe(0);
    expect(JSON.parse(storage.getItem("novel-reader:sync") ?? "{}")).toMatchObject({
      outbox: [{ cover: "vol2" }],
    });
    // The owner signs in again (a renewal asks for the account before sending): the kept change goes to the owner.
    signedIn.scope = "owner";
    (store as unknown as { identify: () => Promise<string> }).identify = () => Promise.resolve("owner");
    await store.wake();
    await store.sync();
    expect(fake.covers.get("owner")?.get("novel")).toBe("vol2");
  });

  it("after a renewal keeps new changes unbound until a response names the account", async () => {
    const storage = memoryStorage();
    let who: string | null = "owner";
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    store.setCover("novel", "vol1");
    await vi.waitFor(() => {
      expect(JSON.parse(storage.getItem("novel-reader:sync") ?? "{}")).toMatchObject({
        outbox: [{ cover: "vol1" }],
      });
    });
    // Mira's sign-in replaces the owner's; the account check can't answer yet.
    who = null;
    void store.wake();
    expect(store.getView().settled).toBe(false);
    store.setCover("other", "vol9");
    await Promise.resolve();
    await store.sync();
    // Not saved under the owner's key, and not shown with the owner's state.
    expect(JSON.parse(storage.getItem("novel-reader:sync") ?? "{}")).toMatchObject({
      outbox: [{ cover: "vol1" }],
    });
    expect(store.getView().covers).toEqual({ other: "vol9" });
    // Once the check names Mira, the change is bound to Mira's state.
    who = MIRA;
    signedIn.scope = MIRA;
    (store as unknown as { fetchImpl: typeof fetch }).fetchImpl = fake.fetch;
    // The next sync asks again within the same renewal.
    await store.sync();
    await vi.waitFor(() => {
      expect(fake.covers.get(MIRA)?.get("other")).toBe("vol9");
    });
    expect(fake.covers.get(MIRA)?.get("novel")).toBeUndefined();
  });

  it("after a renewal shows no earlier account's unsaved change, and stays unsettled while denial blocks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shared = memoryStorage();
    let full = false;
    const storage = {
      getItem: (key: string) => shared.getItem(key),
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
      identify: () => Promise.resolve({ failure: "offline" }),
    });
    await store.ready();
    full = true;
    store.setCover("novel", "vol1");
    await Promise.resolve();
    expect(store.getView().covers).toEqual({ novel: "vol1" });
    const blocked = new Denial(memoryDenialBackend({ generation: 1, denied: true }));
    await blocked.ready();
    setDenial(blocked);
    await store.wake();
    // The owner's unsaved change isn't shown to whoever renewed, and a blocked sync doesn't settle the account.
    expect(store.getView().settled).toBe(false);
    expect(store.getView().covers).toEqual({});
    warn.mockRestore();
  });

  it("neither saves nor acknowledges an answer that doesn't name the requested scope", async () => {
    const storage = memoryStorage();
    const fetchImpl = vi.fn((_path: string, init?: RequestInit) =>
      Promise.resolve(
        (init?.method ?? "GET") === "GET" ? Response.json(emptyState) : new Response(null, { status: 204 }),
      ),
    );
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve("owner"),
    });
    await store.ready();
    store.setCover("novel", "vol2");
    await store.sync();
    expect(JSON.parse(storage.getItem("novel-reader:sync") ?? "{}")).toMatchObject({
      outbox: [{ cover: "vol2" }],
    });
  });

  /** Delivers the storage event another tab's account switch raises. */
  const otherTab = (store: SyncStore) => {
    (store as unknown as { storageChanged: (key: string) => void }).storageChanged("novel-reader:sync-scope");
  };

  it("keeps the account unknown when the server answers the account check without naming it", async () => {
    const storage = memoryStorage();
    storage.setItem("novel-reader:sync-scope", MIRA);
    storage.setItem(
      `novel-reader:sync:${MIRA}`,
      JSON.stringify({
        v: 1,
        snapshot: { ...emptyState, covers: [{ slug: "novel", cover: "vol1", updatedAt: 1 }] },
        acked: [],
        outbox: [],
      }),
    );
    // The Worker is reachable but failing: the check and every request answer 503 without a scope.
    let failing = true;
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    const fetchImpl = (path: string, init?: RequestInit) =>
      failing ? Promise.resolve(new Response(null, { status: 503 })) : fake.fetch(path, init);
    let who: Identity = { failure: "online" };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    // Mira was the last account confirmed here, but nothing of hers is shown to whoever opened the page.
    expect(store.getView().settled).toBe(false);
    expect(store.getView().covers).toEqual({});
    store.setCover("other", "vol3");
    await store.sync();
    expect(storage.getItem(`novel-reader:sync:${MIRA}`)).not.toContain("vol3");
    expect(storage.getItem("novel-reader:sync")).toBeNull();
    // Once the server works and names the owner, the early change is bound to the owner.
    failing = false;
    who = "owner";
    await store.sync();
    await vi.waitFor(() => {
      expect(fake.covers.get("owner")?.get("other")).toBe("vol3");
    });
    expect(storage.getItem(`novel-reader:sync:${MIRA}`)).not.toContain("vol3");
  });

  it("falls back to the last confirmed account only when the check can't reach the server", async () => {
    const storage = memoryStorage();
    storage.setItem(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: { ...emptyState, covers: [{ slug: "novel", cover: "vol1", updatedAt: 1 }] },
        acked: [],
        outbox: [],
      }),
    );
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve({ failure: "offline" }),
    });
    await store.ready();
    expect(store.getView().settled).toBe(true);
    expect(store.getView().covers).toEqual({ novel: "vol1" });
  });

  it("ignores a late account check after another tab switched accounts", async () => {
    const storage = memoryStorage();
    let answer: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked === 1) answer = resolve;
        else resolve(MIRA);
      });
    const signedIn = { scope: MIRA };
    const fake = server(signedIn);
    const store = new SyncStore({ fetch: fake.fetch, storage, newId, withLock, identify });
    void store.sync();
    await vi.waitFor(() => {
      expect(asked).toBe(1);
    });
    // Another tab confirms Mira while this tab's check, sent while the owner was signed in, is in flight.
    storage.setItem("novel-reader:sync-scope", MIRA);
    otherTab(store);
    expect(store.getView().settled).toBe(true);
    // The owner's late answer doesn't switch every tab back.
    answer("owner");
    await Promise.resolve();
    await store.sync();
    expect(scopeIn(storage)).toBe(MIRA);
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(fake.covers.get(MIRA)?.get("novel")).toBe("vol2");
    });
    expect(storage.getItem("novel-reader:sync")).toBeNull();
  });

  it("ignores a late denial after another tab switched accounts", async () => {
    const storage = memoryStorage();
    let answer: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked === 1) answer = resolve;
        else resolve(MIRA);
      });
    const fake = server({ scope: MIRA });
    const store = new SyncStore({ fetch: fake.fetch, storage, newId, withLock, identify });
    void store.sync();
    await vi.waitFor(() => {
      expect(asked).toBe(1);
    });
    storage.setItem("novel-reader:sync-scope", MIRA);
    otherTab(store);
    // The earlier sign-in's refusal arrives late; it isn't counted against the account now signed in.
    answer({ failure: "denied" });
    await Promise.resolve();
    await store.sync();
    expect(getDenial().isBlocked()).toBe(false);
  });

  it("drops a change from a renewal that never named the account, so a later sync goes idle", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = memoryStorage();
    let who: Identity = "owner";
    let failing = false;
    const fake = server({ scope: "owner" });
    const fetchImpl = (path: string, init?: RequestInit) =>
      failing ? Promise.resolve(new Response(null, { status: 503 })) : fake.fetch(path, init);
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    // A renewal while the Worker fails: nothing names the account.
    who = { failure: "online" };
    failing = true;
    await store.wake();
    // Made while the account is unknown, then a second renewal starts before anything named it.
    store.setCover("novel", "vol9");
    await store.sync();
    who = "owner";
    failing = false;
    await store.wake();
    expect(store.getView().covers).toEqual({});
    expect(warn).toHaveBeenCalledWith("Dropped changes made before the signed-in account was known", [
      expect.objectContaining({ cover: "vol9" }),
    ]);
    // Successful syncs leave nothing to retry.
    const calls = fake.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fake.calls.length).toBe(calls);
    expect(fake.covers.get("owner")?.get("novel")).toBeUndefined();
    warn.mockRestore();
  });

  it("ignores an account check sent before a scope refusal named the signed-in account", async () => {
    const shared = memoryStorage();
    // Every account the store saves as current, in order.
    const scopes: string[] = [];
    const storage = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (key === "novel-reader:sync-scope") scopes.push((JSON.parse(value) as { scope: string }).scope);
        shared.setItem(key, value);
      },
    };
    // Two changes queued for the owner.
    const change = (id: string, slug: string) => ({ kind: "cover", id, at: Date.now(), slug, cover: "vol1" });
    shared.setItem(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: emptyState,
        acked: [],
        outbox: [change("q1", "a"), change("q2", "b")],
      }),
    );
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked <= 2) resolve({ failure: "offline" });
        else release = resolve;
      });
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let first = true;
    const fetchImpl = async (path: string, init?: RequestInit) => {
      // Answered for the account signed in when sent; the first answer is delivered only once released.
      const response = fake.fetch(path, init);
      if (first) {
        first = false;
        await gate;
      }
      return response;
    };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      identify,
    });
    await store.ready();
    // The first change is being sent (as the owner) when a second sync asks for the account, still as the owner.
    void store.sync();
    await vi.waitFor(() => {
      expect(first).toBe(false);
    });
    void store.sync();
    await vi.waitFor(() => {
      expect(asked).toBe(3);
    });
    // Mira signs in; the second change, sent after that check, is refused with 409 naming Mira.
    signedIn.scope = MIRA;
    open();
    await vi.waitFor(() => {
      expect(scopeIn(shared)).toBe(MIRA);
    });
    // The check sent before that answers "owner" late; it switches nothing back.
    release("owner");
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The first change's answer confirmed the owner, the refusal then Mira, and nothing switched back.
    expect(scopes).toEqual(["owner", MIRA]);
    expect(store.getView().settled).toBe(true);
    // The owner's second change stays queued for the owner.
    expect(shared.getItem("novel-reader:sync")).toContain("q2");
  });

  it("shows nothing saved while an unreadable denial record blocks the account check", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const backend = memoryDenialBackend();
    const unreadable = new Denial({ ...backend, getDenial: () => Promise.reject(new Error("unreadable")) });
    await unreadable.ready();
    setDenial(unreadable);
    expect(unreadable.isBlocked()).toBe(true);
    const storage = memoryStorage();
    storage.setItem(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: { ...emptyState, covers: [{ slug: "novel", cover: "vol1", updatedAt: 1 }] },
        acked: [],
        outbox: [],
      }),
    );
    const identify = vi.fn(() => Promise.resolve<Identity>("owner"));
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify,
    });
    await store.sync();
    expect(identify).not.toHaveBeenCalled();
    expect(store.getView().settled).toBe(false);
    expect(store.getView().covers).toEqual({});
    store.setCover("other", "vol2");
    await store.sync();
    expect(storage.getItem("novel-reader:sync")).not.toContain("vol2");
    vi.mocked(console.warn).mockRestore();
  });

  it("stops showing an account when another tab removes the saved scope", async () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
    data.set(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: { ...emptyState, covers: [{ slug: "novel", cover: "vol1", updatedAt: 1 }] },
        acked: [],
        outbox: [],
      }),
    );
    let who: Identity = MIRA;
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    expect(scopeIn(storage)).toBe(MIRA);
    // The key is removed elsewhere: the owner's saved state isn't shown in its place.
    who = { failure: "offline" };
    data.delete("novel-reader:sync-scope");
    otherTab(store);
    await Promise.resolve();
    expect(store.getView().settled).toBe(false);
    expect(store.getView().covers).toEqual({});
    // Mira is confirmed again: the removed scope is saved again, so a later offline start shows her state.
    who = MIRA;
    await store.sync();
    expect(store.getView().settled).toBe(true);
    expect(scopeIn(storage)).toBe(MIRA);
  });

  it("lets a newer account check confirm after an older pull's answer arrives first", async () => {
    const storage = memoryStorage();
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked <= 2) resolve({ failure: "offline" });
        else release = resolve;
      });
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let pulling = false;
    const fetchImpl = async (path: string, init?: RequestInit) => {
      // The pull is answered for the account signed in when it was sent, but delivered only once released.
      const response = fake.fetch(path, init);
      if ((init?.method ?? "GET") === "GET" && !pulling) {
        pulling = true;
        await gate;
      }
      return response;
    };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      identify,
    });
    await store.ready();
    void store.sync();
    await vi.waitFor(() => {
      expect(pulling).toBe(true);
    });
    // Mira signs in; a second sync's account check goes out after the owner's pull was sent.
    signedIn.scope = MIRA;
    void store.sync();
    await vi.waitFor(() => {
      expect(asked).toBe(3);
    });
    // The older pull answers first and names the owner; the newer check then names Mira.
    open();
    await vi.waitFor(() => {
      expect(scopeIn(storage)).toBe("owner");
    });
    release(MIRA);
    await vi.waitFor(() => {
      expect(scopeIn(storage)).toBe(MIRA);
    });
    store.setCover("other", "vol2");
    await vi.waitFor(() => {
      expect(fake.covers.get(MIRA)?.get("other")).toBe("vol2");
    });
    expect(storage.getItem("novel-reader:sync")).not.toContain("vol2");
  });

  it("ignores an account check sent before a later accepted push for the settled account", async () => {
    const shared = memoryStorage();
    const scopes: string[] = [];
    const storage = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (key === "novel-reader:sync-scope") scopes.push((JSON.parse(value) as { scope: string }).scope);
        shared.setItem(key, value);
      },
    };
    const change = (id: string, slug: string) => ({ kind: "cover", id, at: Date.now(), slug, cover: "vol1" });
    shared.setItem(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: emptyState,
        acked: [],
        outbox: [change("q1", "a"), change("q2", "b")],
      }),
    );
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked <= 2) resolve({ failure: "offline" });
        else release = resolve;
      });
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let first = true;
    const fetchImpl = async (path: string, init?: RequestInit) => {
      const response = fake.fetch(path, init);
      if (first) {
        first = false;
        await gate;
      }
      return response;
    };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      identify,
    });
    await store.ready();
    void store.sync();
    await vi.waitFor(() => {
      expect(first).toBe(false);
    });
    // A check goes out while Mira is briefly signed in; the owner signs back in before the second push.
    signedIn.scope = MIRA;
    void store.sync();
    await vi.waitFor(() => {
      expect(asked).toBe(3);
    });
    signedIn.scope = "owner";
    open();
    await vi.waitFor(() => {
      expect(fake.covers.get("owner")?.get("b")).toBe("vol1");
    });
    // Both pushes were accepted for the owner after the check was sent; its late answer switches nothing.
    release(MIRA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scopes).toEqual(["owner"]);
    expect(scopeIn(shared)).toBe("owner");
  });

  it("doesn't clear an expired session reported by a later check when an older pull succeeds", async () => {
    let asked = 0;
    const identify = () => {
      asked += 1;
      return Promise.resolve<Identity>(asked <= 2 ? { failure: "offline" } : { failure: "session" });
    };
    const fake = server({ scope: "owner" });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let pulling = false;
    const fetchImpl = async (path: string, init?: RequestInit) => {
      const response = fake.fetch(path, init);
      if ((init?.method ?? "GET") === "GET" && !pulling) {
        pulling = true;
        await gate;
      }
      return response;
    };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage: memoryStorage(),
      newId,
      withLock,
      identify,
    });
    await store.ready();
    const first = store.sync();
    await vi.waitFor(() => {
      expect(pulling).toBe(true);
    });
    // A later check finds the sign-in expired.
    await store.sync();
    expect(asked).toBe(3);
    expect(getConnection()).toBe("session");
    // The older pull then succeeds: its state is saved, but the expired session stays reported.
    open();
    await first;
    expect(getConnection()).toBe("session");
  });

  it("doesn't write a settled account back over another tab's newer confirmation", async () => {
    const storage = memoryStorage();
    let who: Identity = "owner";
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let pulling = false;
    const fetchImpl = async (path: string, init?: RequestInit) => {
      const response = fake.fetch(path, init);
      if ((init?.method ?? "GET") === "GET" && !pulling) {
        pulling = true;
        await gate;
      }
      return response;
    };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    const synced = store.sync();
    await vi.waitFor(() => {
      expect(pulling).toBe(true);
    });
    // Mira signs in and another tab confirms her; the owner pull answers here before the storage event.
    who = MIRA;
    signedIn.scope = MIRA;
    storage.setItem("novel-reader:sync-scope", MIRA);
    open();
    await synced;
    await store.sync();
    expect(scopeIn(storage)).toBe(MIRA);
  });

  it("records a denial even when a newer check reported offline first", async () => {
    let asked = 0;
    const identify = () => {
      asked += 1;
      return Promise.resolve<Identity>({ failure: "offline" });
    };
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let pulling = false;
    const fetchImpl = async (_path: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET" && !pulling) {
        pulling = true;
        await gate;
      }
      return Response.json({ error: "forbidden" }, { status: 403 });
    };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage: memoryStorage(),
      newId,
      withLock,
      identify,
    });
    await store.ready();
    const first = store.sync();
    await vi.waitFor(() => {
      expect(pulling).toBe(true);
    });
    // A later check reports offline before the pull's refusal is read.
    await store.sync();
    expect(asked).toBe(3);
    open();
    await first;
    await vi.waitFor(() => {
      expect(getDenial().isDenied()).toBe(true);
    });
  });

  it("follows another tab's confirmation before using a late account check, even before its storage event", async () => {
    const storage = memoryStorage();
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked === 1) release = resolve;
        else resolve("owner");
      });
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify,
    });
    const ready = store.ready();
    await vi.waitFor(() => {
      expect(asked).toBe(1);
    });
    // The check went out while Mira was signed in; the owner then signs in and another tab confirms him.
    storage.setItem("novel-reader:sync-scope", "owner");
    // Mira's late answer arrives before the storage event: it is ignored, and the owner's record stays.
    release(MIRA);
    await ready;
    await vi.waitFor(() => {
      expect(asked).toBe(2);
    });
    await store.sync();
    expect(scopeIn(storage)).toBe("owner");
    expect(storage.getItem(`novel-reader:sync:${MIRA}`)).toBeNull();
  });

  it("ignores a late denial when another tab confirmed an account before its storage event arrived", async () => {
    const storage = memoryStorage();
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked === 1) release = resolve;
        else resolve(MIRA);
      });
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify,
    });
    const ready = store.ready();
    await vi.waitFor(() => {
      expect(asked).toBe(1);
    });
    storage.setItem("novel-reader:sync-scope", MIRA);
    release({ failure: "denied" });
    await ready;
    await store.sync();
    expect(getDenial().isDenied()).toBe(false);
    expect(scopeIn(storage)).toBe(MIRA);
  });

  it("notices another tab switching away and back before using a late account check", async () => {
    const storage = memoryStorage();
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const identify = () =>
      new Promise<Identity>((resolve) => {
        asked += 1;
        if (asked === 2) release = resolve;
        else resolve("owner");
      });
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify,
    });
    await store.ready();
    expect(scopeIn(storage)).toBe("owner");
    // A renewal's check goes out while Mira is signed in.
    const woke = store.wake();
    await vi.waitFor(() => {
      expect(asked).toBe(2);
    });
    // Meanwhile another tab confirms Mira and then the owner again; no storage event has arrived here yet.
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: MIRA, id: "other-1" }));
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: "owner", id: "other-2" }));
    release(MIRA);
    await woke;
    await store.sync();
    expect(scopeIn(storage)).toBe("owner");
    expect(storage.getItem(`novel-reader:sync:${MIRA}`)).toBeNull();
  });

  it("saves the confirmed account's scope once storage recovers from a failed write", async () => {
    const shared = memoryStorage();
    let full = false;
    const storage = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (full) throw new DOMException("full", "QuotaExceededError");
        shared.setItem(key, value);
      },
    };
    let who: Identity = "owner";
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    const store = new SyncStore({
      fetch: fake.fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    // Mira signs in while storage is full: her scope can't be saved.
    who = MIRA;
    signedIn.scope = MIRA;
    full = true;
    await store.wake();
    expect(scopeIn(shared)).toBe("owner");
    // An ordinary successful sync once storage works saves it, so an offline start shows Mira's state.
    full = false;
    await store.sync();
    expect(scopeIn(shared)).toBe(MIRA);
  });

  it("binds an edit to the account another tab saved even before its storage event arrives", async () => {
    const storage = memoryStorage();
    const fake = server({ scope: MIRA });
    let who: Identity = "owner";
    const store = new SyncStore({
      fetch: fake.fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    // Mira signs in and another tab confirms her; this tab still shows the owner when the edit is made.
    who = MIRA;
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: MIRA, id: "other" }));
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(fake.covers.get(MIRA)?.get("novel")).toBe("vol2");
    });
    expect(storage.getItem("novel-reader:sync") ?? "").not.toContain("vol2");
  });

  it("drops an edit when another tab switches away and back before it is saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = memoryStorage();
    // State-lock tasks wait while `hold` is set, as when another tab holds the lock.
    let hold = false;
    const queued: (() => void)[] = [];
    const heldLock = <T>(name: string, task: () => Promise<T>) =>
      hold && name === "novel-reader:state"
        ? new Promise<T>((resolve, reject) => {
            queued.push(() => {
              task().then(resolve, reject);
            });
          })
        : task();
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock: heldLock,
      identify: () => Promise.resolve("owner"),
    });
    await store.ready();
    hold = true;
    store.setCover("novel", "vol2");
    // Before the edit is saved another tab confirms Mira, then the owner again with a new record.
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: MIRA, id: "other-1" }));
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: "owner", id: "other-2" }));
    // Once the tab notices, the edit is no longer shown, before and after it is dropped.
    otherTab(store);
    expect(store.getView().covers).toEqual({});
    hold = false;
    for (const run of queued.splice(0)) run();
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith("Dropped changes made while another tab was switching accounts", [
        expect.objectContaining({ cover: "vol2" }),
      ]);
    });
    expect(storage.getItem("novel-reader:sync") ?? "").not.toContain("vol2");
    expect(store.getView().covers).toEqual({});
    warn.mockRestore();
  });

  it("checks another tab's saved account before deciding a cover is already chosen", async () => {
    const storage = memoryStorage();
    storage.setItem(
      "novel-reader:sync",
      JSON.stringify({
        v: 1,
        snapshot: { ...emptyState, covers: [{ slug: "novel", cover: "vol2", updatedAt: 1 }] },
        acked: [],
        outbox: [],
      }),
    );
    const fake = server({ scope: MIRA });
    let who: Identity = "owner";
    const store = new SyncStore({
      fetch: fake.fetch,
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    expect(store.getView().covers).toEqual({ novel: "vol2" });
    // Another tab confirms Mira, whose cover differs; choosing the owner's cover is still Mira's change.
    who = MIRA;
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: MIRA, id: "other" }));
    store.setCover("novel", "vol2");
    await vi.waitFor(() => {
      expect(fake.covers.get(MIRA)?.get("novel")).toBe("vol2");
    });
  });

  it("keeps an edit when this tab repairs its own failed scope write before saving it", async () => {
    const shared = memoryStorage();
    let full = false;
    const storage = {
      getItem: shared.getItem,
      setItem: (key: string, value: string) => {
        if (full) throw new DOMException("full", "QuotaExceededError");
        shared.setItem(key, value);
      },
    };
    let hold = false;
    const queued: (() => void)[] = [];
    const heldLock = <T>(name: string, task: () => Promise<T>) =>
      hold && name === "novel-reader:state"
        ? new Promise<T>((resolve, reject) => {
            queued.push(() => {
              task().then(resolve, reject);
            });
          })
        : task();
    let who: Identity = "owner";
    const signedIn = { scope: "owner" };
    const fake = server(signedIn);
    let open: () => void = () => undefined;
    let gate: Promise<void> = Promise.resolve();
    const fetchImpl = async (path: string, init?: RequestInit) => {
      const response = fake.fetch(path, init);
      await gate;
      return response;
    };
    const store = new SyncStore({
      fetch: fetchImpl as unknown as typeof fetch,
      storage,
      newId,
      withLock: heldLock,
      identify: () => Promise.resolve(who),
    });
    await store.ready();
    // Mira is confirmed while storage is full: the saved record still names the owner.
    who = MIRA;
    signedIn.scope = MIRA;
    full = true;
    await store.wake();
    expect(scopeIn(shared)).toBe("owner");
    full = false;
    // A pull for Mira is in flight; an edit is made; the pull's answer repairs the record before the save.
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const pulls = fake.calls.filter((c) => c.method === "GET").length;
    const synced = store.sync();
    await vi.waitFor(() => {
      expect(fake.calls.filter((c) => c.method === "GET").length).toBe(pulls + 1);
    });
    hold = true;
    store.setCover("novel", "vol5");
    open();
    await vi.waitFor(() => {
      expect(queued.length).toBe(2);
    });
    hold = false;
    for (const run of queued.splice(0).reverse()) run();
    await synced;
    expect(scopeIn(shared)).toBe(MIRA);
    expect(storage.getItem(`novel-reader:sync:${MIRA}`) ?? "").toContain("vol5");
  });

  it("assumes no account on a profile that never confirmed one when the first check is offline", async () => {
    const storage = memoryStorage();
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve({ failure: "offline" }),
    });
    await store.ready();
    expect(store.getView().settled).toBe(false);
    store.setCover("novel", "vol2");
    await store.sync();
    expect(storage.getItem("novel-reader:sync")).toBeNull();
  });

  it("binds a hand-made unread mark and its bookkeeping to one reading of the saved account", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shared = memoryStorage();
    // From the first read inside setRead on, another tab's Mira record is what storage holds.
    let flip = false;
    const storage = {
      getItem: (key: string) => {
        const value = shared.getItem(key);
        if (flip && key === "novel-reader:sync-scope") {
          flip = false;
          shared.setItem(key, JSON.stringify({ scope: MIRA, id: "other" }));
        }
        return value;
      },
      setItem: shared.setItem,
    };
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify: () => Promise.resolve("owner"),
    });
    await store.ready();
    flip = true;
    store.setRead("novel", ["c1"], "unread");
    await Promise.resolve();
    // The mark was made under the owner's record, which changed before it was saved: saved for nobody.
    expect(shared.getItem(`novel-reader:sync:${MIRA}`) ?? "").not.toContain("unread");
    expect(shared.getItem("novel-reader:sync") ?? "").not.toContain("unread");
    expect(warn).toHaveBeenCalledWith("Dropped changes made while another tab was switching accounts", [
      expect.objectContaining({ kind: "read" }),
    ]);
    warn.mockRestore();
  });

  it("keeps a hand-made unread mark made before the first confirmation", async () => {
    const storage = memoryStorage();
    let release: (identity: Identity) => void = () => undefined;
    const store = new SyncStore({
      fetch: server({ scope: MIRA }).fetch,
      storage,
      newId,
      withLock,
      identify: () =>
        new Promise<Identity>((resolve) => {
          release = resolve;
        }),
    });
    const ready = store.ready();
    // Mira marks a chapter unread on her fresh profile while the account check is pending.
    store.setRead("novel", ["c1"], "unread");
    release(MIRA);
    await ready;
    // Reaching the chapter's end doesn't override her choice.
    store.autoMarkRead("novel", "c1");
    expect(store.getView().read).toEqual({ novel: { c1: "unread" } });
  });

  /** Whether `key`'s saved state queues a read mark (state "read") for some chapter. */
  const queuesRead = (raw: string | null) => (raw ?? "").includes('"state":"read"');

  it("doesn't let the owner's unread mark suppress Mira's automatic read mark", async () => {
    const storage = memoryStorage();
    storage.setItem(
      "novel-reader:sync",
      JSON.stringify({ v: 1, snapshot: emptyState, acked: [], outbox: [] }),
    );
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify: () =>
        new Promise<Identity>((resolve) => {
          asked += 1;
          if (asked === 1) release = resolve;
          else resolve(MIRA);
        }),
    });
    const ready = store.ready();
    store.setRead("novel", ["c1"], "unread");
    // Offline: the owner, confirmed here before, is assumed and the mark is saved for the owner.
    release({ failure: "offline" });
    await ready;
    await store.sync();
    expect(storage.getItem("novel-reader:sync") ?? "").toContain("unread");
    // A later check names Mira; her automatic read mark isn't blocked by the owner's choice.
    await vi.waitFor(() => {
      expect(scopeIn(storage)).toBe(MIRA);
    });
    store.autoMarkRead("novel", "c1");
    await Promise.resolve();
    expect(queuesRead(storage.getItem(`novel-reader:sync:${MIRA}`))).toBe(true);
  });

  it("decides an automatic read mark after a renewal names the account", async () => {
    const storage = memoryStorage();
    let release: (identity: Identity) => void = () => undefined;
    let asked = 0;
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock,
      identify: () =>
        new Promise<Identity>((resolve) => {
          asked += 1;
          if (asked === 2) release = resolve;
          else resolve("owner");
        }),
    });
    await store.ready();
    store.setRead("novel", ["c1"], "unread");
    const woke = store.wake();
    // The chapter end is reached while the renewal's check is pending, then the owner is confirmed.
    store.autoMarkRead("novel", "c1");
    await vi.waitFor(() => {
      expect(asked).toBe(2);
    });
    release("owner");
    await woke;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queuesRead(storage.getItem("novel-reader:sync"))).toBe(false);
    expect(store.getView().read).toEqual({ novel: { c1: "unread" } });
  });

  it("drops an unread mark's protection with its change when another tab switched away and back", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = memoryStorage();
    let hold = false;
    const queued: (() => void)[] = [];
    const heldLock = <T>(name: string, task: () => Promise<T>) =>
      hold && name === "novel-reader:state"
        ? new Promise<T>((resolve, reject) => {
            queued.push(() => {
              task().then(resolve, reject);
            });
          })
        : task();
    const store = new SyncStore({
      fetch: () => Promise.reject(new TypeError("offline")),
      storage,
      newId,
      withLock: heldLock,
      identify: () => Promise.resolve("owner"),
    });
    await store.ready();
    hold = true;
    store.setRead("novel", ["c1"], "unread");
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: MIRA, id: "other-1" }));
    storage.setItem("novel-reader:sync-scope", JSON.stringify({ scope: "owner", id: "other-2" }));
    hold = false;
    for (const run of queued.splice(0)) run();
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalled();
    });
    // The unread change was dropped, so the chapter end marks it read as usual.
    await vi.waitFor(() => {
      expect(store.getView().settled).toBe(true);
    });
    store.autoMarkRead("novel", "c1");
    await vi.waitFor(() => {
      expect(queuesRead(storage.getItem("novel-reader:sync"))).toBe(true);
    });
    warn.mockRestore();
  });
});
