// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { richOf } from "@/shared/content.ts";
import type { Block, Lang, TlNote } from "@/shared/schema.ts";
import { AnchorScope, firstAnchors, footnoteIndex } from "@/src/components/blocks/anchors.tsx";
import { Blocks } from "@/src/components/blocks/Blocks.tsx";
import tl from "@/src/components/blocks/tl.module.css";
import { TlTip } from "@/src/components/TlTip/TlTip.tsx";

afterEach(cleanup);

const text: Block = {
  t: "p",
  c: [
    { k: "t", text: "A claim" },
    { k: "fn", n: 1 },
    { k: "t", text: " and another" },
    { k: "fn", n: 1 },
    { k: "t", text: " about a " },
    { k: "tl", n: 1, text: "senpai" },
    { k: "t", text: " and a stray marker" },
    { k: "fn", n: 7 },
  ],
};
const notes: Block = {
  t: "notes",
  items: [
    { n: 1, c: [{ k: "t", text: "The source of the claim." }] },
    { c: [{ k: "t", text: "An unnumbered aside." }] },
    { n: 1, c: [{ k: "t", text: "A repeated number." }] },
  ],
};
const tlNotes: TlNote[] = [
  { n: 1, term: [{ k: "t", text: "senpai" }], note: [{ k: "t", text: "An upperclassman." }] },
];

/**
 * The chapter text as ChapterText assembles it: the blocks, the footnote index and the tip. `collapsed` puts
 * the text or the footnote list inside a closed `<details>`, as a foreword or afterword is.
 */
function Chapter({
  lang = "en",
  textLang = lang,
  collapsed,
}: {
  lang?: Lang;
  textLang?: string;
  collapsed?: "text" | "notes";
}) {
  const root = useRef<HTMLDivElement>(null);
  const { text: lines, footnotes } = richOf([text, notes]);
  const index = footnoteIndex(lang, lines, footnotes);
  const part = (block: Block, which: "text" | "notes") =>
    collapsed === which ? (
      <details data-testid={which}>
        <summary>{which}</summary>
        <Blocks blocks={[block]} lang={lang} />
      </details>
    ) : (
      <Blocks blocks={[block]} lang={lang} />
    );
  return (
    <AnchorScope anchors={firstAnchors([...lines, ...footnotes.map((f) => f.c)])} footnotes={index}>
      <div ref={root}>
        {part(text, "text")}
        {part(notes, "notes")}
      </div>
      <TlTip root={root} notes={tlNotes} footnotes={index.text} lang={lang} textLang={textLang} />
    </AnchorScope>
  );
}

const tipOf = (container: HTMLElement) => container.querySelector<HTMLElement>(`.${tl.tlTip}`);
const isOpen = (container: HTMLElement) => tipOf(container)?.classList.contains(tl.on) ?? false;
const markers = (name = "Footnote 1") => screen.getAllByRole("button", { name });
const first = (name?: string) => markers(name)[0] as HTMLElement;
/** A mouse click (one press) and a keyboard activation (Enter or Space give a click with detail 0). */
const press = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const activate = (el: HTMLElement) => fireEvent.click(el, { detail: 0 });

describe("translator's notes", () => {
  const words = () => screen.getByText("senpai").closest<HTMLElement>("[data-tl]") as HTMLElement;

  it("shows the note again when its focused words are pressed after a scroll hid it", () => {
    const { container } = render(<Chapter />);
    // A tap focuses the words, which shows the note.
    act(() => {
      words().focus();
    });
    expect(isOpen(container)).toBe(true);
    // Dragging scrolls the page, which hides the note while the words keep focus.
    fireEvent.scroll(document);
    expect(isOpen(container)).toBe(false);
    expect(document.activeElement).toBe(words());
    // The next tap gives no new focus event; its click shows the note again.
    fireEvent.click(words(), { detail: 1 });
    expect(isOpen(container)).toBe(true);
    expect(tipOf(container)?.textContent).toContain("An upperclassman.");
  });

  it("leaves a press on the note number to its link", () => {
    const { container } = render(<Chapter />);
    fireEvent.click(screen.getByRole("link", { name: "1" }), { detail: 1 });
    expect(isOpen(container)).toBe(false);
  });
});

