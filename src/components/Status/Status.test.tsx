// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContentError } from "@/src/lib/content.ts";
import { strings } from "@/src/lib/i18n.ts";
import { EPISODE_KEY } from "@/src/state/session.ts";
import { Status } from "@/src/components/Status/Status.tsx";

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

describe("Status sign-in", () => {
  it("ends the renewal cooldown when Sign in again is pressed for an expired session", () => {
    localStorage.setItem(EPISODE_KEY, "1");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<Status error={new ContentError("session", "expired")} lang="en" />);
    fireEvent.click(screen.getByRole("button", { name: t.signInAgain }));
    expect(localStorage.getItem(EPISODE_KEY)).toBeNull();
  });
});
