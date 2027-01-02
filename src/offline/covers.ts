/**
 * Covers of downloaded novels, kept in the service worker's covers cache so they show offline. The page fills
 * the cache itself (the Cache API is shared with the worker), and the worker answers cover requests from it
 * when the network fails. Sizes are recorded in the downloads database for the storage totals.
 *
 * Every change to a novel's cached covers happens under its cover lock (locks.ts): each save here, the
 * explicit delete (`deleteFiles`, called by the download manager while it holds the lock) and the service
 * worker's refresh. A save also re-reads the novel's download epoch under the lock right before writing and
 * drops the write if it changed, so a save queued before an explicit delete can't put the cover back after it.
 */
import type { NovelManifest } from "@/shared/schema.ts";
import { CONTENT_PATH, coverUrl } from "@/src/lib/content.ts";
import { API_HEADERS } from "@/src/lib/refusal.ts";
import { COVERS_CACHE, coverSlug } from "@/src/sw/routing.ts";
import { EpochChangedError, type OfflineDb } from "@/src/offline/db.ts";
import { coverLockName, webLocks, type LockManagerLike } from "@/src/offline/locks.ts";
import { isSlug } from "@/src/lib/safe.ts";

/** The parts of the Cache API the cover store uses. */
export interface CoverCache {
  match: (url: string) => Promise<Response | undefined>;
  put: (url: string, response: Response) => Promise<void>;
  delete: (url: string) => Promise<boolean>;
  keys: () => Promise<readonly { url: string }[]>;
}

export interface CoverEnv {
  db: OfflineDb;
  locks: LockManagerLike;
  /** The covers cache, or null where the Cache API is missing. */
  openCache: () => Promise<CoverCache | null>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}

export interface CoverStore {
  /**
   * Stores every volume cover of a novel that isn't cached yet. Best effort: a cover that fails is skipped.
   * `epoch` is the novel's download epoch when the download started. Once `signal` is aborted nothing more is
   * written, even for a cover whose fetch already finished, so a cancelled download leaves no cover behind.
   */
  save: (novel: NovelManifest, signal: AbortSignal, epoch: number) => Promise<void>;
  /** Removes every cached cover image of a novel. The caller holds the novel's cover lock. */
  deleteFiles: (slug: string) => Promise<void>;
  /** Slugs of the novels that have cover images in the cache. */
  cachedSlugs: () => Promise<string[]>;
}

/** Path prefix of every cover of a novel; slugs never contain "/", so it matches no other novel. */
const coverPrefix = (slug: string): string => `${CONTENT_PATH}novels/${slug}/covers/`;

const pathOf = (url: string): string => {
  try {
    return new URL(url, "https://cover.invalid").pathname;
  } catch {
    return "";
  }
};

export function createCoverStore(env: CoverEnv): CoverStore {
  async function save(novel: NovelManifest, signal: AbortSignal, epoch: number): Promise<void> {
    const cache = await env.openCache();
    if (!cache) return;
    const slug = novel.slug;
    const lock = coverLockName(slug);
    for (const volume of novel.volumes) {
      if (!volume.cover) continue;
      if (signal.aborted) return;
      // A volume whose key can't form a bucket key is skipped; the rest of the covers are still saved.
      if (!isSlug(volume.key)) continue;
      const url = coverUrl(slug, volume.key);
      try {
        // An image already cached needs no download. If its size record is missing (it was cleaned up while
        // the image stayed), the record is written again so the totals count it and later deletes find it.
        const cached = await env.locks.request(lock, async () => {
          const hit = await cache.match(url);
          if (!hit) return false;
          if (!(await env.db.getCover(slug, volume.key)))
            await env.db.putCover({ slug, key: volume.key, size: (await hit.blob()).size }, epoch);
          return true;
        });
        if (cached) continue;
        // The download itself runs outside the lock, so a slow image doesn't hold up a delete.
        const response = await env.fetch(url, {
          headers: { ...API_HEADERS },
          credentials: "same-origin",
          redirect: "manual",
          signal,
        });
        // Only a real image from this origin is kept, never a sign-in redirect or an error page.
        if (!response.ok || response.type !== "basic") continue;
        const size = (await response.clone().blob()).size;
        await env.locks.request(lock, async () => {
          // Checked under the lock, right before writing: a delete that ran while this save waited (or
          // while the image downloaded) moved the epoch on, and the cover stays deleted.
          if (signal.aborted || (await env.db.getEpoch(slug)) !== epoch) return;
          await cache.put(url, response);
          await env.db.putCover({ slug, key: volume.key, size }, epoch);
        });
      } catch (error) {
        // Offline, aborted, or deleted meanwhile: the next download tries again.
        if (error instanceof EpochChangedError) return;
      }
    }
  }

  async function deleteFiles(slug: string): Promise<void> {
    const cache = await env.openCache();
    if (!cache) return;
    const prefix = coverPrefix(slug);
    for (const request of await cache.keys())
      if (pathOf(request.url).startsWith(prefix)) await cache.delete(request.url);
  }

  async function cachedSlugs(): Promise<string[]> {
    const cache = await env.openCache();
    if (!cache) return [];
    const slugs = new Set<string>();
    for (const request of await cache.keys()) {
      const slug = coverSlug(pathOf(request.url));
      if (slug) slugs.add(slug);
    }
    return [...slugs];
  }

  return { save, deleteFiles, cachedSlugs };
}

/** The app's cover store over the real covers cache. */
export function appCoverStore(db: OfflineDb): CoverStore {
  return createCoverStore({
    db,
    locks: webLocks(),
    openCache: async () => (typeof caches === "undefined" ? null : caches.open(COVERS_CACHE)),
    fetch: (url, init) => fetch(url, init),
  });
}
