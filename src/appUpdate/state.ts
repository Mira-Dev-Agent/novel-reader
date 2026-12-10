/**
 * App update state shared by the update notice (under the top bar) and the Android app row in Settings.
 *
 * - The daily check runs only inside the app (a launch hint, hint.ts), at most once per 24 hours per browser:
 *   the time of the last successful check is kept in localStorage. A newer version shows the notice. Its
 *   failures are silent and leave the time unchanged, so the next launch tries again.
 * - Check for app update (Settings, inside the app) runs the same check on demand and shows its progress and
 *   result: the update prompt, "up to date" or an error.
 * - Settings always shows the newest published version and downloads it, inside the app or not.
 * - Update (on the notice or prompt) and the Settings download run `runUpdate`, which re-reads the manifest,
 *   downloads and checks the APK, and hands it to the browser only if it matched.
 *
 * Only one check or download runs at a time; actions started while one runs are ignored.
 */
import { useSyncExternalStore } from "react";
import { isNewerThan, type AppManifest } from "@/shared/appUpdate.ts";
import { getAppHint } from "@/src/appUpdate/hint.ts";
import {
  UpdateError,
  fetchLatest,
  runUpdate,
  saveFile,
  type UpdateErrorKind,
  type UpdatePhase,
} from "@/src/appUpdate/download.ts";

/** localStorage key of the last successful daily check's time (milliseconds since the epoch). */
export const LAST_CHECK_KEY = "novel-reader-app-update-checked";
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * An update waiting for the user's choice. `style` is how it is shown: `notice` for the daily check's
 * "App update <version> available", `prompt` for the "Library <version>" confirmation after an on-demand
 * check or after a different version replaced the one being downloaded. `installedCode` is what it was
 * compared with (null for the Settings download outside the app).
 */
export interface Offer {
  manifest: AppManifest;
  style: "notice" | "prompt";
  installedCode: number | null;
}

export type UpdateMessage =
  { kind: "error"; error: UpdateErrorKind } | { kind: "upToDate" } | { kind: "saved"; version: string };

export interface AppUpdateView {
  /** The step running now, or null when idle. */
  phase: UpdatePhase | null;
  offer: Offer | null;
  message: UpdateMessage | null;
  /** The newest published version, for the Settings row. */
  latest: { status: "idle" | "loading" | "ok" | "error"; manifest: AppManifest | null };
}

const initial: AppUpdateView = {
  phase: null,
  offer: null,
  message: null,
  latest: { status: "idle", manifest: null },
};

let view: AppUpdateView = initial;
const listeners = new Set<() => void>();
let save: (blob: Blob, name: string) => void = saveFile;

function set(patch: Partial<AppUpdateView>): void {
  view = { ...view, ...patch };
  for (const listener of listeners) listener();
}

export const getAppUpdate = (): AppUpdateView => view;

/** The update state, re-rendering when it changes. */
export function useAppUpdate(): AppUpdateView {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, getAppUpdate);
}

const errorKind = (error: unknown): UpdateErrorKind => (error instanceof UpdateError ? error.kind : "failed");

function readLastCheck(): number {
  try {
    const value = Number(localStorage.getItem(LAST_CHECK_KEY));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function writeLastCheck(time: number): void {
  try {
    localStorage.setItem(LAST_CHECK_KEY, String(time));
  } catch {
    // Without storage the check simply runs again on the next launch.
  }
}

let dailyRunning = false;

/** Runs the background check if the page is inside the app and the last one is a day old. */
export async function checkDaily(now: number = Date.now()): Promise<void> {
  const hint = getAppHint();
  if (!hint || view.phase !== null || dailyRunning) return;
  const last = readLastCheck();
  // A time in the future (a changed clock) doesn't block checks indefinitely.
  if (last <= now && now - last < CHECK_INTERVAL_MS) return;
  let manifest: AppManifest;
  // Load and visibility can both ask while one check is out; only one request is sent.
  dailyRunning = true;
  try {
    manifest = await fetchLatest();
  } catch {
    return;
  } finally {
    dailyRunning = false;
  }
  writeLastCheck(now);
  set({ latest: { status: "ok", manifest } });
  // Read afresh: an on-demand check or a download may have started while this one was out.
  const current = getAppUpdate();
  if (isNewerThan(manifest, hint.code) && current.offer === null && current.phase === null)
    set({ offer: { manifest, style: "notice", installedCode: hint.code } });
}

/** Check for app update: the on-demand check inside the app, with its progress and result shown. */
export async function checkNow(): Promise<void> {
  const hint = getAppHint();
  if (!hint || view.phase !== null) return;
  set({ phase: "checking", message: null, offer: null });
  try {
    const manifest = await fetchLatest();
    writeLastCheck(Date.now());
    set({ latest: { status: "ok", manifest } });
    if (isNewerThan(manifest, hint.code))
      set({ offer: { manifest, style: "prompt", installedCode: hint.code } });
    else set({ message: { kind: "upToDate" } });
  } catch (error) {
    set({ message: { kind: "error", error: errorKind(error) } });
  } finally {
    set({ phase: null });
  }
}

/** Loads the newest published version for the Settings row, unless it is loaded or loading already. */
export async function loadLatest(): Promise<void> {
  if (view.latest.status === "loading" || view.latest.status === "ok") return;
  set({ latest: { status: "loading", manifest: null } });
  try {
    set({ latest: { status: "ok", manifest: await fetchLatest() } });
  } catch {
    set({ latest: { status: "error", manifest: null } });
  }
}

async function run(manifest: AppManifest, installedCode: number | null): Promise<void> {
  if (view.phase !== null) return;
  set({ offer: null, message: null, phase: "checking" });
  try {
    const outcome = await runUpdate(manifest, installedCode, {
      onPhase: (phase) => {
        set({ phase });
      },
      save,
    });
    if (outcome.kind === "saved")
      set({
        message: { kind: "saved", version: outcome.manifest.version },
        latest: { status: "ok", manifest: outcome.manifest },
      });
    else if (outcome.kind === "reprompt")
      set({
        offer: { manifest: outcome.manifest, style: "prompt", installedCode },
        latest: { status: "ok", manifest: outcome.manifest },
      });
    else set({ message: { kind: "upToDate" } });
  } catch (error) {
    set({ message: { kind: "error", error: errorKind(error) } });
  } finally {
    set({ phase: null });
  }
}

/** Update on the notice or prompt: downloads the offered version. */
export function confirmOffer(): Promise<void> {
  const offer = view.offer;
  return offer ? run(offer.manifest, offer.installedCode) : Promise.resolve();
}

/**
 * The Settings download: the newest published version, offered in any browser. No installed version is
 * compared, so it also reinstalls the current version; a version published meanwhile still needs its own
 * confirmation.
 */
export function downloadLatest(): Promise<void> {
  const manifest = view.latest.manifest;
  return manifest ? run(manifest, null) : Promise.resolve();
}

/** Later: hides the offer until the next check finds it again. */
export function dismissOffer(): void {
  set({ offer: null });
}

export function dismissMessage(): void {
  set({ message: null });
}

/** Resets the state and replaces the file saver; used by tests. */
export function resetAppUpdate(saver: (blob: Blob, name: string) => void = saveFile): void {
  view = initial;
  dailyRunning = false;
  save = saver;
  for (const listener of listeners) listener();
}
