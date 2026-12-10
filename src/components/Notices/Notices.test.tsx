// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strings } from "@/src/lib/i18n.ts";
import { reportConnection } from "@/src/state/connection.ts";
import { EPISODE_KEY } from "@/src/state/session.ts";
import { store } from "@/src/state/store.ts";
import { Notices } from "@/src/components/Notices/Notices.tsx";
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

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  store.setSettings({ lang: "en" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  reportConnection("online");
});

describe("connection notices", () => {
  it("offers Sign in again for an expired session", () => {
    render(<Notices />);
    act(() => {
      reportConnection("session");
    });
    expect(screen.getByText(t.sessionNotice)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.signInAgain })).toBeTruthy();
  });
});

describe("connection notices outside the Android app", () => {
  it("say offline or expired without mentioning downloads, keeping Sign in again", () => {
    setAppHint(null);
    render(<Notices />);
    act(() => {
      reportConnection("offline");
    });
    expect(screen.getByText(t.offlineNoticeWeb)).toBeTruthy();
    act(() => {
      reportConnection("session");
    });
    expect(screen.getByText(t.sessionNoticeWeb)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.signInAgain })).toBeTruthy();
  });
});

describe("Sign in again", () => {
  it("ends the renewal cooldown before reloading through the sign-in", () => {
    localStorage.setItem(EPISODE_KEY, "1");
    render(<Notices />);
    act(() => {
      reportConnection("session");
    });
    // jsdom doesn't navigate; the reload itself is the browser's.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("button", { name: t.signInAgain }));
    expect(localStorage.getItem(EPISODE_KEY)).toBeNull();
  });
});
