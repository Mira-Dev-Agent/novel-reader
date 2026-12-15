import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOCK_ALLOWANCE_MS,
  PositionEvent as PositionEventSchema,
  compareEvents,
  type PositionAnswer,
  type PositionEvent,
} from "@/shared/positions.ts";
import { Denial, getDenial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { SyncStore } from "@/src/state/store.ts";
import {
  MIN_BACKOFF_MS,
  PositionStore,
  SEND_INTERVAL_MS,
  indexedDbStorage,
  memoryStorage,
  type Account,
  type SlotChange,
  type SlotStorage,
} from "@/src/state/positions.ts";

/** Waits for the next macrotask, where fake-indexeddb completes its requests (`setImmediate` isn't faked). */
const nextTask = () =>
  new Promise<void>((resolve) => {
    (globalThis as unknown as { setImmediate: (callback: () => void) => void }).setImmediate(resolve);
  });
const UNIT = { lang: "en", contentRev: "r1", section: "body", block: 4, key: "k3x9a01mq2" } as const;

/**
 * A positions server for one signed-in account, following the Worker's rules (worker/state.ts `putPosition`, whose
 * own tests cover the real handler): scope check (409), validation (422), then duplicate / clock / superseded /
 * accepted. `answer` can replace a response (a refusal, an outage); `before` runs before each request is answered.
 */
function server(scope = "owner") {
  const slots = new Map<string, PositionEvent>();
  const state = { getPosition: (slug: string) => slots.get(slug) ?? null };
  const calls: { method: string; body: unknown; keepalive: boolean }[] = [];
  const control: {
    answer: ((method: string) => Response | null) | null;
    before: (() => Promise<void>) | null;
  } = {
    answer: null,
    before: null,
  };
  const reply = (status: number, body: unknown) =>
    Response.json(body, { status, headers: { "x-sync-scope": scope } });
  const fetchImpl = async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, body, keepalive: init.keepalive ?? false });
    await control.before?.();
    const replaced = control.answer?.(method);
    if (replaced) return replaced;
    if (new Headers(init.headers).get("x-sync-scope") !== scope)
      return reply(409, { error: "scope_mismatch" });
    const slug = path.split("/").pop() ?? "";
    const stored = slots.get(slug) ?? null;
    if (method === "GET") return reply(200, { winner: stored });
    const parsed = PositionEventSchema.safeParse(body);
    if (!parsed.success) return reply(422, { error: "invalid" });
    const event = parsed.data;
    const now = Date.now();
    let answer: PositionAnswer;
    if (stored?.eventId === event.eventId)
      answer = { eventId: event.eventId, result: "duplicate", winner: stored };
    else if (event.savedAt > now + CLOCK_ALLOWANCE_MS)
      answer = { eventId: event.eventId, result: "clock", serverTime: now, winner: stored };
    else if (stored && compareEvents(event, stored) <= 0)
      answer = { eventId: event.eventId, result: "superseded", winner: stored };
    else {
      slots.set(slug, event);
      answer = { eventId: event.eventId, result: "accepted", winner: event };
    }
    return reply(200, answer);
  };
  return { state, calls, control, fetch: fetchImpl as unknown as typeof fetch };
}

function account(start: string | null = "owner") {
  const listeners = new Set<() => void>();
  const value = { scope: start, syncs: 0 };
  const acc: Account & { set(next: string | null): void; syncs(): number } = {
    scope: () => value.scope,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sync: () => {
      value.syncs += 1;
      return Promise.resolve();
    },
    syncs: () => value.syncs,
    set(next) {
      value.scope = next;
      for (const listener of listeners) listener();
    },
  };
  return acc;
}

let dbCount = 0;
let ids = 0;

