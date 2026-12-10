import { createContext, type ReactNode } from "react";
import type { Lang, Rich, Run } from "@/shared/schema.ts";

/**
 * The run objects that carry the page's element id for their note. A translator's note or an author's
 * footnote can be referenced from several places; only its first marker gets an id (`tlref-<n>` or
 * `fnref-<n>`), the target of the note's back link.
 */
export const FirstAnchors = createContext<ReadonlySet<Run>>(new Set());

export function firstAnchors(lines: readonly Rich[]): Set<Run> {
  const seen = { tl: new Set<number>(), fn: new Set<number>() };
  const first = new Set<Run>();
  for (const line of lines)
    for (const run of line)
      if ((run.k === "tl" || run.k === "fn") && !seen[run.k].has(run.n)) {
        seen[run.k].add(run.n);
        first.add(run);
      }
  return first;
}

/** One entry of an author's footnote list, as in the `notes` block. */
export interface FootnoteItem {
  n?: number | undefined;
  c: Rich;
}

/**
 * The chapter's author footnotes, for markers that open them and list entries that link back:
 * - `text`: each numbered footnote's text by number (the first entry with that number);
 * - `first`: those first entries, which carry the element id `fn-<n>` that markers link to;
 * - `marked`: numbers with a marker in the text, whose entries get a link back to it.
 */
export interface Footnotes {
  lang: Lang;
  text: ReadonlyMap<number, Rich>;
  first: ReadonlySet<FootnoteItem>;
  marked: ReadonlySet<number>;
}

export const FootnoteContext = createContext<Footnotes>({
  lang: "en",
  text: new Map(),
  first: new Set(),
  marked: new Set(),
});

export function footnoteIndex(lang: Lang, lines: readonly Rich[], items: readonly FootnoteItem[]): Footnotes {
  const text = new Map<number, Rich>();
  const first = new Set<FootnoteItem>();
  for (const item of items)
    if (item.n !== undefined && !text.has(item.n)) {
      text.set(item.n, item.c);
      first.add(item);
    }
  const marked = new Set<number>();
  for (const line of lines) for (const run of line) if (run.k === "fn") marked.add(run.n);
  return { lang, text, first, marked };
}

export function AnchorScope({
  anchors,
  footnotes,
  children,
}: {
  anchors: ReadonlySet<Run>;
  footnotes?: Footnotes;
  children: ReactNode;
}) {
  const scoped = <FirstAnchors.Provider value={anchors}>{children}</FirstAnchors.Provider>;
  return footnotes ? <FootnoteContext.Provider value={footnotes}>{scoped}</FootnoteContext.Provider> : scoped;
}
