import type { ChapterEntry } from "../../../shared/schema.ts";

export type SelectAction = "all" | "none" | "read" | "unread" | "upToLatest";
export const SELECT_ACTIONS: readonly SelectAction[] = ["all", "none", "read", "unread", "upToLatest"];

/** Chapter ids picked by one of the quick selections. */
export function quickSelect(
  chapters: readonly ChapterEntry[],
  marks: Readonly<Record<string, string>>,
  action: SelectAction,
): Set<string> {
  const isRead = (c: ChapterEntry) => marks[c.id] === "read";
  switch (action) {
    case "all":
      return new Set(chapters.map((c) => c.id));
    case "none":
      return new Set();
    case "read":
      return new Set(chapters.filter(isRead).map((c) => c.id));
    case "unread":
      return new Set(chapters.filter((c) => !isRead(c)).map((c) => c.id));
    case "upToLatest": {
      // Everything from the first chapter through the last one marked read, in reading order.
      let last = -1;
      chapters.forEach((c, index) => {
        if (isRead(c)) last = index;
      });
      return new Set(chapters.slice(0, last + 1).map((c) => c.id));
    }
  }
}
