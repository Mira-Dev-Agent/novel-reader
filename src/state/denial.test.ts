import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfflineDb, openDatabase } from "@/src/offline/db.ts";
import { DENIAL_MESSAGE } from "@/src/lib/refusal.ts";
import {
  Denial,
  PROBE_PATH,
  handleWorkerMessage,
  memoryDenialBackend,
  postToWorker,
  setDenial,
  type DenialBackend,
  type DenialChannel,
} from "@/src/state/denial.ts";
import { reportConnection } from "@/src/state/connection.ts";

/** Tabs of the app over one database, with a stand-in for the BroadcastChannel between them. */
function tabs() {
  const factory = new IDBFactory();
  const handlers = new Set<(observation: string | undefined) => void>();
  const channel = (): DenialChannel => {
    let own: ((observation: string | undefined) => void) | null = null;
    return {
      post: (observation) => {
        for (const handler of handlers)
          if (handler !== own)
            queueMicrotask(() => {
              handler(observation);
            });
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
    await db().recordDenial(crypto.randomUUID());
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
    // Latched at once; the write that records it again follows on its own.
    await vi.waitFor(() => {
      expect(a.generation()).toBe(generation + 1);
    });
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
    recordDenial: (id) => (fail.record-- > 0 ? broken() : inner.recordDenial(id)),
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
    // The first read and the one after the answer both fail.
    fail.get = 2;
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
    expect(await inner.getDenial()).toMatchObject({ generation: 3, denied: false });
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
    expect(await inner.getDenial()).toMatchObject({ generation: 4, denied: true });
    expect(denial.isDenied()).toBe(true);
    // An answer to a request sent before the denial can't clear it.
    await denial.confirmAuthorised(before);
    expect(denial.isDenied()).toBe(true);
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ ok: true })));
    expect(await denial.probe()).toBe("ok");
    expect(denial.isDenied()).toBe(false);
    expect(await inner.getDenial()).toMatchObject({ generation: 4, denied: false });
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
    expect(await inner.getDenial()).toMatchObject({ generation: 5, denied: false });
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

/** A backend over a shared in-memory record whose next calls can be failed or held. */
function controlled(inner: DenialBackend) {
  const fail = { get: 0, record: 0, clear: 0 };
  let hold: Promise<void> | null = null;
  const broken = () => Promise.reject(new DOMException("unavailable", "UnknownError"));
  const held = async <T>(call: () => Promise<T>) => {
    const gate = hold;
    // The transaction runs once the gate opens, as a write queued behind a slow one would.
    if (gate) await gate;
    return call();
  };
  const backend: DenialBackend = {
    getDenial: () => (fail.get-- > 0 ? broken() : held(() => inner.getDenial())),
    recordDenial: (id) => (fail.record-- > 0 ? broken() : held(() => inner.recordDenial(id))),
    clearDenial: (generation) => (fail.clear-- > 0 ? broken() : held(() => inner.clearDenial(generation))),
  };
  /** Holds every following call until the returned function is called. */
  const holdNext = () => {
    let open: () => void = () => undefined;
    hold = new Promise<void>((resolve) => {
      open = resolve;
    });
    return () => {
      hold = null;
      open();
    };
  };
  return { backend, fail, holdNext };
}

/** Two tabs over one in-memory record, with a stand-in BroadcastChannel; tab A's database calls can fail. */
function pair() {
  const record = memoryDenialBackend();
  const handlers = new Map<string, (observation: string | undefined) => void>();
  const channel = (name: string): DenialChannel => ({
    post: (observation) => {
      for (const [other, handler] of handlers)
        if (other !== name)
          queueMicrotask(() => {
            handler(observation);
          });
    },
    listen: (handler) => {
      handlers.set(name, handler);
    },
  });
  const a = controlled(record);
  return {
    record,
    control: a,
    a: new Denial(a.backend, channel("a"), () => false),
    b: new Denial(record, channel("b"), () => false),
  };
}

