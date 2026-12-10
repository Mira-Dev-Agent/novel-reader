// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strings } from "@/src/lib/i18n.ts";
import { reportConnection } from "@/src/state/connection.ts";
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

  it("says access is refused without offering a reload that would be refused again", () => {
    render(<Notices />);
    act(() => {
      reportConnection("denied");
    });
    expect(screen.getByText(t.deniedNotice)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
