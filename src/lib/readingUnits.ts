/**
 * Reading positions on the page: which reading unit (shared/units.ts) is at the top of the view, and where a saved
 * unit is, by its address in the same file or by its paragraph id in another language or revision.
 *
 * Units are found through the data attributes the blocks carry (`data-s`, `data-b`, `data-p`; blocks/unitAttrs.ts).
 * An entry nested inside another entry (a social post quoted inside a forum post) belongs to that entry, so only the
 * outermost `data-p` elements of a block count. A block whose entries have no elements of their own (a panel of plain
 * lines) is found as a whole.
 */
import { ParaId, type ChapterFile } from "@/shared/schema.ts";
import type { Position, UnitPosition } from "@/shared/positions.ts";
import { SECTIONS, unitsOf, type Section, type UnitAddress } from "@/shared/units.ts";
import { scrollRoot, setAppScroll } from "@/src/lib/scroll.ts";

/** How far below the top of the view a unit's bottom must reach to count as the top unit, in pixels. */
const TOP_SLACK_PX = 8;

/** A unit's address within the chapter: its section and place in it. */
export interface UnitRef extends UnitAddress {
  section: Section;
}

/** What the rendered file says about its units: their order and paragraph-id keys. */
export interface FileUnits {
  /** The file's own revision: a hash of its content, so only the identical file counts as the same. */
  rev: string;
  /** Each section's units in render order. */
  units: Readonly<Record<Section, readonly UnitAddress[]>>;
  /** Each section's unit keys, aligned with `units`; absent when the file has no ids for the section. */
  keys: Readonly<Partial<Record<Section, readonly (string | undefined)[]>>>;
  /** Each section's units' own id lists, aligned with `units`: the ids a unit carries, used to find a saved key. */
  lists: Readonly<Partial<Record<Section, readonly (readonly string[])[]>>>;
  /** Each section's unit index by address (`addressKey`), and by block for a block's first unit. */
  index: Readonly<Record<Section, { byAddress: Map<string, number>; byBlock: Map<number, number> }>>;
}

const addressKey = (block: number, part: number | undefined) =>
  `${String(block)}/${part === undefined ? "" : String(part)}`;

/**
 * A cheap hash of the file's content (FNV-1a over its JSON), used only for equality: it tells a file rendered from
 * an offline copy apart from a newer one, which the manifest's version tag can't when the copy is older.
 */
export function fileRev(file: ChapterFile): string {
  const text = JSON.stringify(file);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `f${(hash >>> 0).toString(36)}${text.length.toString(36)}`;
}

/**
 * The units of a rendered file and their keys. A Japanese unit's key is its own id; an English unit's key is the
 * first Japanese id it lists. An English unit that lists none takes the nearest key before it in its section, or
 * with none before it the first key after it; a section with no keys gives none.
 */
export function fileUnits(file: ChapterFile): FileUnits {
  const blocks = { foreword: file.foreword ?? [], body: file.body, afterword: file.afterword ?? [] };
  const units = {} as Record<Section, UnitAddress[]>;
  const keys: Partial<Record<Section, (string | undefined)[]>> = {};
  const lists: Partial<Record<Section, string[][]>> = {};
  const index = {} as Record<Section, { byAddress: Map<string, number>; byBlock: Map<number, number> }>;
  for (const section of SECTIONS) {
    units[section] = unitsOf(blocks[section]);
    const byAddress = new Map<string, number>();
    const byBlock = new Map<number, number>();
    units[section].forEach((unit, i) => {
      byAddress.set(addressKey(unit.block, unit.part), i);
      if (!byBlock.has(unit.block)) byBlock.set(unit.block, i);
    });
    index[section] = { byAddress, byBlock };
    // Files are read as published, so the section's list is read here rather than through `unitIds`, which
    // expects the published shape. Each entry is one id (a Japanese file's own) or a list of them (a translation's).
    // Only paragraph ids of the published form are kept, so a saved place and the position synced to the server
    // never carry another kind of key; a unit without one keeps its block address.
    const ids: unknown = file.ids;
    const raw: unknown =
      typeof ids === "object" && ids !== null ? (ids as Record<string, unknown>)[section] : undefined;
    if (!Array.isArray(raw) || raw.length !== units[section].length) continue;
    const valid = (id: unknown): id is string => ParaId.safeParse(id).success;
    const sectionIds = (raw as readonly unknown[]).map((entry) =>
      Array.isArray(entry) ? entry.filter(valid) : valid(entry) ? [entry] : [],
    );
    lists[section] = sectionIds;
    const own = sectionIds.map((list) => list[0]);
    const filled: (string | undefined)[] = [];
    let before: string | undefined;
    for (const key of own) {
      if (key !== undefined) before = key;
      filled.push(before);
    }
    const first = own.find((key) => key !== undefined);
    keys[section] = filled.map((key) => key ?? first);
  }
  return { rev: fileRev(file), units, keys, lists, index };
}

