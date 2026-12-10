/**
 * Whether the page runs inside the Android app, and which version of it. The app can't be asked directly, so
 * this relies on launch hints:
 * - `?app=<version>` on the launch URL (app 1.1.0 and later), checked as MAJOR.MINOR.PATCH within the range
 *   the app's version code can encode;
 * - the app's referrer, `android-app://<package>` with or without a trailing slash (Chrome builds it from the
 *   package alone, so the exact form isn't guaranteed), which is all app 1.0.0 sends, so it means 1.0.0.
 *   The package name comes from the build-time variable `VITE_ANDROID_PACKAGE`; without it (or with an
 *   invalid one) referrers are ignored and only `?app=` is detected.
 *
 * A found hint is kept in sessionStorage, so it lasts for that tab or app session (in-app navigation and
 * reloads drop the query and may drop the referrer). The query parameter is removed from the address with
 * `history.replaceState`, so it isn't bookmarked, shared or copied into other links.
 *
 * Order: a valid query hint wins, then a stored hint, then the referrer. A stored hint beats the referrer
 * because the referrer can't name a version: a reload of app 1.1.0 that still carries the referrer must keep
 * the 1.1.0 it was launched with, not fall back to 1.0.0.
 *
 * The hint is advisory. It decides the app update notice and whether chapter downloads and stored copies are
 * offered (offline/enabled.ts). A missing one means no update notice and no downloads (the Settings APK
 * download still works). A false one in an ordinary tab means a notice and the download controls, nothing
 * more: the APK is checked against the manifest either way, Android installs it only over an app signed with
 * the same key, and downloads fetch the same content the tab can already read.
 */
import { parseAppVersion, versionCode } from "@/shared/appUpdate.ts";

/** sessionStorage key of the kept hint. */
export const APP_HINT_KEY = "novel-reader-app-hint";
/** The launch URL's query parameter that carries the app's version. */
export const APP_QUERY = "app";
/** An Android package name: dot-separated Java identifiers, at least two parts. */
const PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
/** The version a referrer-only launch means: the one app release that sends no `?app=`. */
export const REFERRER_ONLY_VERSION = "1.0.0";

export interface AppHint {
  version: string;
  /** The installed version code, MAJOR × 10000 + MINOR × 100 + PATCH. */
  code: number;
}

/** What detection reads and changes; the browser's own objects in the app, stand-ins in tests. */
export interface HintSources {
  href: string;
  referrer: string;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  /**
   * The Android app's package name, whose `android-app://` referrer marks a 1.0.0 launch. Surrounding
   * whitespace is ignored.
   */
  androidPackage: string | undefined;
  /** Replaces the current address without a navigation (`history.replaceState`). */
  replaceUrl: (url: string) => void;
}

function hintOf(value: string | null): AppHint | null {
  if (value === null) return null;
  const parsed = parseAppVersion(value);
  return parsed ? { version: value, code: versionCode(parsed) } : null;
}

function readStored(storage: HintSources["storage"]): AppHint | null {
  try {
    return hintOf(storage?.getItem(APP_HINT_KEY) ?? null);
  } catch {
    // Storage can be unavailable (blocked site data); the hint then lasts only for this page.
    return null;
  }
}

function store(storage: HintSources["storage"], hint: AppHint): void {
  try {
    storage?.setItem(APP_HINT_KEY, hint.version);
  } catch {
    // As above: without storage the hint isn't kept past this page.
  }
}

/** Reads the launch hints (see the file comment), keeps a found one and strips `?app=` from the address. */
export function detectAppHint(sources: HintSources): AppHint | null {
  const url = new URL(sources.href);
  if (url.searchParams.has(APP_QUERY)) {
    const fromQuery = hintOf(url.searchParams.get(APP_QUERY));
    // Removed even when invalid, so a bad value doesn't stay in the address either.
    url.searchParams.delete(APP_QUERY);
    sources.replaceUrl(url.pathname + url.search + url.hash);
    if (fromQuery) {
      store(sources.storage, fromQuery);
      return fromQuery;
    }
  }
  const stored = readStored(sources.storage);
  if (stored) return stored;
  // The build value comes from a stored setting that may carry surrounding whitespace (a trailing newline),
  // so it is trimmed before it is checked as a package name and compared with the referrer.
  const pkg = sources.androidPackage?.trim();
  // The referrer must name exactly this package: `android-app://<pkg>` alone or followed by a path, so a
  // longer package that merely starts with the same name (`<pkg>evil`) doesn't match.
  const appReferrer = `android-app://${pkg ?? ""}`;
  if (
    pkg !== undefined &&
    PACKAGE_PATTERN.test(pkg) &&
    (sources.referrer === appReferrer || sources.referrer.startsWith(`${appReferrer}/`))
  ) {
    const fromReferrer = hintOf(REFERRER_ONLY_VERSION);
    if (fromReferrer) store(sources.storage, fromReferrer);
    return fromReferrer;
  }
  return null;
}

let current: AppHint | null = null;

/** Runs detection once at startup, before the router reads the address. */
export function initAppHint(): void {
  let storage: Storage | null = null;
  try {
    storage = sessionStorage;
  } catch {
    // Reading `sessionStorage` itself throws where site data is blocked.
  }
  current = detectAppHint({
    href: location.href,
    referrer: document.referrer,
    storage,
    androidPackage: import.meta.env.VITE_ANDROID_PACKAGE,
    replaceUrl: (next) => {
      // Keeps the entry's state (scroll positions are stored there).
      history.replaceState(history.state, "", next);
    },
  });
}

/** The detected hint, or null outside the app. */
export const getAppHint = (): AppHint | null => current;

/** Sets the hint directly; used by tests. */
export function setAppHint(hint: AppHint | null): void {
  current = hint;
}
