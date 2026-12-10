/**
 * Reading the app update manifest and downloading the APK with a checksum check.
 *
 * Both requests go to the Worker's app routes (shared/appRoutes.ts) with the Access session cookie, under a
 * deadline, with `redirect: "manual"` so an expired session's sign-in redirect is seen as such instead of being
 * followed. Refusals are reported the way content loads report them: an expired session to the connection
 * state (which shows Sign in again), an owner denial to the denial flag.
 *
 * The APK's bytes are read into a buffer no larger than the manifest's size (a longer body is cancelled), their
 * size and SHA-256 compared with the manifest, and only then handed to the browser's download as a blob, so
 * the file that reaches Android's installer is the one that was checked.
 *
 * `runUpdate` is the whole flow for one confirmed offer, including what happens when the APK is replaced
 * while it runs (see its comment).
 */
import {
  APP_APK_PATH,
  APP_LATEST_PATH,
  APP_UPDATER_HEADER,
  APP_UPDATER_VALUE,
  MAX_APK_SIZE,
  isNewerThan,
  isReinstallable,
  parseAppManifest,
  type AppManifest,
} from "@/shared/appUpdate.ts";
import { DeadlineError, withDeadline } from "@/src/lib/deadline.ts";
import { refusalOf } from "@/src/lib/refusal.ts";
import { isNetworkFailure, reportConnection } from "@/src/state/connection.ts";
import { getDenial } from "@/src/state/denial.ts";

/** How long the manifest request may take. */
export const LATEST_TIMEOUT_MS = 15_000;
/** How long the APK download, body included, may take: up to 64 MiB on a slow mobile connection. */
export const APK_TIMEOUT_MS = 10 * 60_000;
export const APK_TYPE = "application/vnd.android.package-archive";

/**
 * Why an update step failed:
 * - `session`: the sign-in session has expired;
 * - `denied`: the server refuses this account;
 * - `offline`: the network is unreachable or the request timed out;
 * - `missing`: no manifest or APK is published;
 * - `invalid`: the manifest failed its checks;
 * - `mismatch`: the downloaded APK's size or SHA-256 differs from the manifest, even after a retry;
 * - `failed`: the server failed.
 */
export type UpdateErrorKind =
  "session" | "denied" | "offline" | "missing" | "invalid" | "mismatch" | "failed";

export class UpdateError extends Error {
  constructor(
    readonly kind: UpdateErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "UpdateError";
  }
}

/**
 * Sends one GET to an app route under a deadline, classifies refusals and errors, and runs `read` on a 2xx
 * answer (inside the deadline, so a stalled body times out too). Once `read` finishes, the answer clears a
 * denial recorded before the request was sent, as any authorised `/api` answer does. `headers` are sent
 * with the request.
 *
 * `outer` aborts the request from outside (an owner denial during an update, see `watchDenial`); the
 * rejection is then the signal's reason, unchanged.
 */
