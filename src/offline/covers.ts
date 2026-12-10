/**
 * Covers of downloaded novels, kept in the service worker's covers cache so they show offline. The page fills
 * the cache itself (the Cache API is shared with the worker), and the worker answers cover requests from it
 * when the network fails. Sizes are recorded in the downloads database for the storage totals.
 */
import type { NovelManifest } from "@/shared/schema.ts";
import { coverUrl } from "@/src/lib/content.ts";
import { COVERS_CACHE } from "@/src/sw/routing.ts";
import type { OfflineDb } from "@/src/offline/db.ts";

/**
 * Stores every volume cover of a novel that isn't cached yet. Best effort: a cover that fails is skipped.
 * Once `signal` is aborted nothing more is written, even for a cover whose fetch already finished, so a
 * cancelled download (or one whose files are being deleted) leaves no cover behind.
 */
export async function cacheCovers(novel: NovelManifest, db: OfflineDb, signal?: AbortSignal): Promise<void> {
  if (typeof caches === "undefined") return;
  const cache = await caches.open(COVERS_CACHE);
  for (const volume of novel.volumes) {
    if (!volume.cover || signal?.aborted) continue;
    const url = coverUrl(novel.slug, volume.key);
    if (await cache.match(url)) continue;
    try {
      const response = await fetch(url, {
        credentials: "same-origin",
        redirect: "manual",
        ...(signal ? { signal } : {}),
      });
      // Only a real image from this origin is kept, never a sign-in redirect or an error page.
      if (!response.ok || response.type !== "basic") continue;
      const size = (await response.clone().blob()).size;
      if (signal?.aborted) return;
      await cache.put(url, response);
      await db.putCover({ slug: novel.slug, key: volume.key, size });
    } catch {
      // Offline or aborted: the next download tries again.
    }
  }
}

/** Removes a novel's cached covers. */
export async function deleteCovers(slug: string, db: OfflineDb): Promise<void> {
  if (typeof caches === "undefined") return;
  const cache = await caches.open(COVERS_CACHE);
  for (const record of await db.listCovers(slug)) await cache.delete(coverUrl(slug, record.key));
}
