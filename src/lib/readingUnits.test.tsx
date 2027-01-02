// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { UnitPosition } from "@/shared/positions.ts";
import { CHAPTER_IDS_VERSION, type Block, type ChapterFile, type Rich } from "@/shared/schema.ts";
import { unitsOf } from "@/shared/units.ts";
import { Blocks } from "@/src/components/blocks/Blocks.tsx";
import {
  fileRev,
  fileUnits,
  locate,
  positionOf,
  scrollToUnit,
  topUnit,
  TopUnitFinder,
  unitElement,
} from "@/src/lib/readingUnits.ts";

afterEach(cleanup);

const r = (text: string): Rich => [{ k: "t", text }];
const p = (text: string): Block => ({ t: "p", c: r(text) });

/** One block of every kind that is a reading unit, plus a scene break. */
const EVERY_KIND: Block[] = [
  p("Opening"),
  { t: "date", c: r("May 1") },
  { t: "break" },
  { t: "stream", title: r("Stream"), stats: [{ label: "Views", value: "10" }] },
  { t: "stats", lines: [r("100 subscribers")] },
  { t: "chat", msgs: [r("hi"), { k: "sc", name: "Fan", amount: "¥500", color: "#1e88e5" }] },
  {
    t: "thread",
    title: r("Thread"),
    posts: [
      {
        no: "1",
        name: "Anon",
        id: "",
        // A chat inside a post belongs to the post: its messages are no units of their own.
        parts: [
          { k: "discord", items: [{ k: "msg", name: "Ren", lines: [r("a")] }] },
          { k: "discord", items: [{ k: "msg", name: "Mika", lines: [r("b")] }] },
        ],
      },
      { no: "2", name: "Anon", id: "", parts: [{ k: "text", lines: [r("Second post")] }] },
    ],
  },
  {
    t: "discord",
    items: [
      { k: "msg", name: "Ren", lines: [r("one")] },
      { k: "sys", c: r("call") },
    ],
  },
  {
    t: "line",
    items: [
      { side: "in", lines: [r("hey")] },
      { side: "out", lines: [r("yo")] },
    ],
  },
  {
    t: "social",
    posts: [
      { name: "Yui", lines: [r("bio")] },
      { name: "Ren", lines: [r("post")] },
    ],
  },
  { t: "notes", items: [{ c: r("note a") }, { c: r("note b") }] },
  { t: "panel", bg: "#ffffff", lines: [r("plain"), r("lines")] },
  { t: "panel", bg: "#ffffff", lines: [r("#tag"), { align: "center", c: r("aligned") }] },
  { t: "poll", title: r("Poll"), options: [r("yes"), r("no")] },
];

const PLAIN_PANEL = 11;

describe("unit elements", () => {
  it("finds an element for every unit of every block kind, by its own entry where it has one", () => {
    const { container } = render(<Blocks blocks={EVERY_KIND} lang="en" section="body" />);
    for (const unit of unitsOf(EVERY_KIND)) {
      const el = unitElement(container, { section: "body", ...unit });
      expect(el, JSON.stringify(unit)).not.toBeNull();
      const block = container.querySelector(`[data-s="body"][data-b="${String(unit.block)}"]`);
      if (unit.part === undefined || unit.block === PLAIN_PANEL) expect(el).toBe(block);
      else {
        expect(el?.dataset.p).toBe(String(unit.part));
        expect(el?.parentElement?.closest("[data-p]") ?? null).toBeNull();
      }
    }
    // Scene breaks carry no unit address.
    expect(container.querySelector('[data-b="2"]')).toBeNull();
  });

  it("skips entries nested inside an entry when counting a block's entries", () => {
    const { container } = render(<Blocks blocks={EVERY_KIND} lang="en" section="body" />);
    expect(unitElement(container, { section: "body", block: 6, part: 1 })?.textContent).toContain(
      "Second post",
    );
  });
});

const jaFile: ChapterFile = {
  schemaVersion: CHAPTER_IDS_VERSION,
  body: [p("ja1"), p("ja2"), p("ja3")],
  tlNotes: [],
  ids: { body: ["a", "b", "c"] },
};
const enFile: ChapterFile = {
  schemaVersion: CHAPTER_IDS_VERSION,
  // An unmatched unit first, a merge of b and c, a split of a's translation, an unmatched unit last.
  body: [p("extra"), p("en1"), p("en23"), p("tail")],
  tlNotes: [],
  ids: { body: [[], ["a"], ["b", "c"], []] },
};