async function request(
  path: string,
  headers: Record<string, string>,
  timeoutMs: number,
  read: (response: Response) => Promise<void>,
  outer?: AbortSignal,
): Promise<void> {
  // What the page knew about denials when this request was sent; its success counts only if nothing was
  // heard of since (see denial.ts).
  const seen = getDenial().stamp();
  try {
    await withDeadline(timeoutMs, outer, async (signal) => {
      let response: Response;
      try {
        response = await fetch(path, {
          headers,
          credentials: "same-origin",
          redirect: "manual",
          cache: "no-store",
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        if (isNetworkFailure(error)) reportConnection("offline");
        throw new UpdateError("offline", `${path}: network error`, { cause: error });
      }
      const refusal = await refusalOf(response);
      if (refusal === "session") {
        reportConnection("session");
        throw new UpdateError("session", `${path}: sign-in expired`);
      }
      if (refusal === "denied") {
        // Latched synchronously; the database write isn't waited for.
        void getDenial().reportDenied();
        throw new UpdateError("denied", `${path}: access denied`);
      }
      reportConnection("online");
      if (response.status === 404) throw new UpdateError("missing", `${path} not found`);
      if (!response.ok) throw new UpdateError("failed", `${path}: HTTP ${String(response.status)}`);
      try {
        await read(response);
      } catch (error) {
        if (error instanceof UpdateError || signal.aborted) throw error;
        if (isNetworkFailure(error)) reportConnection("offline");
        throw new UpdateError("offline", `${path}: connection lost while reading`, { cause: error });
      }
    });
  } catch (error) {
    if (error instanceof DeadlineError) {
      reportConnection("offline");
      throw new UpdateError("offline", `${path}: timed out`, { cause: error });
    }
    throw error;
  }
  void getDenial().confirmAuthorised(seen);
}

/** Reads and checks the update manifest. `signal` aborts the request (see `request`). */
export async function fetchLatest(signal?: AbortSignal): Promise<AppManifest> {
  let text = "";
  await request(
    APP_LATEST_PATH,
    { accept: "application/json" },
    LATEST_TIMEOUT_MS,
    async (response) => {
      text = await response.text();
    },
    signal,
  );
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new UpdateError("invalid", "manifest is not JSON", { cause: error });
  }
  const result = parseAppManifest(data);
  if (!result.ok) {
    console.warn("App update manifest failed its check", result.errors);
    throw new UpdateError("invalid", result.errors.join("; "));
  }
  return result.value;
}

/** Lower-case hex of a SHA-256 digest. */
async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Reads a response body into one buffer of `limit` bytes, chunk by chunk. A body that would pass `limit`
 * is cancelled at the chunk that crosses it, so a body with no length, a wrong length or a content encoding
 * (whose header counts the encoded bytes) is never read past the size the manifest announced, and memory use
 * stays bounded by that size. Returns the bytes read, which may be fewer than `limit`.
 */
async function readBounded(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const buffer = new Uint8Array(limit);
  const body = response.body;
  if (!body) return buffer.subarray(0, 0);
  const reader = body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength > limit - total) {
      // Cancelling stops the transfer; its own failure changes nothing about the mismatch.
      await reader.cancel().catch(() => undefined);
      throw new UpdateError("mismatch", `APK is larger than ${String(limit)} bytes`);
    }
    buffer.set(value, total);
    total += value.byteLength;
  }
  return buffer.subarray(0, total);
}

/**
 * Downloads the APK and checks it against `manifest`. A size or checksum difference throws `mismatch`;
 * `onVerify` runs once the bytes are in, before the checksum is worked out. `signal` aborts the download.
 */
export async function fetchVerifiedApk(
  manifest: AppManifest,
  onVerify: () => void,
  signal?: AbortSignal,
): Promise<Blob> {
  // The manifest's check already limits `size` to MAX_APK_SIZE; the cap here doesn't depend on it.
  const limit = Math.min(manifest.size, MAX_APK_SIZE);
  let bytes = new Uint8Array(0);
  await request(
    APP_APK_PATH,
    // The APK route answers only requests carrying the updater's header (shared/appRoutes.ts).
    { accept: APK_TYPE, [APP_UPDATER_HEADER]: APP_UPDATER_VALUE },
    APK_TIMEOUT_MS,
    async (response) => {
      // A declared length that already disagrees ends the download before the body is read. With a content
      // encoding the header counts the encoded bytes, so only the decoded count from readBounded applies.
      const length = response.headers.get("content-length");
      const encoded = response.headers.has("content-encoding");
      if (length !== null && !encoded && Number(length) !== manifest.size) {
        await response.body?.cancel();
        throw new UpdateError("mismatch", `APK size ${length} differs from ${String(manifest.size)}`);
      }
      bytes = await readBounded(response, limit);
    },
    signal,
  );
  onVerify();
  // Only a complete body of exactly the announced size is hashed.
  if (bytes.byteLength !== manifest.size)
    throw new UpdateError(
      "mismatch",
      `APK size ${String(bytes.byteLength)} differs from ${String(manifest.size)}`,
    );
  if ((await sha256Hex(bytes)) !== manifest.sha256)
    throw new UpdateError("mismatch", "APK checksum differs from the manifest");
  return new Blob([bytes], { type: APK_TYPE });
}

/** The file name a verified APK is saved under. */
export const apkFileName = (manifest: AppManifest): string => `library-${manifest.version}.apk`;

/**
 * Hands a verified file to the browser's download through a blob URL and `<a download>`. On Android, Chrome
 * shows its download notice, and opening the file from there starts the package installer.
 */
export function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  // The download reads the blob after the click returns, so the URL is released only once it has had time.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}

export type UpdatePhase = "checking" | "downloading" | "verifying";

/**
 * How a confirmed update ended:
 * - `saved`: the checked APK was handed to the browser's download;
 * - `reprompt`: a different version was published meanwhile and is still newer than the installed one; it
 *   needs its own confirmation, so nothing was downloaded for it;
 * - `dropped`: the published version (`manifest`) is no longer one to offer: not newer than the installed one.
 */
export type UpdateOutcome =
  | { kind: "saved"; manifest: AppManifest }
  | { kind: "reprompt"; manifest: AppManifest }
  | { kind: "dropped"; manifest: AppManifest };

