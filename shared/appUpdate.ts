/**
 * The Android app's update manifest and version numbers, shared by the Worker (which checks the manifest
 * before serving it), the local preview server and the reader app (which checks it again before offering or
 * downloading anything).
 *
 * The bucket holds three fixed objects under `app/android/`: the newest APK (`Arcanum.apk`), its checksum
 * file and `latest.json`, `{ version, versionCode, url, sha256, size }`. The Worker serves the manifest and
 * the APK at two fixed paths (shared/appRoutes.ts), so `url` always names the APK route.
 *
 * Version numbers are MAJOR.MINOR.PATCH with MAJOR 1–9999 and MINOR and PATCH 0–99. That is the range the
 * app's version code, MAJOR × 10000 + MINOR × 100 + PATCH, can encode without two versions sharing a code,
 * and the largest code (99999999) stays below Android's limit of 2100000000.
 */
import { z } from "zod";

/** Bucket key of the update manifest. */
export const APP_LATEST_KEY = "app/android/latest.json";
/** Bucket key of the newest APK, replaced on each release. */
export const APP_APK_KEY = "app/android/Arcanum.apk";
/** Route that serves the manifest. */
export const APP_LATEST_PATH = "/api/app/android/latest";
/** Route that serves the APK; the manifest's `url` must be exactly this. */
export const APP_APK_PATH = "/api/app/android/apk";
/**
 * Request header (and its value) the app's updater sends with every APK request. The APK route answers only
 * requests that carry it: a page can add it to a `fetch`, but no navigation, link, frame or form can.
 */
export const APP_UPDATER_HEADER = "x-library-updater";
export const APP_UPDATER_VALUE = "1";
/** Largest APK the manifest may announce: 64 MiB. */
export const MAX_APK_SIZE = 64 * 1024 * 1024;

/** A parsed MAJOR.MINOR.PATCH version. */
export interface AppVersion {
  major: number;
  minor: number;
  patch: number;
}

// Decimal parts without leading zeros, so each version has exactly one spelling.
const VERSION_PATTERN = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]?)$/;

/** Parses a version string, or returns null when it isn't MAJOR.MINOR.PATCH within the encodable range. */
export function parseAppVersion(value: string): AppVersion | null {
  const match = VERSION_PATTERN.exec(value);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  // The pattern bounds MINOR and PATCH to 0–99 and MAJOR to 0–9999; MAJOR 0 isn't a released version.
  if (major < 1) return null;
  return { major, minor, patch };
}

/** The Android version code of a version: MAJOR × 10000 + MINOR × 100 + PATCH. */
export function versionCode(version: AppVersion): number {
  return version.major * 10000 + version.minor * 100 + version.patch;
}

/** The version code of a version string, or null when the string isn't a valid version. */
export function versionCodeOf(value: string): number | null {
  const parsed = parseAppVersion(value);
  return parsed ? versionCode(parsed) : null;
}

/**
 * The manifest's shape. Unknown extra fields are dropped rather than refused, so a later manifest with more
 * fields still updates apps that don't know them; every field read here is checked in full.
 */
const AppManifestSchema = z.object({
  version: z.string().max(16),
  versionCode: z.number().int().positive(),
  url: z.literal(APP_APK_PATH),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive().max(MAX_APK_SIZE),
});

export type AppManifest = z.infer<typeof AppManifestSchema>;

export type ManifestResult = { ok: true; value: AppManifest } | { ok: false; errors: string[] };

/**
 * Checks an update manifest: the shape above, a version within the encodable range, and a `versionCode` that
 * equals the code worked out from `version`, so the two can never disagree about which build is newer.
 */
export function parseAppManifest(data: unknown): ManifestResult {
  const result = AppManifestSchema.safeParse(data);
  if (!result.success)
    return {
      ok: false,
      errors: result.error.issues.slice(0, 10).map((issue) => {
        const path = issue.path.map(String).join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      }),
    };
  const code = versionCodeOf(result.data.version);
  if (code === null) return { ok: false, errors: ["version: not MAJOR.MINOR.PATCH within range"] };
  if (code !== result.data.versionCode)
    return { ok: false, errors: [`versionCode: expected ${String(code)} for ${result.data.version}`] };
  return { ok: true, value: result.data };
}

/**
 * Whether `manifest` is newer than the installed version code. With no installed version known (an ordinary
 * browser tab), any valid manifest counts as an offer.
 */
export function isNewerThan(manifest: AppManifest, installedCode: number | null): boolean {
  return installedCode === null || manifest.versionCode > installedCode;
}

/**
 * Whether `manifest` may be downloaded on the user's explicit request (the Settings download): a newer
 * version, or the installed one again (a reinstall), but never an older one, which Android would refuse as a
 * downgrade anyway. With no installed version known (an ordinary browser tab), any valid manifest may.
 */
export function isReinstallable(manifest: AppManifest, installedCode: number | null): boolean {
  return installedCode === null || manifest.versionCode >= installedCode;
}
