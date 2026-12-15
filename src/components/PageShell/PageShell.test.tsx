// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { savedScroll } from "@/src/lib/scroll.ts";

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("PageShell", () => {
  it("keeps the position, keyed, on the entry a note link leaves, even when never scrolled", () => {
    render(
      <PageShell bar={null} ownsScroll scrollKey="001/en">
        <a
          href="#tl-1"
          onClick={(event) => {
            event.preventDefault();
          }}
        >
          note
        </a>
      </PageShell>,
    );
    expect(savedScroll("001/en")).toBeNull();
    fireEvent.click(screen.getByText("note"));
    expect(savedScroll("001/en")).toBe(0);
    expect(savedScroll("001/ja")).toBeNull();
  });
});
