// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION } from "@/shared/schema.ts";
import { clearContentCache } from "@/src/lib/content.ts";
import { APP_NAME, strings } from "@/src/lib/i18n.ts";
import { Denial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { reportConnection } from "@/src/state/connection.ts";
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

describe("App's expiry announcement", () => {
  afterEach(() => {
    reportConnection("online");
  });

  it("keeps one status region across the denial screen and the pages, filled while the session is expired", async () => {
    await act(async () => {
      render(<App />);
      await Promise.resolve();
    });
    const region = () =>
      screen.getAllByRole("status").find((el) => el.hasAttribute("lang") || el.textContent === "");
    const first = region();
    expect(first?.textContent).toBe("");
    act(() => {
      reportConnection("session");
    });
    expect(screen.getByText(t.sessionNotice, { selector: '[role="status"]' })).toBe(first);

    probe = () => Response.json({ ok: true });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t.retry }));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(screen.queryByText(t.denied)).toBeNull();
    });
    // The successful check ended the expiry; the pages replaced the denial screen under the same, now empty, region.
    expect(first?.isConnected).toBe(true);
    expect(first?.textContent).toBe("");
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
    await vi.waitFor(() => {
      expect(requests.filter((url) => url === "/api/me")).toHaveLength(1);
    });
    // The authorised answer unblocks sync and stored copies although the record is still unreadable.
    await vi.waitFor(() => {
      expect(denial.isBlocked()).toBe(false);
    });
    online.mockRestore();
  });
});

describe("App without a working library", () => {
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    slug: "sample",
    aliases: [],
    title: { en: "Sample Novel", ja: "サンプル" },
    volumes: [],
    chapters: [] as unknown[],
  };
  const entry = (slug: string, en: string) => ({
    slug,
    aliases: [],
    title: { en, ja: en },
    chapterCount: 0,
    translatedCount: 0,
  });

  beforeEach(async () => {
    const allowed = new Denial(memoryDenialBackend({ generation: 1, denied: false }));
    await allowed.ready();
    setDenial(allowed);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
  });

  const serve = (library: () => Response) => {
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "/api/content/library.json") return Promise.resolve(library());
      if (url === "/api/content/novels/sample/novel.json") return Promise.resolve(Response.json(manifest));
      return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
    });
  };

  it("shows a novel's contents page while the library fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    serve(() => new Response("not json", { status: 200 }));
    history.replaceState(null, "", "/sample");
    render(<App />);
    expect((await screen.findAllByText("Sample Novel")).length).toBeGreaterThan(0);
  });

  it("shows a novel's contents page while the library is still loading", async () => {
    serve(() => new Response(new ReadableStream()));
    history.replaceState(null, "", "/sample");
    render(<App />);
    expect((await screen.findAllByText("Sample Novel")).length).toBeGreaterThan(0);
  });

  it("shows the Downloads page while the library fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    serve(() => Response.json({ schemaVersion: SCHEMA_VERSION }));
    history.replaceState(null, "", "/downloads");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: t.downloads })).toBeTruthy();
  });

  it("hides only the card of a library entry that breaks the format", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    serve(() =>
      Response.json({
        schemaVersion: SCHEMA_VERSION,
        novels: [entry("first", "First Novel"), { slug: "broken" }, null, entry("second", "Second Novel")],
      }),
    );
    render(<App />);
    expect((await screen.findAllByText("First Novel")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Second Novel").length).toBeGreaterThan(0);
  });

  it("keeps a chapter reachable when the manifest also holds a broken entry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    manifest.chapters = [
      null,
      { id: "001", no: "1", title: { en: "Opening", ja: "始まり" }, langs: [] },
    ] as never;
    serve(() => new Response("not json", { status: 200 }));
    history.replaceState(null, "", "/sample/chapters/001");
    render(<App />);
    expect((await screen.findAllByText(/Opening/)).length).toBeGreaterThan(0);
    manifest.chapters = [];
  });

  it("keeps an exact slug whose library entry is broken over another entry's alias", async () => {
    serve(() =>
      Response.json({
        schemaVersion: SCHEMA_VERSION,
        novels: [
          { ...entry("other", "Other"), aliases: ["sample"] },
          { slug: "sample", title: 5 },
        ],
      }),
    );
    history.replaceState(null, "", "/sample");
    render(<App />);
    expect((await screen.findAllByText("Sample Novel")).length).toBeGreaterThan(0);
    await Promise.resolve();
    expect(location.pathname).toBe("/sample");
  });

  it("redirects an alias once the library maps it", async () => {
    serve(() =>
      Response.json({
        schemaVersion: SCHEMA_VERSION,
        novels: [{ ...entry("sample", "Sample Novel"), aliases: ["old-name"] }],
      }),
    );
    history.replaceState(null, "", "/old-name");
    render(<App />);
    expect((await screen.findAllByText("Sample Novel")).length).toBeGreaterThan(0);
    expect(location.pathname).toBe("/sample");
  });
});
