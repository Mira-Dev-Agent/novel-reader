// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppHint } from "@/src/appUpdate/hint.ts";
import { strings } from "@/src/lib/i18n.ts";
import { reportConnection } from "@/src/state/connection.ts";
import { EPISODE_KEY } from "@/src/state/session.ts";
import { store } from "@/src/state/store.ts";
import { SessionBadge } from "@/src/components/SessionBadge/SessionBadge.tsx";

const t = strings("en");

beforeEach(() => {
  setAppHint({ version: "1.1.0", code: 10100 });
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  store.setSettings({ lang: "en" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setAppHint(null);
  reportConnection("online");
});

describe("sign-in badge", () => {
  it("shows nothing while the connection is fine or only offline", () => {
    render(<SessionBadge />);
    expect(screen.queryByRole("button", { name: t.signedOut })).toBeNull();
    act(() => {
      reportConnection("offline");
    });
    expect(screen.queryByRole("button", { name: t.signedOut })).toBeNull();
  });

  it("appears when the session expires, announces it, and opens Sign in again", () => {
    render(<SessionBadge />);
    act(() => {
      reportConnection("session");
    });
    expect(screen.getByRole("status").textContent).toBe(t.sessionNotice);
    const badge = screen.getByRole("button", { name: t.signedOut });
    expect(screen.queryByRole("menuitem")).toBeNull();
    fireEvent.click(badge);
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menuitem", { name: t.signInAgain })).toBeTruthy();
  });

  it("leaves downloads out of the message outside the Android app", () => {
    setAppHint(null);
    render(<SessionBadge />);
    act(() => {
      reportConnection("session");
    });
    fireEvent.click(screen.getByRole("button", { name: t.signedOut }));
    expect(screen.getAllByText(t.sessionNoticeWeb).length).toBeGreaterThan(0);
  });

  it("Sign in again ends the renewal cooldown before reloading through the sign-in", () => {
    localStorage.setItem(EPISODE_KEY, "1");
    render(<SessionBadge />);
    act(() => {
      reportConnection("session");
    });
    fireEvent.click(screen.getByRole("button", { name: t.signedOut }));
    // jsdom doesn't navigate; the reload itself is the browser's.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("menuitem", { name: t.signInAgain }));
    expect(localStorage.getItem(EPISODE_KEY)).toBeNull();
  });
});
