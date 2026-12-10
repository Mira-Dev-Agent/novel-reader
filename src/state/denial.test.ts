import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfflineDb, openDatabase } from "@/src/offline/db.ts";
import {
  Denial,
  PROBE_PATH,
  memoryDenialBackend,
  type DenialBackend,
  type DenialChannel,
} from "@/src/state/denial.ts";
import { reportConnection } from "@/src/state/connection.ts";

/** Tabs of the app over one database, with a stand-in for the BroadcastChannel between them. */
function tabs() {
  const factory = new IDBFactory();
  const handlers = new Set<() => void>();
  const channel = (): DenialChannel => {
    let own: (() => void) | null = null;
    return {
      post: () => {
        for (const handler of handlers) if (handler !== own) queueMicrotask(handler);
      },
      listen: (handler) => {
        own = handler;
        handlers.add(handler);
      },
    };
  };
  const db = () => new OfflineDb(() => openDatabase(factory, "denial"));
  const tab = async () => {
    const denial = new Denial(db(), channel());
    await denial.ready();
    return denial;
  };
  return { db, tab };
}

const ok = () => Response.json({ ok: true });
const forbidden = () => Response.json({ error: "forbidden" }, { status: 403 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  reportConnection("online");
});

describe("denial flag", () => {
  it("starts denied after a reload, and on a page load after only the service worker saw the denial", async () => {
    const { db, tab } = tabs();
    // The worker writes the record directly (sw.ts), with no page open.
    await db().recordDenial();
    expect((await tab()).isDenied()).toBe(true);
    const first = await tab();
    await first.reportDenied();
    expect((await tab()).isDenied()).toBe(true);
  });

  it("spreads a denial and its clearing by the probe to every tab", async () => {
    const { tab } = tabs();
    const a = await tab();
    const b = await tab();
    await a.reportDenied();
    await vi.waitFor(() => {
      expect(b.isDenied()).toBe(true);
    });
    const fetch = vi.fn(() => Promise.resolve(ok()));
    vi.stubGlobal("fetch", fetch);
    expect(await b.probe()).toBe("ok");
    expect(fetch).toHaveBeenCalledWith(PROBE_PATH, expect.objectContaining({ cache: "no-store" }));
    expect(b.isDenied()).toBe(false);
    await vi.waitFor(() => {
      expect(a.isDenied()).toBe(false);
    });
  });

  it("keeps the flag when the probe is refused again, or can't reach the server", async () => {
    const { tab } = tabs();
    const a = await tab();
    await a.reportDenied();
    const generation = a.generation() ?? 0;
    vi.stubGlobal("fetch", () => Promise.resolve(forbidden()));
    expect(await a.probe()).toBe("denied");
    expect(a.isDenied()).toBe(true);
    expect(a.generation()).toBe(generation + 1);
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    expect(await a.probe()).toBe("offline");
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 503 })));
    expect(await a.probe()).toBe("failed");
    expect(a.isDenied()).toBe(true);
  });

  it("doesn't let a request from before a recovery clear a denial that came after it", async () => {
    const { tab } = tabs();
    const a = await tab();
    await a.reportDenied();
    // A request sent while denied, still waiting for its answer.
    const before = a.stamp();
    vi.stubGlobal("fetch", () => Promise.resolve(ok()));
    expect(await a.probe()).toBe("ok");
    await a.reportDenied();
    await a.confirmAuthorised(before);
    expect(a.isDenied()).toBe(true);
  });

  it("keeps a newer denial from another tab when this tab's older probe succeeds", async () => {
    const { tab } = tabs();
    const a = await tab();
    const b = await tab();
    await a.reportDenied();
    await vi.waitFor(() => {
      expect(b.isDenied()).toBe(true);
    });
    let respond: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const probing = a.probe();
    await b.reportDenied();
    respond(ok());
    await probing;
    expect(a.isDenied()).toBe(true);
    expect(b.isDenied()).toBe(true);
  });
});

/**
 * A backend whose next calls of each kind fail, for a database that is briefly unreadable or unwritable.
 * `fail.get`, `fail.record` and `fail.clear` count the failures still to come.
 */
function flaky(start: { generation: number; denied: boolean }) {
  const inner = memoryDenialBackend(start);
  const fail = { get: 0, record: 0, clear: 0 };
  const broken = () => Promise.reject(new DOMException("unavailable", "UnknownError"));
  const backend: DenialBackend = {
    getDenial: () => (fail.get-- > 0 ? broken() : inner.getDenial()),
    recordDenial: () => (fail.record-- > 0 ? broken() : inner.recordDenial()),
    clearDenial: (generation) => (fail.clear-- > 0 ? broken() : inner.clearDenial(generation)),
  };
  return { backend, inner, fail };
}

