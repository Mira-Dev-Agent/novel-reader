// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strings } from "@/src/lib/i18n.ts";
import { reportConnection } from "@/src/state/connection.ts";
import { EPISODE_KEY } from "@/src/state/session.ts";
import { store } from "@/src/state/store.ts";
import { Notices } from "@/src/components/Notices/Notices.tsx";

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
