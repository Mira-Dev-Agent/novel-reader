// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { richOf } from "@/shared/content.ts";
import type { Block, Lang } from "@/shared/schema.ts";
import { AnchorScope, firstAnchors, footnoteIndex } from "@/src/components/blocks/anchors.tsx";
import { Blocks } from "@/src/components/blocks/Blocks.tsx";
import tl from "@/src/components/blocks/tl.module.css";
import { TlTip } from "@/src/components/TlTip/TlTip.tsx";

afterEach(cleanup);

const blocks: Block[] = [
  {
    t: "p",
    c: [
      { k: "t", text: "A claim" },
      { k: "fn", n: 1 },
      { k: "t", text: " and another" },
      { k: "fn", n: 1 },
      { k: "t", text: " and a stray marker" },
      { k: "fn", n: 7 },
    ],
  },
  {
    t: "notes",
    items: [
      { n: 1, c: [{ k: "t", text: "The source of the claim." }] },
      { c: [{ k: "t", text: "An unnumbered aside." }] },
    ],
  },
];

/** The chapter text as ChapterText assembles it: the blocks, the footnote index and the tip. */
function Chapter({ lang = "en" }: { lang?: Lang }) {
  const root = useRef<HTMLDivElement>(null);
  const { text, footnotes } = richOf(blocks);
  const index = footnoteIndex(lang, text, footnotes);
  return (
    <AnchorScope anchors={firstAnchors([...text, ...footnotes.map((f) => f.c)])} footnotes={index}>
      <div ref={root}>
        <Blocks blocks={blocks} lang={lang} />
      </div>
      <TlTip root={root} notes={[]} footnotes={index.text} lang={lang} />
    </AnchorScope>
  );
}

const tip = (container: HTMLElement) => container.querySelector<HTMLElement>(`.${tl.tlTip}`);

describe("author footnotes", () => {
  it("renders numbered markers as named buttons, giving only the first one its id", () => {
    const { container } = render(<Chapter />);
    const markers = screen.getAllByRole("button", { name: "Footnote 1" });
    expect(markers).toHaveLength(2);
    expect(markers[0]?.id).toBe("fnref-1");
    expect(markers[1]?.id).toBe("");
    // A marker without footnote text stays a plain number.
    expect(screen.queryByRole("button", { name: "Footnote 7" })).toBeNull();
    expect(container.textContent).toContain("stray marker7");
  });

  it("links the list entry back to its first marker, leaving unnumbered entries alone", () => {
    const { container } = render(<Chapter />);
    const entry = container.querySelector("#fn-1");
    expect(entry?.textContent).toContain("The source of the claim.");
    expect(entry?.querySelector("a")?.getAttribute("href")).toBe("#fnref-1");
    expect(screen.getByRole("link", { name: "Back to text" })).toBeTruthy();
    const aside = screen.getByText("An unnumbered aside.").closest("div");
    expect(aside?.id).toBe("");
    expect(aside?.querySelector("a")).toBeNull();
  });

  it("opens the footnote in the tip on a click and closes it on a second click", () => {
    const { container } = render(<Chapter />);
    const marker = screen.getAllByRole("button", { name: "Footnote 1" })[0];
    if (!marker) throw new Error("no marker");
    fireEvent.click(marker);
    const popup = screen.getByRole("dialog", { name: "Footnote 1" });
    expect(popup.textContent).toContain("The source of the claim.");
    expect(screen.getByRole("link", { name: "Go to footnote" }).getAttribute("href")).toBe("#fn-1");
    expect(marker.getAttribute("aria-expanded")).toBe("true");
    expect(marker.getAttribute("aria-controls")).toBe(popup.id);
    fireEvent.click(marker);
    expect(tip(container)?.classList.contains(tl.on)).toBe(false);
    expect(marker.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on a press outside, on Escape, and when following its link", () => {
    const { container } = render(<Chapter />);
    const marker = screen.getAllByRole("button", { name: "Footnote 1" })[0];
    if (!marker) throw new Error("no marker");
    const isOpen = () => tip(container)?.classList.contains(tl.on);

    fireEvent.click(marker);
    act(() => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    });
    expect(isOpen()).toBe(false);

    fireEvent.click(marker);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(isOpen()).toBe(false);

    fireEvent.click(marker);
    fireEvent.click(screen.getByRole("link", { name: "Go to footnote" }));
    expect(isOpen()).toBe(false);
  });

  it("names markers in Japanese in the Japanese view", () => {
    render(<Chapter lang="ja" />);
    expect(screen.getAllByRole("button", { name: "脚注1" })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "脚注1" })[0] as HTMLElement);
    expect(screen.getByRole("link", { name: "脚注へ" })).toBeTruthy();
  });
});