describe("announced changes and the denial state", () => {
  it("holds stored content back when a change is announced and reading the record fails", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { a, control, record } = pair();
    await a.ready();
    expect(a.isBlocked()).toBe(false);
    control.fail.get = 1;
    // Another context records a denial and announces only that the record changed.
    await record.recordDenial("elsewhere");
    void a.changed();
    // A's read of the record fails: A can't know the denial yet, but it no longer counts its old "allowed".
    await vi.advanceTimersByTimeAsync(0);
    expect(a.isDenied()).toBe(false);
    expect(a.isBlocked()).toBe(true);
    // The read is retried and finds the denial.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.isDenied()).toBe(true);
  });

  it("unblocks after an announcement only on an answer to a request sent after it", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { a, b, control } = pair();
    await a.ready();
    await b.ready();
    const before = a.stamp();
    control.fail.get = 2;
    await b.reportDenied();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.isBlocked()).toBe(true);
    // A request sent before the announcement doesn't count; one sent after it does.
    await a.confirmAuthorised(before);
    expect(a.isBlocked()).toBe(true);
    await a.confirmAuthorised(a.stamp());
    expect(a.isBlocked()).toBe(false);
  });

  it("holds stored content back when a newer generation is announced over a clear this page couldn't write", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { a, b, control, record } = pair();
    await record.recordDenial(crypto.randomUUID());
    await a.ready();
    await b.ready();
    control.fail.clear = 1;
    await a.confirmAuthorised(a.stamp());
    // Clear for this page only: its write failed.
    expect(a.isDenied()).toBe(false);
    expect(a.isBlocked()).toBe(false);
    control.fail.get = 1;
    control.fail.clear = 1;
    await b.reportDenied();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.isBlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(a.isDenied()).toBe(true);
    expect(await record.getDenial()).toMatchObject({ generation: 2, denied: true });
  });
});

describe("a denial and the write that records it", () => {
  it("is denied as soon as the denial is observed, while the write is still pending", async () => {
    const { backend, holdNext } = controlled(memoryDenialBackend());
    const denial = new Denial(backend, null, () => false);
    await denial.ready();
    const open = holdNext();
    const writing = denial.reportDenied();
    expect(denial.isDenied()).toBe(true);
    expect(denial.isBlocked()).toBe(true);
    open();
    await writing;
    expect(denial.isDenied()).toBe(true);
    expect(denial.generation()).toBe(1);
  });

  it("carries a success that arrives during the write to the generation that write produces", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const inner = memoryDenialBackend({ generation: 3, denied: false });
    const { backend, fail, holdNext } = controlled(inner);
    const denial = new Denial(backend, null, () => false);
    await denial.ready();
    fail.record = 1;
    await denial.reportDenied();
    expect(denial.isDenied()).toBe(true);
    // Storage recovers, but the retried write is slow; a probe sent after the denial succeeds meanwhile.
    const open = holdNext();
    await vi.advanceTimersByTimeAsync(1_000);
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ ok: true })));
    expect(await denial.probe()).toBe("ok");
    expect(denial.isDenied()).toBe(false);
    const changes = vi.fn();
    denial.subscribe(changes);
    // The write lands (generation 4) and is cleared at once, without the page going back to denied.
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(denial.isDenied()).toBe(false);
    expect(changes).not.toHaveBeenCalled();
    expect(await inner.getDenial()).toMatchObject({ generation: 4, denied: false });
  });

  it("doesn't carry a success over a denial another tab recorded before this page's write", async () => {
    const inner = memoryDenialBackend({ generation: 3, denied: false });
    const { backend, holdNext } = controlled(inner);
    const denial = new Denial(backend, null, () => false);
    await denial.ready();
    const open = holdNext();
    const writing = denial.reportDenied();
    // Joins the held write, so it is not awaited here.
    void denial.confirmAuthorised(denial.stamp());
    expect(denial.isDenied()).toBe(false);
    // Another tab's denial lands first (its announcement hasn't arrived yet); this page's write is 5.
    await inner.recordDenial(crypto.randomUUID());
    open();
    await writing;
    expect(denial.isDenied()).toBe(true);
    expect(await inner.getDenial()).toMatchObject({ generation: 5, denied: true });
  });
});

describe("worker messages", () => {
  it("latches a denial the worker announces, and writes it", async () => {
    const inner = memoryDenialBackend();
    const denial = new Denial(inner, null, () => false);
    await denial.ready();
    setDenial(denial);
    handleWorkerMessage({ type: DENIAL_MESSAGE, observation: "cover-403" });
    expect(denial.isDenied()).toBe(true);
    await vi.waitFor(async () => {
      expect(await inner.getDenial()).toMatchObject({ generation: 1, denied: true });
    });
    // The worker's own write of the same observation adds nothing.
    expect((await inner.recordDenial("cover-403")).advanced).toBe(false);
    // Hearing it again changes nothing either.
    handleWorkerMessage({ type: DENIAL_MESSAGE, observation: "cover-403" });
    expect(inner.record().generation).toBe(1);
  });

  it("re-reads the record when the worker says a write changed it", async () => {
    const inner = memoryDenialBackend();
    const denial = new Denial(inner, null, () => false);
    await denial.ready();
    setDenial(denial);
    await inner.recordDenial("worker");
    handleWorkerMessage({ type: DENIAL_MESSAGE });
    expect(denial.isBlocked()).toBe(true);
    await vi.waitFor(() => {
      expect(denial.isDenied()).toBe(true);
    });
  });
});

