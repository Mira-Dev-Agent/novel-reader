/**
 * The Worker's client for the signer Lambda (signer/), used when `CONTENT_SOURCE` is `signer`: it obtains
 * short-lived, read-only S3 credentials and keeps them in memory for this isolate.
 *
 * `readCredentials` returns the cached credentials while they have more than `REFRESH_MARGIN_MS` left, and
 * otherwise asks the signer, authenticating the request with the channel MAC (shared/signerChannel.ts) and
 * passing on the owner's Access assertion. Callers run the Access and owner checks before asking, so cached
 * credentials are only ever used for a request that passed them.
 *
 * One cache entry per isolate, keyed by the whole signer configuration (URL, key ID and channel key), so a
 * changed secret never reuses credentials obtained under the old one. Only fully checked answers are stored,
 * and an answer replaces the entry only when it expires strictly later, so a slow answer arriving after a
 * newer one never takes its place, and an entry stays the same object while it is in use.
 *
 * Concurrent requests on an isolate without usable credentials share one signer call. The shared promise
 * resolves with plain data, which other requests may await. If the request that started the call is cancelled,
 * the Workers runtime may cancel the call's I/O with it, so the promise may never settle. Each shared call
 * therefore has a deadline, `SIGNER_TIMEOUT_MS` after it started; its own fetch is aborted by then. A call past
 * its deadline is dead, and gets exactly one successor, recorded on it by `successor` (synchronously, so no
 * other request can slip in between). Whoever notices first creates it: a new request finding the dead call
 * (which then waits for the successor) or a waiter whose wait ran out. Every waiter on the dead call then
 * shares that successor and its result, including a failure, even if the successor has already finished. A
 * waiter whose successor also misses its deadline answers `ok: false`.
 * A shared call that failed is not repeated by its waiters.
 *
 * After S3 refuses a request (403), `refreshAfterRefusal` decides whether to try fresh credentials. S3 also
 * answers 403 for a missing object, since the credentials can't list the bucket. So only credentials that are
 * still the cached entry, are at least `FORCED_REFRESH_MIN_AGE_MS` old and haven't been force-refreshed
 * before are replaced, and the entry is marked before any I/O starts. Concurrent refusals therefore cause one
 * signer call, and the existing entry keeps serving other requests meanwhile. A run of missing objects costs
 * at most one signer call per entry, and so about one per `FORCED_REFRESH_MIN_AGE_MS` per isolate.
 *
 * Any signer failure (unreachable, timeout, throttled, a channel or configuration error, or an unexpected
 * answer) is reported as `ok: false`: the user gets a temporary error, never "not found" or "no access", and
 * the signer's own error code is logged here instead of being passed on. Credentials never reach the logs.
 */
import {
  CREDENTIAL_LIFETIME_SECONDS,
  MAX_AGE_SECONDS,
  MAX_ASSERTION_CHARS,
  importChannelKey,
  signRequest,
} from "@/shared/signerChannel.ts";

export interface SignerConfig {
  /** The signer's Function URL. */
  url: string;
  keyId: string;
  /** Base64url channel key (32 bytes). */
  key: string;
}

/** Credentials and the bucket they read, as checked on receipt. */
export interface ReadCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  bucket: string;
  region: string;
  /** When AWS stops accepting them, on the Worker's clock (ms). */
  expiresAtMs: number;
}

/** A cached credential set. The object identity marks one issuance; see `refreshAfterRefusal`. */
export interface CredentialEntry {
  readonly configId: string;
  readonly credentials: ReadCredentials;
  readonly receivedAt: number;
  forcedRefresh: boolean;
}

export type CredentialsResult = { ok: true; entry: CredentialEntry } | { ok: false };

/** Credentials are renewed once they have less than this left. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Credentials younger than this aren't replaced after a 403; the 403 then means "not found". */
export const FORCED_REFRESH_MIN_AGE_MS = 60 * 1000;
/**
 * Longest wait for one signer call. The signer keeps its own work within a 7-second budget, so this leaves
 * room for a Lambda cold start and the round trip.
 */
