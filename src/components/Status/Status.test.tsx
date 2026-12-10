// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContentError } from "@/src/lib/content.ts";
import { strings } from "@/src/lib/i18n.ts";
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
