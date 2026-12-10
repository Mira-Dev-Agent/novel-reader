/**
 * App update state shared by the update notice (under the top bar) and the Android app row in Settings.
 *
 * - The daily check runs only inside the app (a launch hint, hint.ts). Its attempts are recorded in
 *   localStorage, shared by every tab of the reader, and claimed under a cross-tab lock before the request is
 *   sent (see `checkDaily`): after a successful check the next one is due 24 hours later, after a failed or
 *   unfinished one an hour later. A newer version shows the notice; failures are silent.
 * - Check for app update (Settings, inside the app) runs the same check on demand and shows its progress and
 *   result: the update prompt, "up to date" or an error.
 * - Settings always shows the newest published version and downloads it, inside the app or not.
 * - Update (on the notice or prompt) and the Settings download run `runUpdate`, which re-reads the manifest,
 *   downloads and checks the APK, and hands it to the browser only if it matched.
 *
 * Only one check or download runs at a time; actions started while one runs are ignored. Every action the
 * user takes (a check, a download, Later) supersedes a daily check still in flight, whose result is then
 * dropped, so it can't bring back a notice the user has just dealt with.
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
import { webLocks } from "@/src/offline/locks.ts";

/**
 * localStorage key of the last daily check attempt, `{ "at": <ms since the epoch>, "ok": <boolean> }`. `ok`
 * is false from the moment an attempt is claimed until it succeeds, so an attempt that failed or never
 * finished (the app was closed mid-request) counts as a failure.
 */
export const LAST_CHECK_KEY = "novel-reader-app-update-checked";
/** Time from a successful check to the next daily one. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * Time from a failed or unfinished check to the next attempt. Shorter than a day, so an update published
 * while the phone was offline still shows the same day, but long enough that a phone that stays offline
 * doesn't send a request each time the app comes back to the front.
 */
export const FAILED_RETRY_MS = 60 * 60 * 1000;
/** Web Lock held while a tab reads and claims the attempt record, so two tabs can't both claim one check. */
export const CHECK_LOCK = "novel-reader-app-update-check";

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

interface CheckRecord {
  at: number;
  ok: boolean;
}

/**
 * The record as this page last wrote it, used where localStorage can't be read or written (blocked site
 * data). The limits then hold for this page only, which still stops a retry on every visibility change.
 */
let memoryRecord: CheckRecord | null = null;

function parseRecord(raw: string | null): CheckRecord | null {
  if (raw === null) return null;
  try {
    const data = JSON.parse(raw) as unknown;
    if (typeof data !== "object" || data === null) return null;
    const { at, ok } = data as { at?: unknown; ok?: unknown };
    return typeof at === "number" && Number.isFinite(at) && typeof ok === "boolean" ? { at, ok } : null;
  } catch {
    return null;
  }
}

function readRecord(): CheckRecord | null {
  try {
    return parseRecord(localStorage.getItem(LAST_CHECK_KEY));
  } catch {
    return memoryRecord;
  }
}

function writeRecord(record: CheckRecord): void {
  memoryRecord = record;
  try {
    localStorage.setItem(LAST_CHECK_KEY, JSON.stringify(record));
  } catch {
    // Kept in memory only (see memoryRecord).
  }
}

/** Whether a daily check is due at `now`. A record in the future (a changed clock) doesn't block checks. */
function isDue(record: CheckRecord | null, now: number): boolean {
  if (record === null || record.at > now) return true;
  return now - record.at >= (record.ok ? CHECK_INTERVAL_MS : FAILED_RETRY_MS);
}

/**
 * Counts the user's update actions (checks, downloads, Later). A daily check notes the count when it starts
 * and drops its result if the count moved on while its request was out.
 */
let actionCount = 0;
let dailyRunning = false;

/**
 * Runs the background check if the page is inside the app and a check is due (see `isDue`).
 *
 * The attempt is claimed before the request is sent: under the cross-tab lock, the record is read and, if a
 * check is due, overwritten with this attempt (`ok: false`). Another tab that wants to check waits for the
 * lock, then finds the claim and stops, so one due check sends one request however many tabs ask. The lock is
 * held only for that read and write, not for the request. Within this page `dailyRunning` stops load and
 * visibility events from starting a second check while one is out.
 */
export async function checkDaily(now: number = Date.now()): Promise<void> {
  const hint = getAppHint();
  if (!hint || view.phase !== null || dailyRunning) return;
  dailyRunning = true;
  const startedAt = actionCount;
  try {
    const claimed = await webLocks().request(CHECK_LOCK, () => {
      if (!isDue(readRecord(), now)) return Promise.resolve(false);
      writeRecord({ at: now, ok: false });
      return Promise.resolve(true);
    });
    if (!claimed) return;
    let manifest: AppManifest;
    try {
      manifest = await fetchLatest();
    } catch {
      // The claim stays as a failed attempt, so the next one waits FAILED_RETRY_MS.
      return;
    }
    writeRecord({ at: now, ok: true });
    // Something the user did while the request was out decides what shows now; this result is older.
    if (actionCount !== startedAt) return;
    set({ latest: { status: "ok", manifest } });
    // Read afresh: an offer or a running step may have appeared while this check was out.
    const current = getAppUpdate();
    if (isNewerThan(manifest, hint.code) && current.offer === null && current.phase === null)
      set({ offer: { manifest, style: "notice", installedCode: hint.code } });
  } finally {
    dailyRunning = false;
  }
}

/** Check for app update: the on-demand check inside the app, with its progress and result shown. */
export async function checkNow(): Promise<void> {
  const hint = getAppHint();
  if (!hint || view.phase !== null) return;
  actionCount += 1;
  set({ phase: "checking", message: null, offer: null });
  try {
    const manifest = await fetchLatest();
    writeRecord({ at: Date.now(), ok: true });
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

async function run(manifest: AppManifest, installedCode: number | null, reinstall: boolean): Promise<void> {
  if (view.phase !== null) return;
  actionCount += 1;
  set({ offer: null, message: null, phase: "checking" });
  try {
    const outcome = await runUpdate(
      manifest,
      installedCode,
      {
        onPhase: (phase) => {
          set({ phase });
        },
        save,
      },
      { reinstall },
    );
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
    else set({ message: { kind: "upToDate" }, latest: { status: "ok", manifest: outcome.manifest } });
  } catch (error) {
    set({ message: { kind: "error", error: errorKind(error) } });
  } finally {
    set({ phase: null });
  }
}

/** Update on the notice or prompt: downloads the offered version. */
export function confirmOffer(): Promise<void> {
  const offer = view.offer;
  return offer ? run(offer.manifest, offer.installedCode, false) : Promise.resolve();
}

/**
 * The Settings download: the newest published version, offered in any browser. The version shown is
 * downloaded even when it is the installed one (a reinstall). If a different version was published
 * meanwhile, it is judged against the installed version where a launch hint names it: a newer one needs its
 * own confirmation, an older one (a release rolled back) isn't offered. Outside the app every version counts
 * as newer.
 */
export function downloadLatest(): Promise<void> {
  const manifest = view.latest.manifest;
  return manifest ? run(manifest, getAppHint()?.code ?? null, true) : Promise.resolve();
}

/** Later: hides the offer until the next check finds it again. */
export function dismissOffer(): void {
  actionCount += 1;
  set({ offer: null });
}

export function dismissMessage(): void {
  set({ message: null });
}

/** Resets the state and replaces the file saver; used by tests. */
export function resetAppUpdate(saver: (blob: Blob, name: string) => void = saveFile): void {
  view = initial;
  dailyRunning = false;
  memoryRecord = null;
  save = saver;
  for (const listener of listeners) listener();
}
