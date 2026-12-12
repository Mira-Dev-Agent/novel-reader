/**
 * App versions on reading-state requests. Every request names the app version that sent it; the Worker refuses
 * versions below its minimum (the `MIN_CLIENT_VERSION` Worker variable), requests naming no version and the
 * legacy `/api/sync` path with 426 `{ "error": "update_required" }`. The app then switches to the current
 * build and reloads, and the new build sends its queued changes again.
 */

/** Header naming the app version (MAJOR.MINOR.PATCH) that sent a reading-state request. */
export const CLIENT_VERSION_HEADER = "x-client-version";

/** Parses MAJOR.MINOR.PATCH; null for anything else. */
export function parseVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Negative, zero or positive as `a` is older than, the same as or newer than `b`. */
export function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