export const SIGNER_TIMEOUT_MS = 9000;
/** A credential set must stay valid at least this long after receipt to be accepted. */
const MIN_REMAINING_MS = REFRESH_MARGIN_MS + 60 * 1000;
/**
 * Latest acceptable expiry, measured on the Worker's clock. The channel accepts a request whose timestamp is
 * up to `MAX_AGE_SECONDS` behind the signer's clock, so the signer may run that far ahead and its credentials
 * can appear to last up to their lifetime plus that much. One more second covers the channel comparing whole
 * seconds while both clocks keep their fractions.
 */
const MAX_LIFETIME_MS = (CREDENTIAL_LIFETIME_SECONDS + MAX_AGE_SECONDS + 1) * 1000;

const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const REGION_PATTERN = /^[a-z0-9-]+$/;
const ACCESS_KEY_PATTERN = /^[A-Z0-9]{16,128}$/;

let entry: CredentialEntry | null = null;
/** A signer call other requests can join; see the file summary. */
interface SharedCall {
  readonly configId: string;
  readonly promise: Promise<CredentialsResult>;
  readonly startedAt: number;
  /** The call that replaced this one after it missed its deadline. */
  replacement: SharedCall | null;
}

let inFlight: SharedCall | null = null;
let keyCache: { secret: string; key: CryptoKey } | null = null;

/** Clears cached credentials, the shared call and the imported channel key; used by tests. */
export function resetCredentialsCache(): void {
  entry = null;
  inFlight = null;
  keyCache = null;
}

async function channelKey(secret: string): Promise<CryptoKey | null> {
  if (keyCache?.secret === secret) return keyCache.key;
  const key = await importChannelKey(secret, "sign");
  if (key) keyCache = { secret, key };
  return key;
}

function configId(config: SignerConfig): string {
  return JSON.stringify([config.url, config.keyId, config.key]);
}

/** The signer's error codes; anything else is logged as `unknown`, so no other answer text reaches the logs. */
const SIGNER_ERRORS = new Set([
  "channel",
  "unauthenticated",
  "forbidden",
  "unavailable",
  "method_not_allowed",
]);

/** The signer's success answer, checked against the time of receipt; null when anything is off. */
export function parseCredentials(data: unknown, now: number): ReadCredentials | null {
  if (typeof data !== "object" || data === null) return null;
  const { accessKeyId, secretAccessKey, sessionToken, expiresAt, bucket, region } = data as Record<
    string,
    unknown
  >;
  if (typeof accessKeyId !== "string" || !ACCESS_KEY_PATTERN.test(accessKeyId)) return null;
  if (typeof secretAccessKey !== "string" || secretAccessKey.length === 0) return null;
  // The session token is opaque and has no documented maximum length.
  if (typeof sessionToken !== "string" || sessionToken.length === 0) return null;
  if (typeof bucket !== "string" || !BUCKET_PATTERN.test(bucket)) return null;
  if (typeof region !== "string" || !REGION_PATTERN.test(region)) return null;
  // Unix seconds as an integer; a millisecond value fails the window below.
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) return null;
  const expiresAtMs = expiresAt * 1000;
  if (expiresAtMs < now + MIN_REMAINING_MS || expiresAtMs > now + MAX_LIFETIME_MS) return null;
  return { accessKeyId, secretAccessKey, sessionToken, bucket, region, expiresAtMs };
}

/** Stores `credentials` unless the entry for the same configuration expires at least as late. */
function publish(id: string, credentials: ReadCredentials): CredentialEntry {
  if (entry?.configId === id && entry.credentials.expiresAtMs >= credentials.expiresAtMs) return entry;
  entry = { configId: id, credentials, receivedAt: Date.now(), forcedRefresh: false };
  return entry;
}

