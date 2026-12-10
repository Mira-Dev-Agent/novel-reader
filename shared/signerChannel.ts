/**
 * The authenticated channel between the Worker and the signer (a Lambda function that returns presigned S3
 * URLs), shared by both sides so they build exactly the same bytes.
 *
 * The Worker sends a JSON request naming the object key, the S3 operation it will perform, the owner's
 * Cloudflare Access assertion, a timestamp and a key ID, with an HMAC-SHA-256 over:
 *
 *   nr-sign-v1 \n <keyId> \n <op> \n <key> \n <unix seconds> \n <lowercase hex SHA-256 of the assertion>
 *
 * (UTF-8, fields joined by a single line feed, no trailing newline). Nothing else in the request affects the
 * MAC. Channel keys are exactly 32 random bytes, written as base64url; the MAC is sent as base64url too.
 * Verification uses `crypto.subtle.verify`, which compares in constant time.
 *
 * The channel proves the request came from the Worker. It isn't an AWS credential: the signer still checks
 * the assertion, the owner and the key/operation rules below before it signs anything.
 *
 * Uses only Web Crypto, `TextEncoder` and `atob`/`btoa`, which both the Workers runtime and Node provide.
 */
import { APP_APK_KEY, APP_LATEST_KEY } from "@/shared/appUpdate.ts";
import { isContentKey } from "@/shared/content.ts";

export const CHANNEL_VERSION = "nr-sign-v1";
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
/** Lifetime of a presigned URL, in seconds. */
export const URL_LIFETIME_SECONDS = 60;

/** The S3 operation the Worker will perform with the URL. */
export type SignerOp = "GET" | "HEAD";

/** The request body the Worker sends. */
export interface SignRequest {
  keyId: string;
  op: SignerOp;
  key: string;
  ts: number;
  assertion: string;
  mac: string;
}

/** The signer's success answer. */
export interface SignResponse {
  url: string;
  /** Unix seconds after which S3 refuses the URL. */
  expiresAt: number;
}

/**
 * Error codes the signer answers with. `channel` covers every channel failure (bad MAC, unknown key ID,
 * stale, future or malformed timestamp, malformed request) without saying which, so a caller probing the
 * signer learns nothing about the keys.
 */
export type SignerError = "channel" | "unauthenticated" | "forbidden" | "unavailable";

/**
 * Whether the signer may sign `op` on `key`. The upstream operation is the one the Worker actually performs,
 * not the client's method:
 * - content keys (the four shapes `isContentKey` accepts): GET, and HEAD for metadata checks;
 * - the Android manifest: GET only, because the Worker reads and checks it even for a client HEAD;
 * - the Android APK: GET, and HEAD for its size.
 * No other key in the bucket can be signed.
 */
export function isSignable(key: string, op: string): op is SignerOp {
  if (op !== "GET" && op !== "HEAD") return false;
  if (key === APP_LATEST_KEY) return op === "GET";
  if (key === APP_APK_KEY) return true;
  return isContentKey(key);
}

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
  op: SignerOp,
  key: string,
  ts: number,
  assertion: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const text = [CHANNEL_VERSION, keyId, op, key, String(ts), await sha256Hex(assertion)].join("\n");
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

/** Builds a signed request body (Worker side). `now` is in milliseconds. */
export async function signRequest(
  keyId: string,
  channelKey: CryptoKey,
  op: SignerOp,
  key: string,
  assertion: string,
  now: number,
): Promise<SignRequest> {
  const ts = Math.floor(now / 1000);
  const message = await channelMessage(keyId, op, key, ts, assertion);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", channelKey, message));
  return { keyId, op, key, ts, assertion, mac: base64UrlEncode(mac) };
}

/**
 * Checks that `body` has the request's shape and that its timestamp is inside the accepted window; returns
 * the typed request, or null. Runs before any key lookup, so stale or malformed requests cost nothing more.
 * `now` is in milliseconds.
 */
export function parseSignRequest(body: unknown, now: number): SignRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { keyId, op, key, ts, assertion, mac } = body as Record<string, unknown>;
  if (typeof keyId !== "string" || !KEY_ID_PATTERN.test(keyId)) return null;
  if (op !== "GET" && op !== "HEAD") return null;
  if (typeof key !== "string" || key.length === 0 || key.length > 512) return null;
  if (typeof assertion !== "string" || assertion.length === 0 || assertion.length > MAX_ASSERTION_CHARS)
    return null;
  if (typeof mac !== "string" || mac.length > 64) return null;
  if (typeof ts !== "number" || !Number.isSafeInteger(ts)) return null;
  const nowSeconds = Math.floor(now / 1000);
  if (ts < nowSeconds - MAX_AGE_SECONDS || ts > nowSeconds + MAX_FUTURE_SECONDS) return null;
  return { keyId, op, key, ts, assertion, mac };
}

/** Verifies a parsed request's MAC with the channel key its key ID names (signer side). */
export async function verifyRequestMac(request: SignRequest, channelKey: CryptoKey): Promise<boolean> {
  const mac = base64UrlDecode(request.mac);
  if (mac?.length !== 32) return false;
  const message = await channelMessage(request.keyId, request.op, request.key, request.ts, request.assertion);
  return crypto.subtle.verify("HMAC", channelKey, mac, message);
}
