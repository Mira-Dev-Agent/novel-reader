/**
 * Data attributes that mark a block's root element as one block of a section's reading units: `data-s` (section)
 * and `data-b` (block index). Entries that are units of their own carry `data-p` (their index in the block).
 */
import type { Section } from "@/shared/units.ts";

export interface UnitAttrs {
  "data-s"?: Section;
  "data-b"?: number;
}

/** The attributes for a block at `unit`, or none when the block isn't marked. */
export function unitAttrs(unit: { section: Section; block: number } | undefined): UnitAttrs {
  return unit ? { "data-s": unit.section, "data-b": unit.block } : {};
}
