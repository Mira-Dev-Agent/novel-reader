// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeAppServer, manifestFor, type FakeAppServer } from "@/src/appUpdate/testServer.ts";
import { memoryLocks } from "@/src/offline/locks.ts";

/*
 * Two tabs of the reader share localStorage and the origin's Web Locks but nothing else. Each tab here is a
 * fresh copy of the update modules (vi.resetModules), so their in-page guards are separate, while both see
 * the same localStorage and one lock manager standing in for `navigator.locks`.
 */

const A_110 = await manifestFor("1.1.0", new Uint8Array([1, 2, 3, 4]));
let server: FakeAppServer;
/** The lock manager the test's tabs share, standing in for `navigator.locks`. */
let locks: ReturnType<typeof memoryLocks>;
/** The lock a daily check claims its attempt under (state.ts CHECK_LOCK). */
const CHECK_LOCK_NAME = "novel-reader-app-update-check";

async function openTab() {
  vi.resetModules();
  const hint = await import("@/src/appUpdate/hint.ts");
  const denial = await import("@/src/state/denial.ts");
  const state = await import("@/src/appUpdate/state.ts");
  hint.setAppHint({ version: "1.0.0", code: 10000 });
  denial.setDenial(new denial.Denial(denial.memoryDenialBackend()));
  state.resetAppUpdate(() => undefined);
  return state;
}

const latestRequests = () => server.requests.filter((path) => path === "/api/app/android/latest");

beforeEach(() => {
  localStorage.clear();
  locks = memoryLocks();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (name: string, task: () => Promise<unknown>) => locks.request(name, task),
      query: () => Promise.resolve({ held: [], pending: [] }),
    },
  });
  server = fakeAppServer(A_110, null);
  vi.stubGlobal("fetch", server.fetch);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "locks");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("daily app update check across tabs", () => {
  it("sends one request when two tabs check at the same time", async () => {
    const first = await openTab();
    const second = await openTab();
    const now = 1_800_000_000_000;
    await Promise.all([first.checkDaily(() => now), second.checkDaily(() => now)]);
    expect(latestRequests()).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(first.LAST_CHECK_KEY) ?? "null")).toEqual({ at: now });
  });

  it("doesn't start a second request while another tab's check is still out", async () => {
    const first = await openTab();
    const second = await openTab();
    const now = 1_800_000_000_000;
    let answer: () => void = () => undefined;
    server.next.latest = () =>
      new Promise<Response>((resolve) => {
        answer = () => {
          resolve(Response.json(A_110));
        };
      });
    const running = first.checkDaily(() => now);
    await vi.waitFor(() => {
      expect(latestRequests()).toHaveLength(1);
    });
    await second.checkDaily(() => now + 1000);
    answer();
    await running;
    expect(latestRequests()).toHaveLength(1);
  });

  it("counts a failed attempt as the day's check in every tab", async () => {
    const first = await openTab();
    const second = await openTab();
    const now = 1_800_000_000_000;
    server.next.latest = () => Response.json({ error: "upstream_unavailable" }, { status: 502 });
    await first.checkDaily(() => now);
    await second.checkDaily(() => now + 1000);
    expect(latestRequests()).toHaveLength(1);
    await second.checkDaily(() => now + first.CHECK_INTERVAL_MS - 1);
    expect(latestRequests()).toHaveLength(1);
    await second.checkDaily(() => now + first.CHECK_INTERVAL_MS);
    expect(latestRequests()).toHaveLength(2);
  });

  it("reads the clock after waiting for the lock, so another tab's check made meanwhile counts", async () => {
    const tab = await openTab();
    let clock = 1_800_000_000_000;
    // Another tab holds the lock while it records a successful check a little later.
    let release: () => void = () => undefined;
    const held = locks.request(CHECK_LOCK_NAME, () => new Promise<void>((resolve) => (release = resolve)));
    const waiting = tab.checkDaily(() => clock);
    await new Promise((resolve) => setTimeout(resolve, 0));
    clock += 2000;
    localStorage.setItem(tab.LAST_CHECK_KEY, JSON.stringify({ at: clock - 1000 }));
    release();
    await held;
    await waiting;
    expect(latestRequests()).toHaveLength(0);
  });
});