/** One call to the signer; publishes and returns the checked credentials. */
async function requestCredentials(
  config: SignerConfig,
  id: string,
  assertion: string,
  deadline: number,
): Promise<CredentialsResult> {
  if (!config.url.startsWith("https://")) {
    console.error("Signer: configuration error (url)");
    return { ok: false };
  }
  const secret = await channelKey(config.key);
  if (!secret) {
    console.error("Signer: configuration error (channel key)");
    return { ok: false };
  }
  let response: Response;
  try {
    const body = await signRequest(config.keyId, secret, assertion, Date.now());
    // Signing can use up the rest of the deadline; an expired call never sends its request.
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.error("Signer: request failed", "TimeoutError");
      return { ok: false };
    }
    response = await fetch(config.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      // Ends with the call's deadline, which already started before signing.
      signal: AbortSignal.timeout(remaining),
    });
  } catch (error) {
    console.error("Signer: request failed", error instanceof Error ? error.name : "error");
    return { ok: false };
  }
  if (response.status !== 200) {
    // The code is logged, not returned: a channel error is the Worker's configuration problem, and the user
    // only ever sees a temporary error.
    let code = "unknown";
    try {
      const data = await response.json<unknown>();
      const error =
        typeof data === "object" && data !== null ? (data as { error?: unknown }).error : undefined;
      if (typeof error === "string" && SIGNER_ERRORS.has(error)) code = error;
    } catch {
      // Body wasn't JSON; the status is enough.
    }
    console.error(`Signer: HTTP ${String(response.status)} ${code}`);
    return { ok: false };
  }
  let credentials: ReadCredentials | null;
  try {
    credentials = parseCredentials(await response.json<unknown>(), Date.now());
  } catch {
    credentials = null;
  }
  if (!credentials) {
    console.error("Signer: malformed answer");
    return { ok: false };
  }
  return { ok: true, entry: publish(id, credentials) };
}

/** Resolves to null if `promise` hasn't settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

/** Starts a signer call that concurrent requests for the same configuration can join. */
function startShared(config: SignerConfig, id: string, assertion: string): SharedCall {
  const startedAt = Date.now();
  const promise = requestCredentials(config, id, assertion, startedAt + SIGNER_TIMEOUT_MS).finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { configId: id, promise, startedAt, replacement: null };
  return inFlight;
}

function isLive(call: SharedCall): boolean {
  return Date.now() - call.startedAt < SIGNER_TIMEOUT_MS;
}

/**
 * The successor of a dead call: the one already recorded on it, or else the running call for the same
 * configuration if that is live, or else a new call. Recorded on `dead` before returning.
 */
function successor(dead: SharedCall, config: SignerConfig, assertion: string): SharedCall {
  if (!dead.replacement) {
    const current = inFlight;
    dead.replacement =
      current && current !== dead && current.configId === dead.configId && isLive(current)
        ? current
        : startShared(config, dead.configId, assertion);
  }
  return dead.replacement;
}

/** Waits for `call` until its deadline; null if it hasn't settled by then. */
function untilDeadline(call: SharedCall): Promise<CredentialsResult | null> {
  return within(call.promise, Math.max(0, call.startedAt + SIGNER_TIMEOUT_MS - Date.now()));
}

/** Credentials usable for at least `REFRESH_MARGIN_MS`, from the cache or the signer. */
export async function readCredentials(config: SignerConfig, assertion: string): Promise<CredentialsResult> {
  // An assertion the signer would refuse for its length never gets credentials, cached or new.
  if (assertion.length > MAX_ASSERTION_CHARS) {
    console.error("Signer: assertion too long");
    return { ok: false };
  }
  const id = configId(config);
  if (entry?.configId === id && entry.credentials.expiresAtMs - Date.now() > REFRESH_MARGIN_MS)
    return { ok: true, entry };

  const shared = inFlight?.configId === id ? inFlight : null;
  if (!shared) return startShared(config, id, assertion).promise;
  // A dead call is never joined: its successor is (and is recorded for the dead call's own waiters).
  if (!isLive(shared)) return (await untilDeadline(successor(shared, config, assertion))) ?? { ok: false };
  // A settled shared call (success or failure) is the answer; only a call that missed its deadline is replaced.
  const joined = await untilDeadline(shared);
  if (joined) return joined;
  return (await untilDeadline(successor(shared, config, assertion))) ?? { ok: false };
}

/**
 * After S3 refused a request made with `used`, returns fresh credentials to retry with, or null when the
 * refusal should stand (see the file summary).
 */
export async function refreshAfterRefusal(
  config: SignerConfig,
  assertion: string,
  used: CredentialEntry,
): Promise<CredentialsResult | null> {
  if (entry !== used || used.forcedRefresh || Date.now() - used.receivedAt < FORCED_REFRESH_MIN_AGE_MS)
    return null;
  // Marked before any await, so concurrent refusals of the same entry don't each start a call.
  used.forcedRefresh = true;
  return requestCredentials(config, used.configId, assertion, Date.now() + SIGNER_TIMEOUT_MS);
}
