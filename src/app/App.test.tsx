// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION } from "@/shared/schema.ts";
import { clearContentCache } from "@/src/lib/content.ts";
import { APP_NAME, strings } from "@/src/lib/i18n.ts";
import { Denial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { store } from "@/src/state/store.ts";
import { getSession } from "@/src/state/session.ts";
import { downloads } from "@/src/offline/downloads.ts";
import { App } from "@/src/app/App.tsx";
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

const t = strings("en");
let probe: () => Response;
let requests: string[];

beforeEach(async () => {
  clearContentCache();
  store.setSettings({ lang: "en" });
  requests = [];
  probe = () => Response.json({ error: "forbidden" }, { status: 403 });
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    if (url === "/api/me") return Promise.resolve(probe());
    if (url === "/api/content/library.json")
      return Promise.resolve(Response.json({ schemaVersion: SCHEMA_VERSION, novels: [] }));
    return Promise.reject(new TypeError("offline"));
  });
  const denial = new Denial(memoryDenialBackend({ generation: 1, denied: true }));
  await denial.ready();
  setDenial(denial);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App while the account is refused", () => {
  it("shows only the denial screen, checks once on load, and shows the pages once Try again succeeds", async () => {
    await act(async () => {
      render(<App />);
      await Promise.resolve();
    });
    expect(screen.getByText(t.denied)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.useAnotherAccount })).toBeTruthy();
    // The load-time check went out; no content was asked for.
    await vi.waitFor(() => {
      expect(requests).toEqual(["/api/me"]);
    });
    expect(screen.queryByText(t.loading)).toBeNull();

    probe = () => Response.json({ ok: true });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t.retry }));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(screen.queryByText(t.denied)).toBeNull();
    });
    await vi.waitFor(() => {
      expect(requests).toContain("/api/content/library.json");
    });
  });
});

describe("App outside the Android app", () => {
  it("shows the denial without mentioning downloads", async () => {
    setAppHint(null);
    await act(async () => {
      render(<App />);
      await Promise.resolve();
    });
    expect(screen.getByText(t.deniedWeb)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.useAnotherAccount })).toBeTruthy();
  });

  it("shows the library at /downloads, and the Downloads page inside the app", async () => {
    // The account check (the store's, at start) finds the account allowed.
    probe = () => Response.json({ ok: true }, { headers: { "x-sync-scope": "owner" } });
    const allowed = new Denial(memoryDenialBackend({ generation: 1, denied: false }));
    await allowed.ready();
    setDenial(allowed);
    history.replaceState(null, "", "/downloads");
    setAppHint(null);
    const first = render(<App />);
    await vi.waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: APP_NAME })).toBeTruthy();
    });
    expect(screen.queryByRole("heading", { level: 1, name: t.downloads })).toBeNull();
    first.unmount();
    setAppHint(IN_APP);
    render(<App />);
    await vi.waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: t.downloads })).toBeTruthy();
    });
    history.replaceState(null, "", "/");
  });
});

describe("App after a session renewal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const [where, hint, resumes] of [
    ["inside the Android app", IN_APP, true],
    ["outside the Android app", null, false],
  ] as const) {
    it(`wakes sync, and resumes stopped downloads only inside the app (${where})`, async () => {
      setAppHint(hint);
      const session = getSession();
      let renewed: () => void = () => undefined;
      vi.spyOn(session, "start").mockReturnValue(() => undefined);
      vi.spyOn(session, "onRenewed").mockImplementation((handler) => {
        renewed = handler;
        return () => undefined;
      });
      const wake = vi.spyOn(store, "wake").mockResolvedValue(undefined);
      const resume = vi.spyOn(downloads, "resumeSessionStops").mockImplementation(() => undefined);
      await act(async () => {
        render(<App />);
        await Promise.resolve();
      });
      // Nothing ran at mount, so the calls counted below come from the renewal itself.
      expect(wake).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      renewed();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(resumes ? 1 : 0);
    });
  }
});

describe("App while the denial record can't be read", () => {
  it("checks with the server on reconnecting after opening offline", async () => {
    const backend = memoryDenialBackend();
    const denial = new Denial({ ...backend, getDenial: () => Promise.reject(new Error("unreadable")) });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await denial.ready();
    setDenial(denial);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    probe = () => Response.json({ ok: true });
    // Offline: every request fails until the connection returns.
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!navigator.onLine) return Promise.reject(new TypeError("offline"));
      requests.push(url);
      return Promise.resolve(url === "/api/me" ? probe() : new Response(null, { status: 503 }));
    });
    await act(async () => {
      render(<App />);
      await Promise.resolve();
    });
    expect(requests).not.toContain("/api/me");
    expect(denial.isBlocked()).toBe(true);
    online.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    // The denial probe runs once despite two "online" events; the store's own account check may add one more.
    await vi.waitFor(() => {
      expect(requests.filter((url) => url === "/api/me").length).toBeGreaterThanOrEqual(1);
    });
    expect(requests.filter((url) => url === "/api/me").length).toBeLessThanOrEqual(2);
    // The authorised answer unblocks sync and stored copies although the record is still unreadable.
    await vi.waitFor(() => {
      expect(denial.isBlocked()).toBe(false);
    });
    online.mockRestore();
  });
});
