/**
 * The Worker's client for the signer Lambda (signer/), used when `CONTENT_SOURCE` is `signer`.
 *
 * `signedUrl` asks the signer for a presigned URL for one key and upstream S3 operation, authenticating the
 * request with the channel MAC (shared/signerChannel.ts) and passing on the owner's Access assertion. URLs are
 * cached in memory per isolate, keyed by the signer configuration, key and operation (no headers are signed,
 * so none take part), and dropped 30 seconds before they expire. The cache holds at most `CACHE_LIMIT`
 * entries; the oldest is evicted first. Callers run the Access and owner checks before asking, so a cached URL
 * is only ever used for a request that passed them.
 *
 * Any signer failure (unreachable, timeout, throttled, a channel or configuration error, or an unexpected
 * answer) is reported as `unavailable`: the user gets a temporary error, never "not found" or "no access",
 * and the signer's own code is logged here instead of being passed on.
 */
import { importChannelKey, signRequest, type SignResponse, type SignerOp } from "@/shared/signerChannel.ts";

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
  return JSON.stringify([config.url, config.keyId, op, key]);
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
      const data = await response.json<{ error?: unknown }>();
      if (typeof data.error === "string") code = data.error.slice(0, 32);
    } catch {
      // Body wasn't JSON; the status is enough.
    }
    console.error(`Signer: HTTP ${String(response.status)} ${code}`);
    return { ok: false };
  }
  let signed: Partial<SignResponse>;
  try {
    signed = await response.json<Partial<SignResponse>>();
  } catch {
    console.error("Signer: unreadable answer");
    return { ok: false };
  }
  if (
    typeof signed.url !== "string" ||
    !signed.url.startsWith("https://") ||
    typeof signed.expiresAt !== "number"
  ) {
    console.error("Signer: malformed answer");
    return { ok: false };
  }
  const dropAt = signed.expiresAt * 1000 - EXPIRY_MARGIN_MS;
  if (dropAt > now) {
    if (cache.size >= CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(id, { url: signed.url, dropAt });
  }
  return { ok: true, url: signed.url };
}
