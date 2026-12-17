import { log, errorName } from "@/src/lib/diagnostics.ts";
/**
 * App update state shared by the update notice (under the top bar) and the Android app row in Settings.
 *
 * - The daily check runs only inside the app (a launch hint, hint.ts), at most once in 24 hours across every
 *   tab of the reader: each attempt is recorded in localStorage and claimed under a cross-tab lock before its
 *   request is sent (see `checkDaily`), and a failed attempt counts too. A newer version shows the notice;
 *   failures are silent.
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
import { isNewerThan, isReinstallable, type AppManifest } from "@/shared/appUpdate.ts";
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
 * localStorage key of the last update check, `{ "at": <ms since the epoch> }`: when a daily check was claimed
 * (whether it then succeeded, failed or never finished) or an on-demand check succeeded.
 */
export const LAST_CHECK_KEY = "novel-reader-app-update-checked";
/** Time from one update check to the next automatic one. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Web Lock held while a tab reads and claims the attempt record, so two tabs can't both claim one check. */
export const CHECK_LOCK = "novel-reader-app-update-check";

/**
 * An update waiting for the user's choice. `style` is how it is shown: `notice` for the daily check's
 * "App update <version> available", `prompt` for the "Arcanum <version>" confirmation after an on-demand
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
  if (patch.phase === "checking" || patch.latest?.status === "loading") log("updates", "app check");
  if (patch.latest?.status === "ok") log("updates", "latest", { version: patch.latest.manifest?.version });
  if (patch.offer) log("updates", "available", { version: patch.offer.manifest.version });
  if (patch.message)
    log(
      "updates",
      "app result",
      { kind: patch.message.kind },
      patch.message.kind === "error" ? "warn" : "info",
    );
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
}

/**
 * The record as this page last wrote it. It stands in for localStorage where storage can't be read (blocked
 * site data), and covers a write that failed while reads still work (a full quota), where storage keeps
 * answering with an older record. The limit then holds for this page alone, which still stops a check on
 * every visibility change.
 */
let memoryRecord: CheckRecord | null = null;

function parseRecord(raw: string | null): CheckRecord | null {
  if (raw === null) return null;
  try {
    const data = JSON.parse(raw) as unknown;
    if (typeof data !== "object" || data === null) return null;
    const { at } = data as { at?: unknown };
    return typeof at === "number" && Number.isFinite(at) ? { at } : null;
  } catch {
    return null;
  }
}

/**
 * The newest record that storage or this page's memory holds, as seen at `now`. Storage has other tabs'
 * claims; memory has this page's own when storage refused the write. Records dated after `now` (from a clock
 * that was later turned back) only count when there is nothing else, and then `isDue` ignores them.
 */
function readRecord(now: number): CheckRecord | null {
  let stored: CheckRecord | null;
  try {
    stored = parseRecord(localStorage.getItem(LAST_CHECK_KEY));
  } catch {
    stored = null;
  }
  const records = [stored, memoryRecord].filter((record): record is CheckRecord => record !== null);
  const past = records.filter((record) => record.at <= now);
  const pool = past.length > 0 ? past : records;
  return pool.reduce<CheckRecord | null>(
    (newest, record) => (newest && newest.at >= record.at ? newest : record),
    null,
  );
}

function writeRecord(record: CheckRecord): void {
  memoryRecord = record;
  try {
    localStorage.setItem(LAST_CHECK_KEY, JSON.stringify(record));
  } catch {
    // Kept in memory only (see memoryRecord and readRecord).
  }
}

/** Whether a daily check is due at `now`. A record in the future (a changed clock) doesn't block checks. */
function isDue(record: CheckRecord | null, now: number): boolean {
  if (record === null || record.at > now) return true;
  return now - record.at >= CHECK_INTERVAL_MS;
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
 * check is due, overwritten with this attempt's time. The claim stands whatever the request's outcome, so a
 * failed check (offline, an expired session) also waits a day; Check for app update stays available
 * meanwhile. Another tab that wants to check waits for the
 * lock, then finds the claim and stops, so one due check sends one request however many tabs ask. The lock is
 * held only for that read and write, not for the request. Within this page `dailyRunning` stops load and
 * visibility events from starting a second check while one is out.
 *
 * `clock` is read once, inside the lock, and that one time is both compared with the record and written as the
 * claim. Read before waiting for the lock, it could be older than a check another tab recorded meanwhile, which
 * would then look like a record from the future and wrongly count as due.
 *
 * A result that no user action overtook decides the automatic notice: a newer version shows it, or replaces
 * the version an open notice names (a release replaced since); a version no longer newer than the installed
 * one (a rollback) closes it. An on-demand prompt (`style: "prompt"`) and a running step are left alone.
 */
export async function checkDaily(clock: () => number = Date.now): Promise<void> {
  const hint = getAppHint();
  if (!hint || view.phase !== null || dailyRunning) return;
  dailyRunning = true;
  const startedAt = actionCount;
  try {
    const claimed = await webLocks().request(CHECK_LOCK, () => {
      const now = clock();
      if (!isDue(readRecord(now), now)) return Promise.resolve(false);
      writeRecord({ at: now });
      return Promise.resolve(true);
    });
    if (!claimed) return;
    let manifest: AppManifest;
    try {
      log("updates", "daily check");
      manifest = await fetchLatest();
    } catch (error) {
      log("updates", "daily check failed", { error: errorName(error) }, "warn");
      // The claim already counts as the day's check.
      return;
    }
    // Something the user did while the request was out decides what shows now; this result is older.
    if (actionCount !== startedAt) return;
    set({ latest: { status: "ok", manifest } });
    // Read afresh: an offer or a running step may have appeared while this check was out.
    const current = getAppUpdate();
    if (current.phase !== null || current.offer?.style === "prompt") return;
    if (isNewerThan(manifest, hint.code)) {
      if (
        current.offer?.manifest.versionCode !== manifest.versionCode ||
        current.offer.manifest.sha256 !== manifest.sha256
      )
        set({ offer: { manifest, style: "notice", installedCode: hint.code } });
    } else if (current.offer !== null) set({ offer: null });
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
    writeRecord({ at: Date.now() });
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
  } catch (error) {
    log("updates", "latest failed", { error: errorName(error) }, "warn");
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
 * downloaded even when it is the installed one (a reinstall), but not when it is older than the installed
 * one; the Settings row doesn't offer it then (`canDownload`). If a different version was published
 * meanwhile, it is judged against the installed version where a launch hint names it: a newer one needs its
 * own confirmation, an older one (a release rolled back) isn't offered. Outside the app every version counts
 * as newer.
 */
export function downloadLatest(): Promise<void> {
  const manifest = view.latest.manifest;
  const installedCode = getAppHint()?.code ?? null;
  return manifest && isReinstallable(manifest, installedCode)
    ? run(manifest, installedCode, true)
    : Promise.resolve();
}

/** Whether the Settings row offers `manifest` for download, given the installed version from the launch hint. */
export function canDownload(manifest: AppManifest): boolean {
  return isReinstallable(manifest, getAppHint()?.code ?? null);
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