/** The top of the scroller's view in viewport coordinates; the document's own scroller's view starts at 0. */
export function viewTopOf(scroller: HTMLElement): number {
  return scroller === document.documentElement ? 0 : scroller.getBoundingClientRect().top;
}

/** The unit's index in its section, or -1. */
function indexOf(units: FileUnits, ref: UnitRef): number {
  return units.index[ref.section].byAddress.get(addressKey(ref.block, ref.part)) ?? -1;
}

/**
 * The position record for a unit found on the page. A block found as a whole whose units are its entries (a panel
 * of plain lines, which has no element per line) is recorded as its first entry, so the record names a unit of the
 * file; unitElement finds that entry's block again.
 */
export function positionOf(units: FileUnits, lang: UnitPosition["lang"], ref: UnitRef): UnitPosition {
  let index = indexOf(units, ref);
  if (index < 0) index = units.index[ref.section].byBlock.get(ref.block) ?? -1;
  const unit = index < 0 ? undefined : units.units[ref.section][index];
  const part = unit ? unit.part : ref.part;
  const key = index < 0 ? undefined : units.keys[ref.section]?.[index];
  return {
    lang,
    contentRev: units.rev,
    section: ref.section,
    block: ref.block,
    ...(part === undefined ? {} : { part }),
    ...(key === undefined ? {} : { key }),
  };
}

/**
 * Where a saved position is in the rendered file: the same unit when the language and file are the same, else the
 * first unit (in render order) that carries the saved key among its ids (an English unit merging several Japanese
 * paragraphs carries each of them). Null when it can't be found (no key, no ids, or the
 * paragraph is gone), which opens the chapter at the top.
 */
export function locate(units: FileUnits, lang: UnitPosition["lang"], position: Position): UnitRef | null {
  if ("top" in position) return null;
  if (position.lang === lang && position.contentRev !== undefined && position.contentRev === units.rev) {
    const ref: UnitRef = {
      section: position.section,
      block: position.block,
      ...(position.part === undefined ? {} : { part: position.part }),
    };
    return indexOf(units, ref) >= 0 ? ref : null;
  }
  if (position.key === undefined) return null;
  for (const section of SECTIONS) {
    const key = position.key;
    const index = units.lists[section]?.findIndex((list) => list.includes(key)) ?? -1;
    const unit = index < 0 ? undefined : units.units[section][index];
    if (unit) return { section, ...unit };
  }
  return null;
}

/** The element of a unit on the page, or of its block when the unit has no element of its own; null if absent. */
export function unitElement(root: ParentNode, ref: UnitRef): HTMLElement | null {
  const block = root.querySelector<HTMLElement>(`[data-s="${ref.section}"][data-b="${String(ref.block)}"]`);
  if (!block || ref.part === undefined) return block;
  return outerParts(block)[ref.part] ?? block;
}

