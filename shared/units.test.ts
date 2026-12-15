import { describe, expect, it } from "vitest";
import { Block, ChapterFile, CHAPTER_IDS_VERSION, LIMITS } from "@/shared/schema.ts";
import { MAX_BLOCKS, MAX_PARTS, blockUnits, ownsIds, unitIds, unitsOf } from "@/shared/units.ts";

const t = (text: string) => ({ k: "t" as const, text });
const r = (text: string) => [t(text)];
const post = (no: string) => ({
  no,
  name: "Anonymous",
  id: "",
  parts: [{ k: "text" as const, lines: [r(no)] }],
});

/** One sample of every block type, with the number of units each should give ("whole" or a count). */
const samples: [Block, "whole" | number][] = [
  [{ t: "p", c: r("text") }, "whole"],
  [{ t: "date", c: r("April 3rd") }, "whole"],
  [{ t: "break" }, 0],
  [{ t: "chat", msgs: [r("a"), { k: "sc", name: "V", amount: "¥100", color: "#1464c4" }, r("c")] }, 3],
  [{ t: "stream", title: r("Stream"), stats: [{ label: "Views", value: "1" }] }, "whole"],
  [{ t: "stats", lines: [r("1 subscriber"), r("2 videos")] }, "whole"],
  [{ t: "thread", title: r("Thread"), posts: [post("1"), post("2")] }, 2],
  [
    {
      t: "discord",
      items: [
        { k: "msg", name: "Ren", lines: [r("a"), r("b")] },
        { k: "sys", c: r("call") },
      ],
    },
    2,
  ],
  [
    {
      t: "line",
      items: [
        { side: "in", lines: [r("a")] },
        { side: "out", lines: [r("b")], read: "Read" },
      ],
    },
    2,
  ],
  [{ t: "social", posts: [{ name: "Ren", lines: [r("a")], quote: { name: "Q", lines: [r("q")] } }] }, 1],
  [{ t: "notes", items: [{ n: 1, c: r("note") }, { c: r("other") }] }, 2],
  [{ t: "panel", bg: "#ffffff", title: r("Q"), lines: [r("a"), { align: "center", c: r("b") }] }, 2],
  [{ t: "panel", bg: "#ffffff", title: r("Q"), lines: [] }, "whole"],
  [{ t: "poll", title: r("Poll"), options: [r("A"), r("B")] }, "whole"],
];

describe("reading units", () => {
  it("covers every block type in the content schema", () => {
    for (const [block] of samples) expect(Block.safeParse(block).success).toBe(true);
    const types = Block.options.map((option) => option.shape.t.value);
    expect(new Set(samples.map(([block]) => block.t))).toEqual(new Set(types));
  });

  it.each(samples.map(([block, units]) => [block.t, block, units] as const))(
    "splits a %s block",
    (_type, block, units) => {
      expect(blockUnits(block)).toBe(units);
    },
  );

  it("addresses whole blocks without a part and entries by part, skipping breaks", () => {
    const blocks: Block[] = [
      { t: "p", c: r("a") },
      { t: "break" },
      { t: "thread", title: r("T"), posts: [post("1"), post("2")] },
      { t: "date", c: r("d") },
    ];
    expect(unitsOf(blocks)).toEqual([
      { block: 0 },
      { block: 2, part: 0 },
      { block: 2, part: 1 },
      { block: 3 },
    ]);
    // A whole-block unit has no `part` key at all, so addresses compare and serialise the same everywhere.
    expect("part" in (unitsOf(blocks)[0] ?? {})).toBe(false);
  });

  it("addresses entries above index 1 000", () => {
    const posts = Array.from({ length: 1_500 }, (_, index) => post(String(index + 1)));
    const units = unitsOf([
      { t: "p", c: r("a") },
      { t: "thread", title: r("T"), posts },
    ]);
    expect(units).toHaveLength(1_501);
    expect(units[1_500]).toEqual({ block: 1, part: 1_499 });
  });

  it("takes its bounds from the content schema", () => {
    expect(MAX_PARTS).toBe(LIMITS.threadPosts);
    expect(MAX_BLOCKS).toBe(LIMITS.bodyBlocks);
    const posts = Array.from({ length: LIMITS.threadPosts + 1 }, (_, index) => post(String(index + 1)));
    expect(Block.safeParse({ t: "thread", title: r("T"), posts }).success).toBe(false);
    const lines = Array.from({ length: LIMITS.panelLines + 1 }, () => r("x"));
    expect(Block.safeParse({ t: "panel", bg: "#ffffff", lines }).success).toBe(false);
  });
});

describe("paragraph id lists", () => {
  const chapter = (ids: unknown) =>
    ChapterFile.parse({ schemaVersion: CHAPTER_IDS_VERSION, body: [], afterword: [], tlNotes: [], ids }).ids;

  it("reads both shapes as one list of ids per unit", () => {
    const own = chapter({ body: ["a", "b"], afterword: [] });
    const refs = chapter({ body: [["a"], ["a", "b"], []], afterword: [] });
    if (!own || !refs) throw new Error("ids expected");
    expect(ownsIds(own)).toBe(true);
    expect(ownsIds(refs)).toBe(false);
    expect(unitIds(own, "body")).toEqual([["a"], ["b"]]);
    expect(unitIds(refs, "body")).toEqual([["a"], ["a", "b"], []]);
    expect(unitIds(own, "afterword")).toEqual([]);
    expect(unitIds(own, "foreword")).toBeUndefined();
  });

  it("counts lists that are all empty as own ids", () => {
    const empty = chapter({ body: [] });
    if (!empty) throw new Error("ids expected");
    expect(ownsIds(empty)).toBe(true);
  });
});
