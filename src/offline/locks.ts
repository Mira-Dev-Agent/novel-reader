/**
 * Cross-tab locks for downloads and covers, shared by the pages and the service worker.
 *
 * - `novel-reader-download:<slug>` is held by a tab from before a download's setup until its job ends, so an
 *   explicit delete can wait until no tab downloads the novel, and any tab can see (`held`) which novels have
 *   a download running somewhere.
 * - `novel-reader-covers:<slug>` is held around every change to a novel's cached cover images: each cover
 *   save in a page, the service worker's refresh of a cover, and the explicit delete. Those are the only
 *   places that write or delete covers, so none of them can interleave with another.
 * - `novel-reader-worker-run:<run>` is held by each run of the service worker for as long as it runs, so
 *   another run can tell whether the run that made a cover gate entry is still alive (src/sw/handlers.ts).
 *
 * Web Locks are exclusive per name and granted in request order across every tab and worker of the origin.
 * Where they are missing, `memoryLocks` gives the same guarantees within this one page only, and says so
 * (`crossTab` is false), so work that is safe only with cross-tab exclusion can be skipped.
 */

export const downloadLockName = (slug: string): string => `novel-reader-download:${slug}`;
export const coverLockName = (slug: string): string => `novel-reader-covers:${slug}`;
export const RUN_LOCK_PREFIX = "novel-reader-worker-run:";
export const runLockName = (run: string): string => RUN_LOCK_PREFIX + run;

export interface LockManagerLike {
  /** Runs `task` while holding the named lock exclusively, and resolves with its result. */
  request: <T>(name: string, task: () => Promise<T>) => Promise<T>;
  /** Names of the locks held right now, by any tab or worker this manager can see. */
  held: () => Promise<string[]>;
  /** Whether holding a lock excludes every tab and worker of the origin, not just holders of this manager. */
  crossTab: boolean;
}

/**
 * Exclusive locks among the holders of this one manager, granted in request order. Where Web Locks are missing
 * it serves a single page (`crossTab` false); tests share one manager between simulated tabs, which makes it
 * cover all of them (`crossTab` true, the default).
 */
export function memoryLocks({ crossTab = true }: { crossTab?: boolean } = {}): LockManagerLike & {
  pending: () => string[];
} {
  /** Per name: the tail of the queue, settling once the last requested task has finished. */
  const tails = new Map<string, Promise<void>>();
  const holding = new Map<string, number>();
  const waiting = new Map<string, number>();
  const bump = (map: Map<string, number>, name: string, by: number) => {
    const next = (map.get(name) ?? 0) + by;
    if (next > 0) map.set(name, next);
    else map.delete(name);
  };
  return {
    request: <T>(name: string, task: () => Promise<T>): Promise<T> => {
      const before = tails.get(name) ?? Promise.resolve();
      bump(waiting, name, 1);
      const result = before.then(async () => {
        bump(waiting, name, -1);
        bump(holding, name, 1);
        try {
          return await task();
        } finally {
          bump(holding, name, -1);
        }
      });
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(name, tail);
      void tail.then(() => {
        if (tails.get(name) === tail) tails.delete(name);
      });
      return result;
    },
    held: () => Promise.resolve([...holding.keys()]),
    crossTab,
    pending: () => [...waiting.keys()],
  };
}

let fallback: LockManagerLike | null = null;

/** The origin's Web Locks, or locks within this page where the browser has none. */
export function webLocks(): LockManagerLike {
  const locks = typeof navigator !== "undefined" && "locks" in navigator ? navigator.locks : null;
  if (!locks) return (fallback ??= memoryLocks({ crossTab: false }));
  return {
    request: (name, task) => locks.request(name, task),
    held: async () => {
      const snapshot = await locks.query();
      return (snapshot.held ?? []).flatMap((lock) => (lock.name ? [lock.name] : []));
    },
    crossTab: true,
  };
}