function newStore(
  options: {
    srv?: ReturnType<typeof server>;
    acc?: ReturnType<typeof account>;
    storage?: SlotStorage;
    now?: () => number;
    onUpdateRequired?: () => void;
    withLock?: (name: string, task: () => Promise<void>) => Promise<boolean>;
  } = {},
) {
  const srv = options.srv ?? server();
  const acc = options.acc ?? account();
  const changes: [string, SlotChange][] = [];
  const store = new PositionStore({
    account: acc,
    storage: options.storage ?? indexedDbStorage(`positions-test-${String(++dbCount)}`) ?? memoryStorage(),
    fetch: srv.fetch,
    gate: getDenial,
    refusalOf: (response) =>
      Promise.resolve(
        response.status === 401
          ? "session"
          : response.status === 403
            ? response.headers.get("x-denied")
              ? "denied"
              : "refused"
            : null,
      ),
    connection: { report: vi.fn(), authenticated: vi.fn(), isNetworkFailure: () => true },
    onUpdateRequired: options.onUpdateRequired ?? vi.fn(),
    headers: {},
    appVersion: "99.0.0",
    newId: () => `event-${String(++ids).padStart(4, "0")}`,
    ...(options.now ? { now: options.now } : {}),
    withLock:
      options.withLock ??
      (async (_name, task) => {
        await task();
        return true;
      }),
  });
  const corrections: unknown[] = [];
  store.subscribe((slug, change, correction) => {
    changes.push([slug, change]);
    if (correction) corrections.push(correction);
  });
  return { store, srv, acc, changes, corrections };
}