describe("probe sharing", () => {
  it("sends one request for checks asked for while one is running", async () => {
    const denial = new Denial(memoryDenialBackend({ generation: 1, denied: true }), null, () => false);
    await denial.ready();
    const fetch = vi.fn(() => Promise.resolve(Response.json({ ok: true })));
    vi.stubGlobal("fetch", fetch);
    const results = await Promise.all([denial.probe(), denial.probe()]);
    expect(results).toEqual(["ok", "ok"]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("observations between tabs", () => {
  /** Tabs over one in-memory record whose channel stand-in logs every message. */
  function logged() {
    const record = memoryDenialBackend();
    const handlers = new Map<string, (observation: string | undefined) => void>();
    const sent: { from: string; observation: string | undefined }[] = [];
    const channel = (name: string): DenialChannel => ({
      post: (observation) => {
        sent.push({ from: name, observation });
        for (const [other, handler] of handlers)
          if (other !== name)
            queueMicrotask(() => {
              handler(observation);
            });
      },
      listen: (handler) => {
        handlers.set(name, handler);
      },
    });
    return { record, sent, channel };
  }

  it("denies the other tabs at once when the write of a denial stalls, without echoing it", async () => {
    const { record, sent, channel } = logged();
    const slow = controlled(record);
    const a = new Denial(record, channel("a"), () => false);
    const b = new Denial(slow.backend, channel("b"), () => false);
    await a.ready();
    await b.ready();
    // B's database write never finishes.
    slow.holdNext();
    void b.reportDenied("b-403");
    await vi.waitFor(() => {
      expect(a.isDenied()).toBe(true);
    });
    // A writes the observation itself; it is recorded once and A doesn't send it on.
    await vi.waitFor(() => {
      expect(record.record()).toMatchObject({ generation: 1, denied: true, last: "b-403" });
    });
    expect(sent.filter((m) => m.observation === "b-403")).toEqual([{ from: "b", observation: "b-403" }]);
  });

  it("clears a denial another tab recorded first for a request sent after hearing of it", async () => {
    const { record, channel } = logged();
    const a = new Denial(record, channel("a"), () => false);
    const b = new Denial(record, channel("b"), () => false);
    await a.ready();
    await b.ready();
    await b.reportDenied("b-403");
    await vi.waitFor(() => {
      expect(a.isDenied()).toBe(true);
    });
    // A request A sent after hearing of the denial, but stamped before A saw its generation.
    const stamp = { ...a.stamp(), generation: 0 };
    await a.confirmAuthorised(stamp);
    expect(a.isDenied()).toBe(false);
    expect(record.record()).toMatchObject({ generation: 1, denied: false });
  });
});

describe("redundant clears", () => {
  it("doesn't announce a clear that found the denial cleared already", async () => {
    const record = memoryDenialBackend({ generation: 1, denied: true, last: "x:1", recorded: { x: 1 } });
    const sent: (string | undefined)[] = [];
    const first = new Denial(record, null, () => false);
    const second = new Denial(
      record,
      { post: (observation) => sent.push(observation), listen: () => undefined },
      () => false,
    );
    await first.ready();
    await second.ready();
    await first.confirmAuthorised(first.stamp());
    expect(record.record()).toMatchObject({ generation: 1, denied: false });
    // The second tab's own success clears the same generation again: nothing written, nothing sent.
    await second.confirmAuthorised(second.stamp());
    expect(second.isDenied()).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("observations sent to the worker", () => {
  it("posts an observation straight to the controlling worker", () => {
    const postMessage = vi.fn();
    vi.stubGlobal("navigator", { serviceWorker: { controller: { postMessage } } });
    postToWorker("page:1");
    expect(postMessage).toHaveBeenCalledWith({ type: DENIAL_MESSAGE, observation: "page:1" });
  });

  it("still sends a page's observation to the worker when the channel is missing or throws", async () => {
    const throwing: DenialChannel = {
      post: () => {
        throw new Error("closed");
      },
      listen: () => undefined,
    };
    for (const channel of [null, throwing]) {
      const toWorker = vi.fn();
      const denial = new Denial(memoryDenialBackend(), channel, () => false, toWorker);
      await denial.reportDenied("page:1");
      expect(toWorker).toHaveBeenCalledWith("page:1");
    }
  });

  it("does nothing without a controlling worker", () => {
    vi.stubGlobal("navigator", { serviceWorker: { controller: null } });
    expect(() => {
      postToWorker("page:1");
    }).not.toThrow();
  });
});
