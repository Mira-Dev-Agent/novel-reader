/**
 * The authenticated channel between the Worker and the signer (a Lambda function that hands out short-lived,
 * read-only S3 credentials), shared by both sides so they build exactly the same bytes.
 *
 * The Worker sends a JSON credentials request carrying the owner's Cloudflare Access assertion, a timestamp
 * and a key ID, with an HMAC-SHA-256 over:
 *
 *   nr-sign-v2 \n <keyId> \n creds \n <unix seconds> \n <lowercase hex SHA-256 of the assertion>
 *
 * (UTF-8, fields joined by a single line feed, no trailing newline). The body is exactly
 * `{ v: 2, kind: "creds", keyId, ts, assertion, mac }`; any other field is refused, so a request can't carry
 * data the MAC doesn't cover. The version string is part of the MAC, so a MAC made for the earlier per-object
 * protocol (`nr-sign-v1`) never verifies here. Channel keys are exactly 32 random bytes, written as base64url;
 * the MAC is sent as base64url too. Verification uses `crypto.subtle.verify`, which compares in constant time.
 *
 * The channel proves the request came from the Worker. It isn't an AWS credential: the signer still checks
 * the assertion and the owner before it asks STS for anything. A captured request could be replayed inside the
 * timestamp window while its assertion is valid, and would get another session with the same read-only scope;
 * the window is kept short for that reason.
 *
 * Uses only Web Crypto, `TextEncoder` and `atob`/`btoa`, which both the Workers runtime and Node provide.
 */

export const CHANNEL_VERSION = "nr-sign-v2";
/** The only request kind: a set of read credentials. */
export const REQUEST_KIND = "creds";
/** Requests older than this many seconds are refused. */
export const MAX_AGE_SECONDS = 60;
/** Requests timestamped further than this in the future are refused (clock skew allowance). */
export const MAX_FUTURE_SECONDS = 5;
/** Largest request body the signer reads; an assertion is about 1–2 KiB. */
export const MAX_REQUEST_BYTES = 16 * 1024;
/** Key IDs are short labels such as `k2026a`; they select a channel key but carry no secret. */
export const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
/** Longest assertion the channel carries; Access assertions are about 1–2 KiB. */
export const MAX_ASSERTION_CHARS = 12 * 1024;
/** Lifetime of a credential set in seconds: the shortest session STS issues. */
export const CREDENTIAL_LIFETIME_SECONDS = 900;

/** The request body the Worker sends. */
export interface SignRequest {
  v: 2;
  kind: typeof REQUEST_KIND;
  keyId: string;
  ts: number;
  assertion: string;
  mac: string;
}

/** The signer's success answer: temporary credentials limited to reading the reader's objects. */
export interface CredentialsResponse {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** Unix seconds after which AWS refuses the credentials. */
  expiresAt: number;
  bucket: string;
  region: string;
}

/**
 * Error codes the signer answers with. `channel` covers every channel failure (bad MAC, unknown key ID,
 * stale, future or malformed timestamp, malformed request) without saying which, so a caller probing the
 * signer learns nothing about the keys.
 */
export type SignerError = "channel" | "unauthenticated" | "forbidden" | "unavailable";

const REQUEST_FIELDS = new Set(["v", "kind", "keyId", "ts", "assertion", "mac"]);

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes strict base64url (no padding, no other characters); null when the text isn't valid. */
export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const base64 = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The exact bytes the MAC covers. */
export async function channelMessage(
  keyId: string,
  ts: number,
  assertion: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const text = [CHANNEL_VERSION, keyId, REQUEST_KIND, String(ts), await sha256Hex(assertion)].join("\n");
  return new TextEncoder().encode(text);
}

/**
 * Imports a channel key for HMAC-SHA-256. Returns null unless the text is base64url for exactly 32 bytes,
 * so a truncated or mistyped secret fails as a configuration error instead of weakening the MAC.
 */
export async function importChannelKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey | null> {
  const raw = base64UrlDecode(secret);
  if (raw?.length !== 32) return null;
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** Builds a signed credentials request (Worker side). `now` is in milliseconds. */
export async function signRequest(
  keyId: string,
  channelKey: CryptoKey,
  assertion: string,
  now: number,
): Promise<SignRequest> {
  const ts = Math.floor(now / 1000);
  const message = await channelMessage(keyId, ts, assertion);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", channelKey, message));
  return { v: 2, kind: REQUEST_KIND, keyId, ts, assertion, mac: base64UrlEncode(mac) };
}

/**
 * Checks that `body` is exactly a credentials request and that its timestamp is inside the accepted window;
 * returns the typed request, or null. Runs before any key lookup, so stale or malformed requests cost nothing
 * more. `now` is in milliseconds.
 */
export function parseSignRequest(body: unknown, now: number): SignRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  // Every field must be one the MAC covers or the version marker; unknown fields, including the earlier
  // protocol's `op` and `key`, make the whole request malformed.
  if (Object.keys(body).some((field) => !REQUEST_FIELDS.has(field))) return null;
  const { v, kind, keyId, ts, assertion, mac } = body as Record<string, unknown>;
  if (v !== 2 || kind !== REQUEST_KIND) return null;
  if (typeof keyId !== "string" || !KEY_ID_PATTERN.test(keyId)) return null;
  if (typeof assertion !== "string" || assertion.length === 0 || assertion.length > MAX_ASSERTION_CHARS)
    return null;
  if (typeof mac !== "string" || mac.length > 64) return null;
  if (typeof ts !== "number" || !Number.isSafeInteger(ts)) return null;
  const nowSeconds = Math.floor(now / 1000);
  if (ts < nowSeconds - MAX_AGE_SECONDS || ts > nowSeconds + MAX_FUTURE_SECONDS) return null;
  return { v, kind, keyId, ts, assertion, mac };
}

/** Verifies a parsed request's MAC with the channel key its key ID names (signer side). */
export async function verifyRequestMac(request: SignRequest, channelKey: CryptoKey): Promise<boolean> {
  const mac = base64UrlDecode(request.mac);
  if (mac?.length !== 32) return false;
  const message = await channelMessage(request.keyId, request.ts, request.assertion);
  return crypto.subtle.verify("HMAC", channelKey, mac, message);
}
