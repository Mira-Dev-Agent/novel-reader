import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_BATCH, type SyncState } from "../shared/sync.ts";
import { SyncStore } from "./store.ts";

type Call = { method: string; path: string; body: unknown };

/** A fake server: records requests, answers mutations with `status`, and `GET /api/sync` with `state`. */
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

let ids = 0;
const newId = () => `mutation-${String(++ids)}`;

afterEach(() => {
  vi.useRealTimers();
});

describe("SyncStore", () => {
  it("shows a change at once and sends it", async () => {
    const fake = server();
    const store = new SyncStore({ fetch: fake.fetch, storage: null, newId });
    store.setCover("novel", "vol2");
    expect(store.getView().covers).toEqual({ novel: "vol2" });
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    });
    expect(fake.calls[0]).toMatchObject({ method: "PUT", path: "/api/sync/novels/novel/cover" });
    expect(fake.calls[0]?.body).toMatchObject({ cover: "vol2" });
  });

  it("lays queued changes over the server state until the server accepts them", () => {
    const fake = server({ fail: true });
    const storage = memoryStorage();
    const store = new SyncStore({ fetch: fake.fetch, storage, newId });
    store.setRead("novel", ["a", "b"], "read");
    store.setCurrent("novel", "b");
    expect(store.getView().read).toEqual({ novel: { a: "read", b: "read" } });

    // A reload while offline keeps the queued changes.
    const reloaded = new SyncStore({ fetch: fake.fetch, storage, newId });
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
    const store = new SyncStore({ fetch: fake.fetch, storage: null, newId });
    await store.sync();
    expect(store.getView().settings.lang).toBe("ja");
    expect(store.getView().current).toEqual({ novel: "c" });
    expect(store.getView().read).toEqual({ novel: { c: "read" } });
  });

  it("merges an unsent settings change into the queued one", () => {
    const fake = server({ fail: true });
    const store = new SyncStore({ fetch: fake.fetch, storage: memoryStorage(), newId });
    store.setSettings({ size: 20 });
    store.setSettings({ theme: "sepia" });
    expect(store.getView().settings).toMatchObject({ size: 20, theme: "sepia" });
  });

  it("drops a change the server rejects as malformed and keeps going", async () => {
    const fake = server({ status: 422 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = new SyncStore({ fetch: fake.fetch, storage: null, newId });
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
    const store = new SyncStore({ fetch: fetchImpl, storage: null, newId });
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
    const store = new SyncStore({ fetch: fake.fetch, storage: null, newId });
    const chapters = Array.from({ length: MAX_BATCH + 3 }, (_, i) => `c${String(i)}`);
    store.setRead("novel", chapters, "read");
    expect(Object.keys(store.getView().read.novel ?? {})).toHaveLength(MAX_BATCH + 3);
  });

  it("does not mark a chapter read automatically after it was marked unread by hand", () => {
    const fake = server({ fail: true });
    const store = new SyncStore({ fetch: fake.fetch, storage: null, newId });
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
    const tabA = new SyncStore({ fetch: fake.fetch, storage, newId });
    const tabB = new SyncStore({ fetch: fake.fetch, storage, newId });
    tabA.setCurrent("novel", "b");
    tabB.setRead("novel", ["a"], "read");
    const reloaded = new SyncStore({ fetch: fake.fetch, storage, newId });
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
    const store = new SyncStore({ fetch: fetchImpl, storage, newId });
    store.setCurrent("novel", "c");
    await vi.waitFor(() => {
      expect(pulls).toBe(1);
    });
    // The write was accepted but the pull failed; a reload still shows the change.
    const reloaded = new SyncStore({ fetch: fetchImpl, storage: storage, newId });
    expect(reloaded.getView().current).toEqual({ novel: "c" });
  });

  it("sends settings changes as patches", async () => {
    const fake = server();
    const store = new SyncStore({ fetch: fake.fetch, storage: null, newId });
    store.setSettings({ theme: "dark" });
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    });
    expect(fake.calls[0]).toMatchObject({ method: "PATCH", path: "/api/sync/settings" });
    expect(fake.calls[0]?.body).toMatchObject({ patch: { theme: "dark" } });
  });

  it("sends a hand-made mark even when this device already shows that state", async () => {
    const fake = server();
    const store = new SyncStore({ fetch: fake.fetch, storage: null, newId });
    store.setRead("novel", ["a"], "unread");
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === "POST")).toBe(true);
    });
    expect(fake.calls.find((c) => c.method === "POST")?.body).toMatchObject({
      changes: [{ id: "a", state: "unread" }],
    });
  });
});