describe("fileUnits and locate", () => {
  it("keys each unit by its first id, filling unmatched units from before or, at the start, after", () => {
    expect(fileUnits(jaFile).keys.body).toEqual(["a", "b", "c"]);
    expect(fileUnits(enFile).keys.body).toEqual(["a", "a", "b", "b"]);
    expect(fileUnits({ ...jaFile, ids: undefined }).keys.body).toBeUndefined();
  });

  it("keeps only paragraph ids of the published form as keys", () => {
    const odd = { ...jaFile, ids: { body: [42, ["x y"], "c"] } } as unknown as ChapterFile;
    const units = fileUnits(odd);
    expect(units.keys.body).toEqual(["c", "c", "c"]);
    expect(positionOf(units, "ja", { section: "body", block: 0 })).not.toHaveProperty("key", 42);
  });

  it("tells files apart by content", () => {
    expect(fileRev(jaFile)).toBe(fileRev(structuredClone(jaFile)));
    expect(fileRev(jaFile)).not.toBe(fileRev({ ...jaFile, body: [p("ja1"), p("ja2"), p("ja3!")] }));
  });

  it("returns the same unit in the same file, and the first unit carrying the key elsewhere", () => {
    const ja = fileUnits(jaFile);
    const en = fileUnits(enFile);
    const third = positionOf(ja, "ja", { section: "body", block: 2 });
    expect(third).toEqual({ lang: "ja", contentRev: ja.rev, section: "body", block: 2, key: "c" });
    expect(locate(ja, "ja", third)).toEqual({ section: "body", block: 2 });
    // c was merged into the English unit keyed b, which carries both.
    expect(locate(en, "en", third)).toEqual({ section: "body", block: 2 });
    const second = positionOf(ja, "ja", { section: "body", block: 1 });
    expect(locate(en, "en", second)).toEqual({ section: "body", block: 2 });
    // An updated file: the saved unit by its key, not its old address.
    const updated = fileUnits({
      ...jaFile,
      body: [p("new"), ...jaFile.body],
      ids: { body: ["z", "a", "b", "c"] },
    });
    expect(locate(updated, "ja", second)).toEqual({ section: "body", block: 2 });
  });

  it("opens at the top without a key, for a top position or for a missing unit", () => {
    const ja = fileUnits(jaFile);
    const noKey: UnitPosition = { lang: "en", section: "body", block: 0 };
    expect(locate(ja, "ja", noKey)).toBeNull();
    expect(locate(ja, "ja", { top: true })).toBeNull();
    expect(locate(ja, "ja", { lang: "ja", contentRev: ja.rev, section: "body", block: 9 })).toBeNull();
  });

  it("records a plain panel found as a whole as its first line", () => {
    const units = fileUnits({ schemaVersion: CHAPTER_IDS_VERSION, body: EVERY_KIND, tlNotes: [] });
    expect(positionOf(units, "en", { section: "body", block: PLAIN_PANEL })).toMatchObject({
      block: PLAIN_PANEL,
      part: 0,
    });
  });
});

/** Gives elements fixed boxes: `tops` maps an element to its top and height in viewport pixels. */
function layout(boxes: Map<Element, { top: number; height: number }>) {
  for (const [el, box] of boxes) {
    el.getBoundingClientRect = () => ({ top: box.top, bottom: box.top + box.height }) as DOMRect;
    el.getClientRects = () => [{}] as unknown as DOMRectList;
  }
}

describe("topUnit and scrollToUnit", () => {
  const setup = () => {
    const blocks = [p("one"), p("two"), p("three")];
    const { container } = render(
      <div>
        <div data-testid="scroller" />
        <h1>Heading</h1>
        <details>
          <summary>Foreword</summary>
          <Blocks blocks={[p("fore")]} lang="en" section="foreword" />
        </details>
        <Blocks blocks={blocks} lang="en" section="body" />
      </div>,
    );
    const scroller = container.querySelector<HTMLElement>('[data-testid="scroller"]');
    const heading = container.querySelector("h1");
    const [one, two, three] = [0, 1, 2].map((block) => unitElement(container, { section: "body", block }));
    if (!scroller || !heading || !one || !two || !three) throw new Error("setup");
    return { container, scroller, heading, one, two, three };
  };

  it("names the first laid-out unit reaching below the view's top, or the top while the heading shows", () => {
    const { container, scroller, heading, one, two, three } = setup();
    const at = (offset: number) => {
      layout(
        new Map([
          [scroller, { top: 0, height: 500 }],
          [heading, { top: -offset, height: 50 }],
          [one, { top: 50 - offset, height: 100 }],
          [two, { top: 150 - offset, height: 100 }],
          [three, { top: 250 - offset, height: 100 }],
        ]),
      );
      return topUnit(container, heading, scroller);
    };
    expect(at(10)).toBeNull();
    expect(at(60)).toEqual({ section: "body", block: 0 });
    // A unit showing less than the slack doesn't count.
    expect(at(145)).toEqual({ section: "body", block: 1 });
    // Past every unit: the last one.
    expect(at(900)).toEqual({ section: "body", block: 2 });
  });

  it("keeps finding the right unit when the view jumps either way between calls", () => {
    const { container, scroller, heading, one, two, three } = setup();
    const finder = new TopUnitFinder(container);
    const at = (offset: number) => {
      layout(
        new Map([
          [scroller, { top: 0, height: 500 }],
          [heading, { top: -offset, height: 50 }],
          [one, { top: 50 - offset, height: 100 }],
          [two, { top: 150 - offset, height: 100 }],
          [three, { top: 250 - offset, height: 100 }],
        ]),
      );
      return finder.find(heading, scroller)?.block ?? null;
    };
    expect([at(900), at(60), at(260), at(145), at(10)]).toEqual([2, 0, 2, 1, null]);
  });

  it("opens a collapsed foreword around a unit before scrolling to it", () => {
    const { container, scroller } = setup();
    const fore = unitElement(container, { section: "foreword", block: 0 });
    if (!fore) throw new Error("foreword");
    layout(
      new Map([
        [scroller, { top: 0, height: 500 }],
        [fore, { top: 300, height: 40 }],
      ]),
    );
    scroller.scrollTop = 0;
    expect(scrollToUnit(container, { section: "foreword", block: 0 }, scroller)).toBe(true);
    expect(fore.closest("details")?.open).toBe(true);
    expect(scrollToUnit(container, { section: "body", block: 7 }, scroller)).toBe(false);
  });
});
