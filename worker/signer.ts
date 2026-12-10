/**
 * The Worker's client for the signer Lambda (signer/), used when `CONTENT_SOURCE` is `signer`.
 *
 * `signedUrl` asks the signer for a presigned URL for one key and upstream S3 operation, authenticating the
 * request with the channel MAC (shared/signerChannel.ts) and passing on the owner's Access assertion. URLs are
 * cached in memory per isolate, keyed by the whole signer configuration (URL, key ID and channel key, so a
 * changed secret never reuses URLs signed under the old one), key and operation (no headers are signed, so
 * none take part), and dropped 30 seconds before they expire. The cache holds at most `CACHE_LIMIT`
 * entries; the oldest is evicted first. Callers run the Access and owner checks before asking, so a cached URL
 * is only ever used for a request that passed them.
 *
 * Any signer failure (unreachable, timeout, throttled, a channel or configuration error, or an unexpected
 * answer) is reported as `unavailable`: the user gets a temporary error, never "not found" or "no access",
 * and the signer's own code is logged here instead of being passed on.
 */
import {
  MAX_AGE_SECONDS,
  MAX_ASSERTION_CHARS,
  URL_LIFETIME_SECONDS,
  importChannelKey,
  signRequest,
  type SignerOp,
} from "@/shared/signerChannel.ts";

export interface SignerConfig {
  /** The signer's Function URL. */
  url: string;
  keyId: string;
  /** Base64url channel key (32 bytes). */
  key: string;
}

const CACHE_LIMIT = 256;
/** A cached URL is dropped this long before it expires, so it is never sent close to its expiry. */
const EXPIRY_MARGIN_MS = 30 * 1000;
const SIGNER_TIMEOUT_MS = 5000;

const cache = new Map<string, { url: string; dropAt: number }>();
let keyCache: { secret: string; key: CryptoKey } | null = null;

/** Clears cached URLs and the imported channel key; used by tests. */
export function resetSignerCache(): void {
  cache.clear();
  keyCache = null;
}

export type SignedUrlResult = { ok: true; url: string } | { ok: false };

async function channelKey(secret: string): Promise<CryptoKey | null> {
  if (keyCache?.secret === secret) return keyCache.key;
  const key = await importChannelKey(secret, "sign");
  if (key) keyCache = { secret, key };
  return key;
}

function cacheKey(config: SignerConfig, key: string, op: SignerOp): string {
  return JSON.stringify([config.url, config.keyId, config.key, op, key]);
}

/** The signer's error codes; anything else is logged as `unknown`, so no other answer text reaches the logs. */
const SIGNER_ERRORS = new Set([
  "channel",
  "unauthenticated",
  "forbidden",
  "unavailable",
  "method_not_allowed",
]);

/**
 * Latest acceptable expiry, measured on the Worker's clock. The channel accepts a request whose timestamp is
 * up to `MAX_AGE_SECONDS` behind the signer's clock, so the signer may run that far ahead and its URL can
 * appear to last up to the URL lifetime plus that much. (A signer up to `MAX_FUTURE_SECONDS` behind makes
 * URLs look shorter, which the minimum below covers.) One more second covers the channel comparing whole
 * seconds while both clocks keep their fractions.
 */
const MAX_LIFETIME_MS = (URL_LIFETIME_SECONDS + MAX_AGE_SECONDS + 1) * 1000;
/** A URL must stay valid at least this long after it is received to be worth sending to S3. */
const MIN_REMAINING_MS = 5 * 1000;

/** The signer's success answer, checked: an HTTPS URL and an expiry consistent with the URL lifetime. */
function parseSigned(data: unknown, now: number): { url: string; expiresAtMs: number } | null {
  if (typeof data !== "object" || data === null) return null;
  const { url, expiresAt } = data as Record<string, unknown>;
  if (typeof url !== "string" || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const expiresAtMs = expiresAt * 1000;
  if (expiresAtMs < now + MIN_REMAINING_MS || expiresAtMs > now + MAX_LIFETIME_MS) return null;
  return { url, expiresAtMs };
}

/** Drops a cached URL, so the next `signedUrl` asks the signer again (after S3 refused it). */
export function forgetSignedUrl(config: SignerConfig, key: string, op: SignerOp): void {
  cache.delete(cacheKey(config, key, op));
}

export async function signedUrl(
  config: SignerConfig,
  key: string,
  op: SignerOp,
  assertion: string,
): Promise<SignedUrlResult> {
  // An assertion the signer would refuse for its length never gets a URL, cached or new.
  if (assertion.length > MAX_ASSERTION_CHARS) {
    console.error("Signer: assertion too long");
    return { ok: false };
  }
  const id = cacheKey(config, key, op);
  const now = Date.now();
  const hit = cache.get(id);
  if (hit && hit.dropAt > now) return { ok: true, url: hit.url };
  cache.delete(id);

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
    const body = await signRequest(config.keyId, secret, op, key, assertion, now);
    response = await fetch(config.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(SIGNER_TIMEOUT_MS),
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
  let signed: { url: string; expiresAtMs: number } | null;
  try {
    // Checked against the time of receipt, after signing and the round trip.
    signed = parseSigned(await response.json<unknown>(), Date.now());
  } catch {
    signed = null;
  }
  if (!signed) {
    console.error("Signer: malformed answer");
    return { ok: false };
  }
  const dropAt = signed.expiresAtMs - EXPIRY_MARGIN_MS;
  if (dropAt > Date.now()) {
    if (cache.size >= CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(id, { url: signed.url, dropAt });
  }
  return { ok: true, url: signed.url };
}