/** A block's own entry elements, without entries nested inside them. */
function outerParts(block: HTMLElement): HTMLElement[] {
  return [...block.querySelectorAll<HTMLElement>("[data-p]")].filter((el) => {
    const outer = el.parentElement?.closest("[data-p]");
    return !outer || !block.contains(outer);
  });
}

/** Every unit element on the page in document order, with its address. */
function unitElements(root: ParentNode): { ref: UnitRef; el: HTMLElement }[] {
  const found: { ref: UnitRef; el: HTMLElement }[] = [];
  for (const block of root.querySelectorAll<HTMLElement>("[data-s][data-b]")) {
    const section = block.dataset.s as Section;
    const index = Number(block.dataset.b);
    const parts = outerParts(block);
    if (!parts.length) found.push({ ref: { section, block: index }, el: block });
    else
      parts.forEach((el) => {
        found.push({ ref: { section, block: index, part: Number(el.dataset.p) }, el });
      });
  }
  return found;
}

/**
 * Finds the unit at the top of the view: the first laid-out unit whose bottom is below the view's top (plus a little
 * slack). Null for the chapter top: when `heading` is still in view. Units inside a collapsed foreword or afterword
 * have no layout and are skipped. When the view is past every unit (the translator's notes, which are no units),
 * the last laid-out unit.
 *
 * Units are stacked top to bottom in document order, so the search walks from the unit found last time: a few steps
 * for ordinary scrolling instead of measuring the whole chapter. The element list is built once per rendered file
 * and rebuilt when its elements leave the page (a newer file rendered in their place).
 */
export class TopUnitFinder {
  private list: { ref: UnitRef; el: HTMLElement }[] | null = null;
  private last = 0;
  private readonly root: ParentNode;

  constructor(root: ParentNode) {
    this.root = root;
  }

  find(heading: Element | null, scroller = scrollRoot()): UnitRef | null {
    const viewTop = viewTopOf(scroller);
    if (heading && heading.getBoundingClientRect().bottom > viewTop) return null;
    if (!this.list || (this.list[0] && !this.list[0].el.isConnected)) {
      this.list = unitElements(this.root);
      this.last = 0;
    }
    const list = this.list;
    if (!list.length) return null;
    const laidOut = (i: number) => (list[i]?.el.getClientRects().length ?? 0) > 0;
    const below = (i: number) =>
      laidOut(i) && (list[i]?.el.getBoundingClientRect().bottom ?? 0) > viewTop + TOP_SLACK_PX;
    let i = Math.min(this.last, list.length - 1);
    // Back while an earlier laid-out unit still reaches below the view's top.
    for (;;) {
      let j = i - 1;
      while (j >= 0 && !laidOut(j)) j--;
      if (j < 0 || !below(j)) break;
      i = j;
    }
    // Forward to the first laid-out unit that reaches below it.
    while (i < list.length && !below(i)) i++;
    if (i >= list.length) {
      i = list.length - 1;
      while (i > 0 && !laidOut(i)) i--;
      if (!laidOut(i)) return null;
    }
    this.last = i;
    return list[i]?.ref ?? null;
  }
}

/** The unit at the top of the view; see TopUnitFinder, which keeps its place between calls. */
export function topUnit(root: ParentNode, heading: Element | null, scroller = scrollRoot()): UnitRef | null {
  return new TopUnitFinder(root).find(heading, scroller);
}

/**
 * Scrolls a unit's element to the top of the view (on the app's behalf; setAppScroll), opening a collapsed foreword
 * or afterword around it first. Returns whether the element was found.
 */
export function scrollToUnit(root: ParentNode, ref: UnitRef, scroller = scrollRoot()): boolean {
  const el = unitElement(root, ref);
  if (!el) return false;
  const details = el.closest("details");
  if (details && !details.open) details.open = true;
  const offset = el.getBoundingClientRect().top - viewTopOf(scroller);
  setAppScroll(scroller, scroller.scrollTop + offset);
  return true;
}
