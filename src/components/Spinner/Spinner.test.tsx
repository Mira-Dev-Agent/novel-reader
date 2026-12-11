// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LoadingStatus } from "@/src/components/Spinner/LoadingStatus.tsx";
import { Spinner } from "@/src/components/Spinner/Spinner.tsx";
import { Status } from "@/src/components/Status/Status.tsx";
import { strings } from "@/src/lib/i18n.ts";

afterEach(() => {
  cleanup();
});

describe("Spinner", () => {
  it("draws a hidden ring with the label as text, and no live region of its own", () => {
    const { container } = render(<Spinner label="Loading" />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByText("Loading")).toBeTruthy();
    expect(container.querySelector("[role], [aria-live]")).toBeNull();
  });

  it("is what the Status loading state shows, announced once by its status role in either language", () => {
    for (const lang of ["en", "ja"] as const) {
      const { container, unmount } = render(<Status lang={lang} />);
      const status = screen.getByRole("status");
      expect(status.textContent).toBe(strings(lang).loading);
      expect(status.querySelector("svg[aria-hidden='true']")).toBeTruthy();
      expect(container.querySelectorAll("[role='status'], [aria-live]")).toHaveLength(1);
      unmount();
    }
  });
});

describe("LoadingStatus", () => {
  it("enters as an empty live region and gets its label a frame later, again each time it turns active", async () => {
    const { rerender } = render(<LoadingStatus label="Loading" active={false} />);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    rerender(<LoadingStatus label="Loading" active />);
    expect(status.textContent).toBe("");
    await waitFor(() => {
      expect(status.textContent).toBe("Loading");
    });
    rerender(<LoadingStatus label="Loading" active={false} />);
    expect(status.textContent).toBe("");
    // Reopened: empty again first, then filled.
    rerender(<LoadingStatus label="Loading" active />);
    expect(status.textContent).toBe("");
    await waitFor(() => {
      expect(status.textContent).toBe("Loading");
    });
  });

  it("starts empty when mounted active, and is filled a frame later", async () => {
    render(<LoadingStatus label="Loading" />);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    await waitFor(() => {
      expect(status.textContent).toBe("Loading");
    });
  });
});
