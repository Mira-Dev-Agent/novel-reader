/**
 * Reading the app update manifest and downloading the APK with a checksum check.
 *
 * Both requests go to the Worker's app routes (shared/appRoutes.ts) with the Access session cookie, under a
 * deadline, with `redirect: "manual"` so an expired session's sign-in redirect is seen as such instead of being
 * followed. Refusals are reported the way content loads report them: an expired session to the connection
 * state (which shows Sign in again), an owner denial to the denial flag.
 *
 * The APK's bytes are read in full, their size and SHA-256 compared with the manifest, and only then handed to
 * the browser's download as a blob, so the file that reaches Android's installer is the one that was checked.
 *
 * `runUpdate` is the whole flow for one confirmed offer, including what happens when the APK is replaced
 * while it runs (see its comment).
 */
import {
  APP_APK_PATH,
  APP_LATEST_PATH,
  MAX_APK_SIZE,
  isNewerThan,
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
 * denial recorded before the request was sent, as any authorised `/api` answer does.
 */
async function request(
  path: string,
  accept: string,
  timeoutMs: number,
  read: (response: Response) => Promise<void>,
): Promise<void> {
  // What the page knew about denials when this request was sent; its success counts only if nothing was
  // heard of since (see denial.ts).
  const seen = getDenial().stamp();
  try {
    await withDeadline(timeoutMs, undefined, async (signal) => {
      let response: Response;
      try {
        response = await fetch(path, {
          headers: { accept },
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

/** Reads and checks the update manifest. */
export async function fetchLatest(): Promise<AppManifest> {
  let text = "";
  await request(APP_LATEST_PATH, "application/json", LATEST_TIMEOUT_MS, async (response) => {
    text = await response.text();
  });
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
async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Downloads the APK and checks it against `manifest`. A size or checksum difference throws `mismatch`;
 * `onVerify` runs once the bytes are in, before the checksum is worked out.
 */
export async function fetchVerifiedApk(manifest: AppManifest, onVerify: () => void): Promise<Blob> {
  let bytes = new ArrayBuffer(0);
  await request(APP_APK_PATH, APK_TYPE, APK_TIMEOUT_MS, async (response) => {
    // A declared length that already disagrees ends the download before the body is read. With a content
    // encoding the header counts the encoded bytes, so only the decoded size checked below applies.
    const length = response.headers.get("content-length");
    const encoded = response.headers.has("content-encoding");
    if (length !== null && !encoded && Number(length) !== manifest.size) {
      await response.body?.cancel();
      throw new UpdateError("mismatch", `APK size ${length} differs from ${String(manifest.size)}`);
    }
    bytes = await response.arrayBuffer();
  });
  onVerify();
  if (bytes.byteLength !== manifest.size || bytes.byteLength > MAX_APK_SIZE)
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
 * - `dropped`: the published version is no longer newer than the installed one.
 */
export type UpdateOutcome =
  | { kind: "saved"; manifest: AppManifest }
  | { kind: "reprompt"; manifest: AppManifest }
  | { kind: "dropped" };

export interface UpdateDeps {
  onPhase: (phase: UpdatePhase) => void;
  save: (blob: Blob, name: string) => void;
}

/**
 * Runs one confirmed update of `offer`. `installedCode` is the installed app's version code, or null when
 * unknown (an ordinary browser tab), in which case every published version counts as newer.
 *
 * 1. The manifest is read again first. If its version changed since the offer was shown, nothing is
 *    downloaded: a version that is still newer comes back as `reprompt`, otherwise `dropped`. Only the
 *    version the user confirmed is ever downloaded.
 * 2. The APK is downloaded and checked against that fresh manifest.
 * 3. On a mismatch (the APK was replaced between reading the manifest and downloading it), the manifest is
 *    read once more. The same version means the download is retried once, and a second mismatch fails with
 *    `mismatch`. A different version ends as in step 1.
 * Nothing is saved unless the bytes matched.
 */
export async function runUpdate(
  offer: AppManifest,
  installedCode: number | null,
  deps: UpdateDeps,
): Promise<UpdateOutcome> {
  const settle = (manifest: AppManifest): UpdateOutcome =>
    isNewerThan(manifest, installedCode) ? { kind: "reprompt", manifest } : { kind: "dropped" };

  deps.onPhase("checking");
  let latest = await fetchLatest();
  if (latest.versionCode !== offer.versionCode) return settle(latest);
  if (!isNewerThan(latest, installedCode)) return { kind: "dropped" };

  for (let attempt = 0; ; attempt += 1) {
    deps.onPhase("downloading");
    try {
      const blob = await fetchVerifiedApk(latest, () => {
        deps.onPhase("verifying");
      });
      deps.save(blob, apkFileName(latest));
      return { kind: "saved", manifest: latest };
    } catch (error) {
      if (!(error instanceof UpdateError) || error.kind !== "mismatch" || attempt > 0) throw error;
    }
    deps.onPhase("checking");
    const again = await fetchLatest();
    if (again.versionCode !== latest.versionCode) return settle(again);
    latest = again;
  }
}
