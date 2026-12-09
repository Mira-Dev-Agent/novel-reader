import { createContext, type ReactNode } from "react";
import type { Rich, Run } from "../../../shared/schema.ts";

/**
 * The run objects that carry the page's element id for their translator's note. A note can be referenced
 * from several places; only its first anchor gets `id="tlref-<n>"`, the target of the note's back link.
 */
export const FirstAnchors = createContext<ReadonlySet<Run>>(new Set());

export function firstAnchors(lines: readonly Rich[]): Set<Run> {
  const seen = new Set<number>();
  const first = new Set<Run>();
  for (const line of lines)
    for (const run of line)
      if (run.k === "tl" && !seen.has(run.n)) {
        seen.add(run.n);
        first.add(run);
      }
  return first;
}

export function AnchorScope({ anchors, children }: { anchors: ReadonlySet<Run>; children: ReactNode }) {
  return <FirstAnchors.Provider value={anchors}>{children}</FirstAnchors.Provider>;
}
