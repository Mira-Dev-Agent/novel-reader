import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfflineDb, openDatabase } from "@/src/offline/db.ts";
import { Denial, PROBE_PATH, type DenialChannel } from "@/src/state/denial.ts";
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
    const generation = a.generation();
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
    const before = a.generation();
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
