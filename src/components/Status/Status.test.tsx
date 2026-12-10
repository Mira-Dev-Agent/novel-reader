// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentError } from "@/src/lib/content.ts";
import { strings } from "@/src/lib/i18n.ts";
import { EPISODE_KEY } from "@/src/state/session.ts";
import { Status } from "@/src/components/Status/Status.tsx";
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

afterEach(() => {
  cleanup();
});

describe("Status", () => {
  it("says access is refused, offering only an in-page retry", () => {
    const retry = vi.fn();
    render(<Status error={new ContentError("denied", "HTTP 403")} retry={retry} lang="en" />);
    expect(screen.getByText(t.denied)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.signInAgain })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("Status outside the Android app", () => {
  it("doesn't mention downloads, and keeps the sign-in and retry actions", () => {
    setAppHint(null);
    const retry = vi.fn();
    const { unmount } = render(
      <Status error={new ContentError("offline", "offline")} retry={retry} lang="en" />,
    );
    expect(screen.getByText(t.offlineError)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    expect(retry).toHaveBeenCalledTimes(1);
    unmount();
    const session = render(<Status error={new ContentError("session", "expired")} lang="en" />);
    expect(screen.getByText(t.sessionExpiredWeb)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.signInAgain })).toBeTruthy();
    session.unmount();
    render(<Status error={new ContentError("denied", "HTTP 403")} retry={retry} lang="en" />);
    expect(screen.getByText(t.deniedWeb)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.retry })).toBeTruthy();
    for (const text of [t.offlineError, t.sessionExpiredWeb, t.deniedWeb, ...webStrings("ja")])
      expect(text).not.toMatch(/download|ダウンロード/i);
  });
});

/** The browser wording in a language, to check none of it mentions downloads. */
const webStrings = (lang: "en" | "ja") => {
  const s = strings(lang);
  return [s.offlineError, s.sessionExpiredWeb, s.deniedWeb, s.offlineNoticeWeb, s.sessionNoticeWeb];
};

describe("Status sign-in", () => {
  it("ends the renewal cooldown when Sign in again is pressed for an expired session", () => {
    localStorage.setItem(EPISODE_KEY, "1");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<Status error={new ContentError("session", "expired")} lang="en" />);
    fireEvent.click(screen.getByRole("button", { name: t.signInAgain }));
    expect(localStorage.getItem(EPISODE_KEY)).toBeNull();
  });
});