describe("author footnotes", () => {
  it("renders numbered markers as named buttons, giving only the first one its id", () => {
    const { container } = render(<Chapter />);
    expect(markers()).toHaveLength(2);
    expect(markers()[0]?.id).toBe("fnref-1");
    expect(markers()[1]?.id).toBe("");
    // A marker without footnote text stays a plain number.
    expect(screen.queryByRole("button", { name: "Footnote 7" })).toBeNull();
    expect(container.textContent).toContain("stray marker7");
  });

  it("links the first entry of a number back to its first marker, leaving others alone", () => {
    const { container } = render(<Chapter />);
    expect(container.querySelectorAll("#fn-1")).toHaveLength(1);
    const entry = container.querySelector("#fn-1");
    expect(entry?.textContent).toContain("The source of the claim.");
    expect(entry?.querySelector("a")?.getAttribute("href")).toBe("#fnref-1");
    expect(screen.getAllByRole("link", { name: "Back to text" })).toHaveLength(1);
    for (const other of ["An unnumbered aside.", "A repeated number."]) {
      const div = screen.getByText(other).closest("div");
      expect(div?.id).toBe("");
      expect(div?.querySelector("a")).toBeNull();
    }
  });

  it("tags its interface text with the interface language and leaves the note text to the article", () => {
    render(
      <article lang="zh-Hans">
        <Chapter textLang="zh-Hans" />
      </article>,
    );
    expect(first().getAttribute("lang")).toBe("en");
    press(first());
    const popup = screen.getByRole("dialog", { name: "Footnote 1" });
    expect(popup.getAttribute("lang")).toBe("en");
    expect(screen.getByRole("link", { name: "Go to footnote" }).closest("[lang]")).toBe(popup);
    const prose = [...popup.querySelectorAll("span[lang]")].find((s) =>
      s.textContent.includes("The source of the claim."),
    );
    expect(prose?.getAttribute("lang")).toBe("zh-Hans");
  });

  it("opens the footnote on a click and closes it on a second click", () => {
    const { container } = render(<Chapter />);
    press(first());
    const popup = screen.getByRole("dialog", { name: "Footnote 1" });
    // A repeated number shows the first entry's text.
    expect(popup.textContent).toContain("The source of the claim.");
    expect(screen.getByRole("link", { name: "Go to footnote" }).getAttribute("href")).toBe("#fn-1");
    expect(first().getAttribute("aria-expanded")).toBe("true");
    expect(first().getAttribute("aria-controls")).toBe(popup.id);
    // A mouse click leaves focus where it was.
    expect(document.activeElement).not.toBe(screen.getByRole("link", { name: "Go to footnote" }));
    press(first());
    expect(isOpen(container)).toBe(false);
    expect(first().getAttribute("aria-expanded")).toBe("false");
  });

  it("marks only the marker that opened the tip as expanded", () => {
    render(<Chapter />);
    const [a, b] = markers() as [HTMLElement, HTMLElement];
    press(a);
    press(b);
    expect(a.getAttribute("aria-expanded")).toBe("false");
    expect(b.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog").textContent).toContain("The source of the claim.");
  });

  it.each(["Enter", " "])("moves focus into the tip when opened with %j, and back on Escape", (key) => {
    const { container } = render(<Chapter />);
    const marker = first();
    marker.focus();
    fireEvent.keyDown(marker, { key });
    activate(marker);
    const link = screen.getByRole("link", { name: "Go to footnote" });
    expect(document.activeElement).toBe(link);
    expect(isOpen(container)).toBe(true);
    fireEvent.keyDown(link, { key: "Escape" });
    expect(isOpen(container)).toBe(false);
    expect(document.activeElement).toBe(marker);
  });

  it("closes when focus tabs out of the tip", () => {
    const { container } = render(<Chapter />);
    activate(first());
    const link = screen.getByRole("link", { name: "Go to footnote" });
    fireEvent.focusOut(link, { relatedTarget: markers()[1] });
    expect(isOpen(container)).toBe(false);
  });

  it("closes on a press outside, on Escape, and when following its link", () => {
    const { container } = render(<Chapter />);
    press(first());
    act(() => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    });
    expect(isOpen(container)).toBe(false);

    press(first());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(isOpen(container)).toBe(false);

    press(first());
    fireEvent.click(screen.getByRole("link", { name: "Go to footnote" }));
    expect(isOpen(container)).toBe(false);
  });

  it("switches between a translator's note and a footnote", () => {
    const { container } = render(<Chapter />);
    const noted = container.querySelector<HTMLElement>(`.${tl.tl}`);
    if (!noted) throw new Error("no note anchor");
    fireEvent.focusIn(noted);
    expect(tipOf(container)?.textContent).toContain("An upperclassman.");
    press(first());
    expect(screen.getByRole("dialog").textContent).toContain("The source of the claim.");
    expect(tipOf(container)?.textContent).not.toContain("An upperclassman.");
    fireEvent.focusOut(first(), { relatedTarget: noted });
    fireEvent.focusIn(noted);
    expect(tipOf(container)?.textContent).toContain("An upperclassman.");
    expect(first().getAttribute("aria-expanded")).toBe("false");
  });

  it("opens a collapsed footnote list before following the tip's link to it", () => {
    render(<Chapter collapsed="notes" />);
    const details = screen.getByTestId<HTMLDetailsElement>("notes");
    expect(details.open).toBe(false);
    press(first());
    fireEvent.click(screen.getByRole("link", { name: "Go to footnote" }));
    expect(details.open).toBe(true);
  });

  it("opens collapsed text before following a back link to its marker", () => {
    render(<Chapter collapsed="text" />);
    const details = screen.getByTestId<HTMLDetailsElement>("text");
    fireEvent.click(screen.getByRole("link", { name: "Back to text" }));
    expect(details.open).toBe(true);
  });

  it("names markers in Japanese in the Japanese view", () => {
    render(<Chapter lang="ja" />);
    expect(markers("脚注1")).toHaveLength(2);
    press(first("脚注1"));
    expect(screen.getByRole("link", { name: "脚注へ" })).toBeTruthy();
  });
});
