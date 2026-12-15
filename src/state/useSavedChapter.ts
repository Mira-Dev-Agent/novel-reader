/**
 * The chapter a novel's saved place is in (state/positions.ts), for its Continue links: the chapter of the novel's
 * winning event while it holds a place, or null when the slot is empty, finished or not read yet. Asks the account for
 * the slot on mount and again whenever the signed-in account becomes known or changes, and follows later changes
 * (this tab, other tabs).
 */
import { useEffect, useState } from "react";
import { positions } from "@/src/state/readingPositions.ts";

export function useSavedChapter(slug: string): string | null {
  const [chapter, setChapter] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const read = async () => {
      const winner = await positions.winner(slug);
      if (alive) setChapter(winner?.position ? winner.chapter : null);
    };
    const pull = () => {
      void positions.pull(slug).then(() => read());
    };
    void read();
    pull();
    const unsubscribe = positions.subscribe((changed, change) => {
      if (change === "account") pull();
      if (changed === slug || change === "account") void read();
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [slug]);
  return chapter;
}