/** Lets scheduled sends run (fake timers) and their IndexedDB work finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    await vi.runOnlyPendingTimersAsync();
    await nextTask();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  setDenial(new Denial(memoryDenialBackend()));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("reading positions", () => {
  it("holds, commits and sends an event; the server slot then holds it", async () => {
    const { store, srv } = newStore();
    const event = store.newEvent("011-8", UNIT);
    expect(store.hold("some-novel", event)).toBe(true);
    expect(store.hasPageOnly()).toBe(true);
    expect(await store.winner("some-novel")).toEqual(event);
    await store.commit("some-novel");
    expect(store.hasPageOnly()).toBe(false);
    await settle();
    expect(srv.calls).toMatchObject([{ method: "PUT", body: event }]);
    expect(srv.state.getPosition("some-novel")).toEqual(event);
    // Nothing more to send.
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(1);
  });

  it("keeps one slot per novel: a newer event for another chapter wins, an older one never does", async () => {
    const { store } = newStore();
    const a = store.newEvent("011-8", UNIT);
    store.hold("some-novel", a);
    await store.commit("some-novel");
    vi.advanceTimersByTime(10);
    const b = store.newEvent("012-9", { top: true });
    store.hold("some-novel", b);
    expect(await store.winner("some-novel")).toEqual(b);
    expect(store.hold("some-novel", a)).toBe(false);
    await store.commit("some-novel");
    expect(await store.winner("some-novel")).toEqual(b);
    expect(await store.winner("other-novel")).toBeNull();
  });

  it("sends a novel's committed events at most every 30 s, and a flush at once", async () => {
    const { store, srv } = newStore();
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.commit("some-novel");
    await settle();
    vi.advanceTimersByTime(1000);
    store.hold("some-novel", store.newEvent("011-8", { ...UNIT, block: 9 }));
    await store.commit("some-novel");
    await nextTask();
    await vi.advanceTimersByTimeAsync(0);
    expect(srv.calls).toHaveLength(1);
    await store.flush("some-novel", true);
    expect(srv.calls).toHaveLength(2);
    expect(srv.calls[1]?.keepalive).toBe(true);
  });

  it("adopts a newer account winner, and keeps a newer local event", async () => {
    const other = newStore();
    const { store, srv } = newStore({ srv: other.srv });
    other.store.hold("some-novel", other.store.newEvent("020-16", UNIT));
    await other.store.flush("some-novel");
    expect(await store.pull("some-novel")).toMatchObject({ chapter: "020-16" });
    vi.advanceTimersByTime(10);
    const local = store.newEvent("021-17", null);
    store.hold("some-novel", local);
    await store.commit("some-novel");
    await settle();
    expect(await store.pull("some-novel")).toEqual(local);
    expect(srv.state.getPosition("some-novel")).toEqual(local);
  });

  it("re-dates an event refused for a fast clock, resends it, and tells readers it was corrected", async () => {
    const ahead = 10 * 60 * 1000;
    const { store, srv, changes, corrections } = newStore({ now: () => Date.now() + ahead });
    const event = store.newEvent("011-8", UNIT);
    store.hold("some-novel", event);
    await store.commit("some-novel");
    await settle();
    expect(srv.calls.map((c) => c.method)).toEqual(["PUT", "PUT"]);
    const stored = srv.state.getPosition("some-novel");
    expect(stored?.eventId).toBe(event.eventId);
    expect(stored?.savedAt).toBeLessThanOrEqual(Date.now());
    expect(changes).toContainEqual(["some-novel", "corrected"]);
    expect(corrections).toEqual([{ eventId: event.eventId, from: event.savedAt, to: stored?.savedAt }]);
    expect((await store.winner("some-novel"))?.savedAt).toBe(stored?.savedAt);
  });

  it("drops a clock correction when a newer event replaced the refused one meanwhile", async () => {
    const ahead = 10 * 60 * 1000;
    const { store, srv } = newStore({ now: () => Date.now() + ahead });
    const first = store.newEvent("011-8", UNIT);
    store.hold("some-novel", first);
    let second: PositionEvent | null = null;
    srv.control.before = async () => {
      srv.control.before = null;
      second = store.newEvent("012-9", UNIT);
      store.hold("some-novel", second);
      await store.commit("some-novel");
    };
    await store.flush("some-novel");
    expect(await store.winner("some-novel")).toEqual(second);
  });

  it("backs off after a failure, and neither a newer event nor a flush sends early", async () => {
    const { store, srv } = newStore();
    srv.control.answer = () => new Response("busy", { status: 503 });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(1);
    store.hold("some-novel", store.newEvent("011-8", { ...UNIT, block: 8 }));
    await store.flush("some-novel", true);
    await store.flush("some-novel", true);
    expect(srv.calls).toHaveLength(1);
    srv.control.answer = null;
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await settle();
    expect(srv.calls).toHaveLength(2);
    expect(srv.state.getPosition("some-novel")?.position).toMatchObject({ block: 8 });
  });

  it("pauses on an expired session until woken, keeping the event", async () => {
    const { store, srv } = newStore();
    srv.control.answer = () => new Response(null, { status: 401 });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    srv.control.answer = null;
    await vi.advanceTimersByTimeAsync(MAX_WAIT);
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(1);
    // Renewal clears the pause; the backoff from the refusal still applies.
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await store.wake();
    expect(srv.calls).toHaveLength(2);
    expect(srv.state.getPosition("some-novel")).not.toBeNull();
  });

  it("records an owner denial with the gate, which pauses sending", async () => {
    const { store, srv } = newStore();
    srv.control.answer = () => new Response(null, { status: 403, headers: { "x-denied": "1" } });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    await nextTask();
    expect(getDenial().isBlocked()).toBe(true);
    srv.control.answer = null;
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(1);
  });

  it("stops sending an event refused as invalid, and keeps others' refusals queued", async () => {
    const { store, srv } = newStore();
    srv.control.answer = () => new Response("{}", { status: 403 });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    srv.control.answer = () => new Response("{}", { status: 422 });
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(2);
    srv.control.answer = null;
    await vi.advanceTimersByTimeAsync(MAX_WAIT);
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(2);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("asks for the update on 426 only when nothing exists only in this page", async () => {
    const onUpdateRequired = vi.fn();
    const { store, srv } = newStore({ onUpdateRequired });
    srv.control.answer = () => new Response(null, { status: 426 });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    // The pending event is in IndexedDB: the reload may go ahead and the new build sends it.
    expect(onUpdateRequired).toHaveBeenCalledTimes(1);
    expect(store.hasPageOnly()).toBe(false);
    store.hold("other-novel", store.newEvent("001-prologue", UNIT));
    await vi.advanceTimersByTimeAsync(MAX_WAIT);
    await store.flush("some-novel");
    expect(onUpdateRequired).toHaveBeenCalledTimes(1);
  });

  it("keeps the event on a 409 while the account is reconciled, and drops the old account's slots on a switch", async () => {
    const { store, srv, acc, changes } = newStore();
    srv.control.answer = () => new Response(null, { status: 409, headers: { "x-sync-scope": "p-other" } });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    expect(acc.syncs()).toBeGreaterThan(0);
    expect(await store.winner("some-novel")).not.toBeNull();
    acc.set("p-other");
    await settle();
    expect(changes).toContainEqual(["", "account"]);
    expect(await store.winner("some-novel")).toBeNull();
    acc.set("owner");
    await settle();
    expect(await store.winner("some-novel")).toBeNull();
  });

  it("sends nothing after a 409 until the account store reports the reconciled account", async () => {
    const { store, srv, acc } = newStore();
    srv.control.answer = () => new Response(null, { status: 409, headers: { "x-sync-scope": "p-other" } });
    store.hold("novel-a", store.newEvent("011-8", UNIT));
    await store.flush("novel-a");
    srv.control.answer = null;
    store.hold("novel-b", store.newEvent("011-8", UNIT));
    await vi.advanceTimersByTimeAsync(MAX_WAIT);
    await store.flush();
    expect(srv.calls).toHaveLength(1);
    // The same account refreshed: sending resumes.
    acc.set("owner");
    await settle();
    expect(srv.state.getPosition("novel-a")).not.toBeNull();
    expect(srv.state.getPosition("novel-b")).not.toBeNull();
  });

  it("doesn't dispatch a concurrent send once another request found the session expired", async () => {
    // novel-b's send waits for its lock until novel-a's request has come back refused.
    let releaseB: () => void = () => undefined;
    const bWaits = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const { store, srv } = newStore({
      withLock: async (name, task) => {
        if (name.endsWith("novel-b")) await bWaits;
        await task();
        return true;
      },
    });
    srv.control.answer = () => new Response(null, { status: 401 });
    store.hold("novel-a", store.newEvent("011-8", UNIT));
    store.hold("novel-b", store.newEvent("011-8", UNIT));
    await store.commit("novel-a");
    await store.commit("novel-b");
    const b = store.flush("novel-b");
    await store.flush("novel-a");
    releaseB();
    await b;
    expect(srv.calls.map((c) => (c.body as { eventId: string }).eventId)).toHaveLength(1);
    expect(srv.calls[0]?.body).toMatchObject({ chapter: "011-8" });
  });

  it("keeps a novel's backoff when a pull adopts a newer account winner", async () => {
    const other = newStore();
    const { store, srv } = newStore({ srv: other.srv });
    srv.control.answer = (method) => (method === "PUT" ? new Response("slow down", { status: 429 }) : null);
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    srv.control.answer = null;
    vi.advanceTimersByTime(10);
    other.store.hold("some-novel", other.store.newEvent("020-16", UNIT));
    await other.store.flush("some-novel");
    expect(await store.pull("some-novel")).toMatchObject({ chapter: "020-16" });
    vi.advanceTimersByTime(10);
    store.hold("some-novel", store.newEvent("021-17", UNIT));
    const sent = srv.calls.length;
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await settle();
    expect(srv.state.getPosition("some-novel")?.chapter).toBe("021-17");
  });

  it("doesn't accept a 2xx answer that names another account", async () => {
    const { store, srv } = newStore();
    const event = store.newEvent("011-8", UNIT);
    srv.control.answer = () =>
      Response.json(
        { eventId: event.eventId, result: "accepted", winner: event },
        { headers: { "x-sync-scope": "p-other" } },
      );
    store.hold("some-novel", event);
    await store.flush("some-novel");
    srv.control.answer = null;
    // Still pending: sent again after the backoff.
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await settle();
    expect(srv.calls).toHaveLength(2);
    expect(srv.state.getPosition("some-novel")).toEqual(event);
  });

  it("doesn't apply an answer about another event", async () => {
    const { store, srv } = newStore();
    const event = store.newEvent("011-8", UNIT);
    const other = { ...event, eventId: "event-9999" };
    srv.control.answer = () =>
      Response.json(
        { eventId: other.eventId, result: "accepted", winner: other },
        { headers: { "x-sync-scope": "owner" } },
      );
    store.hold("some-novel", event);
    await store.flush("some-novel");
    srv.control.answer = null;
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await settle();
    expect(srv.state.getPosition("some-novel")).toEqual(event);
  });

  it("stops a drain at an expired session instead of sending the other novels", async () => {
    const { store, srv } = newStore();
    srv.control.answer = () => new Response(null, { status: 401 });
    store.hold("novel-a", store.newEvent("011-8", UNIT));
    store.hold("novel-b", store.newEvent("011-8", UNIT));
    await store.flush();
    expect(srv.calls).toHaveLength(1);
    // An authenticated answer elsewhere ends the pause.
    srv.control.answer = null;
    store.resume();
    await settle();
    expect(srv.state.getPosition("novel-a")).not.toBeNull();
    expect(srv.state.getPosition("novel-b")).not.toBeNull();
  });

  it("tries again shortly when another tab holds the send lock", async () => {
    let busy = true;
    const { store, srv } = newStore({
      withLock: async (_name, task) => {
        if (busy) return false;
        await task();
        return true;
      },
    });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    expect(srv.calls).toHaveLength(0);
    busy = false;
    await settle();
    expect(srv.calls).toHaveLength(1);
  });

  it("sends a newer event stored while an older one was out", async () => {
    const { store, srv } = newStore();
    const first = store.newEvent("011-8", UNIT);
    store.hold("some-novel", first);
    let second: PositionEvent | null = null;
    srv.control.before = async () => {
      srv.control.before = null;
      vi.advanceTimersByTime(5);
      second = store.newEvent("012-9", UNIT);
      store.hold("some-novel", second);
      await store.commit("some-novel");
    };
    await store.flush("some-novel");
    await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    await settle();
    expect(srv.state.getPosition("some-novel")).toEqual(second);
  });

  it("ignores a slot read or pulled for an account that has since signed out", async () => {
    const { store, srv, acc } = newStore();
    const other = newStore({ srv });
    other.store.hold("some-novel", other.store.newEvent("011-8", UNIT));
    await other.store.flush("some-novel");
    srv.control.before = () => {
      srv.control.before = null;
      acc.set("p-other");
      return Promise.resolve();
    };
    expect(await store.pull("some-novel")).toBeNull();
    acc.set("owner");
    await settle();
    // The pull's answer wasn't stored for the account it was asked for after the switch.
    srv.control.answer = () => new Response(null, { status: 503 });
    expect(await store.winner("some-novel")).toBeNull();
  });

  it("holds nothing while the account isn't known", async () => {
    const { store } = newStore({ acc: account(null) });
    expect(store.hold("some-novel", store.newEvent("011-8", UNIT))).toBe(false);
    expect(await store.winner("some-novel")).toBeNull();
  });

  it("keeps slots in memory without IndexedDB, counting them as unsaved until sent", async () => {
    const { store, srv } = newStore({ storage: memoryStorage() });
    srv.control.answer = () => new Response("busy", { status: 503 });
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await store.flush("some-novel");
    expect(store.hasPageOnly()).toBe(true);
    srv.control.answer = null;
    await vi.advanceTimersByTimeAsync(MIN_BACKOFF_MS);
    await settle();
    expect(store.hasPageOnly()).toBe(false);
  });
});

const MAX_WAIT = 10 * 60 * 1000;

describe("reading positions beside the reading-state store", () => {
  /** Saved state of the owner's account with nothing in it. */
  const ownerCopy = () => {
    const data = new Map<string, string>([
      [
        "novel-reader:sync",
        JSON.stringify({
          v: 1,
          scope: "owner",
          snapshot: { settings: null, covers: [], current: [], read: [] },
          acked: [],
          outbox: [],
        }),
      ],
    ]);
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
  };

  it("keeps pending read marks and positions through a refusal, renewal and forced update", async () => {
    const srv = server();
    const stateCalls: { method: string; path: string }[] = [];
    // The reading-state API answers like the Worker for the owner, unless the shared control replaces the answer.
    const fetchBoth = async (path: string, init: RequestInit = {}) => {
      if (!path.startsWith("/api/state")) return srv.fetch(path, init);
      const method = init.method ?? "GET";
      stateCalls.push({ method, path });
      const replaced = srv.control.answer?.(method);
      if (replaced) return replaced;
      const headers = { "x-sync-scope": "owner" };
      if (method === "GET")
        return Response.json({ settings: null, covers: [], current: [], read: [] }, { headers });
      return new Response(null, { status: 204, headers });
    };
    let mutation = 0;
    const storeUpdate = vi.fn();
    const sync = new SyncStore({
      fetch: fetchBoth as unknown as typeof fetch,
      storage: ownerCopy(),
      newId: () => `mutation-${String(++mutation)}`,
      withLock: (_name, task) => task(),
      onUpdateRequired: storeUpdate,
    });
    const positionUpdate = vi.fn();
    const store = new PositionStore({
      account: sync,
      storage: indexedDbStorage(`positions-test-${String(++dbCount)}`) ?? memoryStorage(),
      fetch: fetchBoth as unknown as typeof fetch,
      gate: getDenial,
      refusalOf: (response) => Promise.resolve(response.status === 401 ? "session" : null),
      connection: { report: vi.fn(), authenticated: vi.fn(), isNetworkFailure: () => true },
      onUpdateRequired: positionUpdate,
      headers: {},
      appVersion: "99.0.0",
      withLock: async (_name, task) => {
        await task();
        return true;
      },
    });

    // Expired session: both queues keep their changes.
    srv.control.answer = () => new Response(null, { status: 401 });
    sync.setRead("some-novel", ["011-8"], "read");
    store.hold("some-novel", store.newEvent("011-8", UNIT));
    await sync.sync();
    await store.flush("some-novel");
    expect(sync.isPending("mutation-1")).toBe(true);
    expect(srv.state.getPosition("some-novel")).toBeNull();
    expect(await store.winner("some-novel")).not.toBeNull();

    // Forced update while both are dirty: neither holds changes only in this page, so both allow the reload.
    srv.control.answer = () => new Response(null, { status: 426 });
    await store.wake();
    await sync.sync();
    expect(positionUpdate).toHaveBeenCalled();
    expect(storeUpdate).toHaveBeenCalled();
    expect(sync.isPending("mutation-1")).toBe(true);
    expect(sync.hasUnsaved() || store.hasPageOnly()).toBe(false);

    // Renewal: both deliver.
    srv.control.answer = null;
    await vi.advanceTimersByTimeAsync(MAX_WAIT);
    await sync.wake();
    await store.wake();
    await settle();
    expect(sync.isPending("mutation-1")).toBe(false);
    expect(stateCalls.some((c) => c.method === "POST")).toBe(true);
    expect(srv.state.getPosition("some-novel")?.chapter).toBe("011-8");
  });
});