export interface UpdateDeps {
  onPhase: (phase: UpdatePhase) => void;
  save: (blob: Blob, name: string) => void;
}

export interface UpdateOptions {
  /**
   * The user picked the offered version itself (the Settings download), so it is downloaded when it is the
   * installed version as well as when it is newer (`isReinstallable`); an older one is still dropped. A
   * different version published meanwhile is judged against the installed code as usual.
   */
  reinstall?: boolean;
}

/**
 * Ends an update once the account is refused. An owner denial while an update runs (classified by this page,
 * or heard of from another tab or the service worker) means nothing more may be fetched or saved for it: the
 * watched signal aborts the request in flight, and `check` throws at each step that would start a request or
 * save a file.
 *
 * It relies on the denial state's in-memory latch, never on the database: `reportDenied` and `heard` latch
 * an observation synchronously, before its write starts, so `isDenied()` turns true at that moment and the
 * `subscribe` listeners run then, aborting the update even while the write is pending or failing. `check`
 * reads `isDenied()` again at each step.
 *
 * A denial that came and went between two looks (latched, then superseded by a later authorised answer) is
 * caught two ways: the listener ran when it latched, and its recorded generation is higher than the one the
 * update started with (generations move on only when a new observation is recorded).
 */
function watchDenial(): { signal: AbortSignal; check: () => void; stop: () => void } {
  const denial = getDenial();
  const startGeneration = denial.generation();
  const controller = new AbortController();
  const deniedSinceStart = (): boolean => {
    if (denial.isDenied()) return true;
    const generation = denial.generation();
    return startGeneration !== null && generation !== null && generation > startGeneration;
  };
  const update = () => {
    if (!controller.signal.aborted && deniedSinceStart())
      controller.abort(new UpdateError("denied", "access denied during the update"));
  };
  const unsubscribe = denial.subscribe(update);
  update();
  return {
    signal: controller.signal,
    check: () => {
      update();
      if (controller.signal.aborted) throw controller.signal.reason;
    },
    stop: () => {
      unsubscribe();
    },
  };
}

/**
 * Runs one confirmed update of `offer`. `installedCode` is the installed app's version code, or null when
 * unknown (an ordinary browser tab), in which case every published version counts as newer.
 *
 * 1. The manifest is read again first. If its version changed since the offer was shown, nothing is
 *    downloaded: a version that is still newer comes back as `reprompt`, otherwise `dropped`. Only the
 *    version the user confirmed is ever downloaded. The same version is downloaded if it is newer than the
 *    installed one, or, with `reinstall`, if it is the installed one.
 * 2. The APK is downloaded and checked against that fresh manifest.
 * 3. On a mismatch (the APK was replaced between reading the manifest and downloading it), the manifest is
 *    read once more. The same version means the download is retried once, and a second mismatch fails with
 *    `mismatch`. A different version ends as in step 1.
 * Nothing is saved unless the bytes matched. An owner denial at any point ends the update with `denied`
 * before anything else is fetched or saved (`watchDenial`).
 */
export async function runUpdate(
  offer: AppManifest,
  installedCode: number | null,
  deps: UpdateDeps,
  options: UpdateOptions = {},
): Promise<UpdateOutcome> {
  const settle = (manifest: AppManifest): UpdateOutcome =>
    isNewerThan(manifest, installedCode) ? { kind: "reprompt", manifest } : { kind: "dropped", manifest };

  const denial = watchDenial();
  try {
    denial.check();
    deps.onPhase("checking");
    let latest = await fetchLatest(denial.signal);
    denial.check();
    if (latest.versionCode !== offer.versionCode) return settle(latest);
    const allowed = options.reinstall
      ? isReinstallable(latest, installedCode)
      : isNewerThan(latest, installedCode);
    if (!allowed) return { kind: "dropped", manifest: latest };

    for (let attempt = 0; ; attempt += 1) {
      deps.onPhase("downloading");
      try {
        const blob = await fetchVerifiedApk(
          latest,
          () => {
            deps.onPhase("verifying");
          },
          denial.signal,
        );
        denial.check();
        deps.save(blob, apkFileName(latest));
        return { kind: "saved", manifest: latest };
      } catch (error) {
        if (!(error instanceof UpdateError) || error.kind !== "mismatch" || attempt > 0) throw error;
      }
      denial.check();
      deps.onPhase("checking");
      const again = await fetchLatest(denial.signal);
      denial.check();
      if (again.versionCode !== latest.versionCode) return settle(again);
      latest = again;
    }
  } finally {
    denial.stop();
  }
}