/** A response whose body never finishes arriving. */
const stalled = (status: number) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  );

describe("denial record that can't be read or written", () => {
  it("stays blocked, not allowed, when only the first read fails, then shows the stored denial", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { backend, fail } = flaky({ generation: 2, denied: true });
    fail.get = 1;
    const denial = new Denial(backend, null, () => false);
    await denial.ready();
    // The record says denied, but it couldn't be read: unknown holds back stored copies and sync.
    expect(denial.isBlocked()).toBe(true);
    expect(denial.isDenied()).toBe(false);
    expect(denial.generation()).toBeNull();
    // The read is retried and then finds the denial.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(denial.isDenied()).toBe(true);
    expect(denial.generation()).toBe(2);
  });

  it("unblocks an unknown record on an authorised answer, and probes again if the record then shows a denial", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { backend, fail } = flaky({ generation: 2, denied: true });
    fail.get = 1;
    const denial = new Denial(backend, null, () => true);
    await denial.ready();
    const fetch = vi.fn(() => Promise.resolve(Response.json({ ok: true })));
    vi.stubGlobal("fetch", fetch);
    expect(await denial.probe()).toBe("ok");
    expect(denial.isBlocked()).toBe(false);
    // The record becomes readable: its denial can't be ordered against that answer, so it shows and is
    // checked again; the fresh answer was sent under generation 2 and clears it.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(denial.isDenied()).toBe(false);
    });
    expect(denial.isBlocked()).toBe(false);
  });

  it("keeps a denial it couldn't record apart from the generation, and recovers once storage returns", async () => {
    vi.useFakeTimers();
    const { backend, inner, fail } = flaky({ generation: 3, denied: false });
    const denial = new Denial(backend, null, () => false);
    await denial.ready();
    fail.record = 1;
    await denial.reportDenied();
    expect(denial.isDenied()).toBe(true);
    // No generation is invented for the denial the database never saw.
    expect(denial.generation()).toBe(3);
    // A probe sent after that denial succeeds: the page recovers, and nothing stale is left to write.
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ ok: true })));
    expect(await denial.probe()).toBe("ok");
    expect(denial.isDenied()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await inner.getDenial()).toEqual({ generation: 3, denied: false });
    expect(denial.isDenied()).toBe(false);
  });

  it("writes a denial it couldn't record once storage returns, and a later probe clears it", async () => {
    vi.useFakeTimers();
    const { backend, inner, fail } = flaky({ generation: 3, denied: false });
    const denial = new Denial(backend, null, () => false);
    await denial.ready();
    fail.record = 1;
    const before = denial.stamp();
    await denial.reportDenied();
    // The denial reaches the shared record on the retry, so other tabs and the worker see it.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await inner.getDenial()).toEqual({ generation: 4, denied: true });
    expect(denial.isDenied()).toBe(true);
    // An answer to a request sent before the denial can't clear it.
    await denial.confirmAuthorised(before);
    expect(denial.isDenied()).toBe(true);
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ ok: true })));
    expect(await denial.probe()).toBe("ok");
    expect(denial.isDenied()).toBe(false);
    expect(await inner.getDenial()).toEqual({ generation: 4, denied: false });
  });

  it("keeps a clear it couldn't write for this page, and writes it once storage returns", async () => {
    vi.useFakeTimers();
    const { backend, inner, fail } = flaky({ generation: 5, denied: true });
    const denial = new Denial(backend, null, () => false);
    await denial.ready();
    fail.clear = 1;
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ ok: true })));
    expect(await denial.probe()).toBe("ok");
    expect(denial.isDenied()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await inner.getDenial()).toEqual({ generation: 5, denied: false });
  });
});

describe("probe body and deadline", () => {
  it("doesn't clear the flag on a 200 whose body isn't the Worker's confirmation", async () => {
    const denial = new Denial(memoryDenialBackend({ generation: 1, denied: true }));
    await denial.ready();
    const cut = new Response('{"ok":', { status: 200, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", () => Promise.resolve(cut));
    expect(await denial.probe()).toBe("failed");
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ ok: false })));
    expect(await denial.probe()).toBe("failed");
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 204 })));
    expect(await denial.probe()).toBe("failed");
    expect(denial.isDenied()).toBe(true);
  });

  it("gives up on a 200 or a 403 whose body stalls, at the deadline", async () => {
    vi.useFakeTimers();
    const denial = new Denial(memoryDenialBackend({ generation: 1, denied: true }));
    await denial.ready();
    for (const status of [200, 403]) {
      vi.stubGlobal("fetch", () => Promise.resolve(stalled(status)));
      const probing = denial.probe();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await probing).toBe("offline");
      expect(denial.isDenied()).toBe(true);
      expect(denial.generation()).toBe(1);
    }
  });
});
