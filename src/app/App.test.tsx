// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION } from "@/shared/schema.ts";
import { clearContentCache } from "@/src/lib/content.ts";
import { strings } from "@/src/lib/i18n.ts";
import { Denial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { store } from "@/src/state/store.ts";
import { App } from "@/src/app/App.tsx";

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
