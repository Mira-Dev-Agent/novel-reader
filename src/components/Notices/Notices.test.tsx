// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strings } from "@/src/lib/i18n.ts";
import { reportConnection } from "@/src/state/connection.ts";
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
  it("leave an expired session to the top bar's badge", () => {
    const { container } = render(<Notices />);
    act(() => {
      reportConnection("session");
    });
    expect(container.textContent).toBe("");
    expect(screen.queryByRole("button", { name: t.signInAgain })).toBeNull();
  });
});

describe("connection notices outside the Android app", () => {
  it("say offline without mentioning downloads", () => {
    setAppHint(null);
    render(<Notices />);
    act(() => {
      reportConnection("offline");
    });
    expect(screen.getByText(t.offlineNoticeWeb)).toBeTruthy();
  });
});
