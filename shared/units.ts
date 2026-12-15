/**
 * Reading units: the pieces of a chapter a reading position points at and paragraph identifiers describe.
 *
 * Each section (foreword, body, afterword) is flattened into units in render order. A unit is a whole block
 * (a paragraph, a date line, a stream card, a stats block, a poll, a panel without lines) or one entry of a
 * block that holds several: a chat message, a forum post, a Discord entry, a LINE bubble, a social post, a
 * footnote or a panel line. Content nested inside an entry (a chat inside a post, a quoted post) stays part of
 * that entry. Scene breaks are not units. The upload tool and the reader both use this mapping, so the `ids`
 * lists a chapter file carries line up with the units the reader finds.
 */
import { LIMITS, type Block, type ChapterIds } from "@/shared/schema.ts";

export const SECTIONS = ["foreword", "body", "afterword"] as const;
export type Section = (typeof SECTIONS)[number];

/**
 * A unit's place in its section: the block's index, and for a block that holds several units the entry's
 * index within it. `part` is absent exactly when the whole block is one unit.
 */
export interface UnitAddress {
  block: number;
  part?: number;
}

/** Most blocks in any section, from the content schema. */
export const MAX_BLOCKS = Math.max(LIMITS.forewordBlocks, LIMITS.bodyBlocks, LIMITS.afterwordBlocks);

/** Most entries in any block that holds several units, from the content schema. */
export const MAX_PARTS = Math.max(
  LIMITS.chatMsgs,
  LIMITS.discordItems,
  LIMITS.lineItems,
  LIMITS.socialPosts,
  LIMITS.threadPosts,
  LIMITS.panelLines,
  LIMITS.notes,
);

/**
 * How a block splits into units: `0` for a block that is no unit, `"whole"` for a block that is one unit
 * addressed without `part`, or the number of its entries, each one unit addressed by `part`.
 */
export function blockUnits(block: Block): "whole" | number {
  switch (block.t) {
    case "break":
      return 0;
    case "p":
    case "date":
    case "stream":
    case "stats":
    case "poll":
      return "whole";
    case "chat":
      return block.msgs.length;
    case "thread":
      return block.posts.length;
    case "discord":
    case "line":
      return block.items.length;
    case "social":
      return block.posts.length;
    case "notes":
      return block.items.length;
    case "panel":
      // A panel with no lines still shows its box (and any title), so it is one unit as a whole.
      return block.lines.length === 0 ? "whole" : block.lines.length;
    default:
      return block satisfies never;
  }
}

/** The units of one section, in render order. */
export function unitsOf(blocks: readonly Block[]): UnitAddress[] {
  const units: UnitAddress[] = [];
  blocks.forEach((block, index) => {
    const split = blockUnits(block);
    if (split === "whole") units.push({ block: index });
    else for (let part = 0; part < split; part++) units.push({ block: index, part });
  });
  return units;
}

/**
 * True when a chapter's `ids` are a Japanese file's own identifiers (one string per unit) rather than an
 * English file's lists of the Japanese identifiers each unit translates. Lists that are all empty count as
 * own identifiers: either reading describes the same thing.
 */
export function ownsIds(ids: ChapterIds): boolean {
  return !SECTIONS.some((section) => ids[section]?.some((entry) => typeof entry !== "string"));
}

/**
 * The paragraph identifiers of each unit of one section, as lists in both shapes: a Japanese unit's own
 * identifier becomes a one-item list. `undefined` when the section has no `ids` list.
 */
export function unitIds(ids: ChapterIds, section: Section): string[][] | undefined {
  const list: readonly (string | readonly string[])[] | undefined = ids[section];
  return list?.map((entry) => (typeof entry === "string" ? [entry] : [...entry]));
}
