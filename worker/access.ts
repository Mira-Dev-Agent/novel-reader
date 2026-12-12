/**
 * Cloudflare Access check for API requests.
 *
 * Access sits in front of the whole hostname, so a request only reaches the Worker after sign-in. The Worker
 * still verifies the signed token Access adds (`Cf-Access-Jwt-Assertion`) on every API request, so the API
 * stays closed if the Access application is ever misconfigured or the Worker is reached another way:
 * - RS256 signature against the team's published keys (cached in memory, refetched for an unknown key id);
 * - the claim rules in shared/accessJwt.ts `checkClaims`: issuer is the team domain, the audience (a string or
 *   an array of strings) includes the application's AUD tag, `exp` is required and `nbf` honoured with 60 s
 *   of leeway, malformed values fail, `type` is `app`, and the token names one subject: a person's email or
 *   a configured service token's client ID.
 * Who may sign in at all is the Access policy's decision (one group for every Arcanum site); the Worker
 * doesn't keep its own list of people.
 *
 * The outcome tells two failures apart, so the app can react to each: no valid token (sign in again), and
 * signing keys that couldn't be fetched (a temporary server problem, worth retrying).
 */
// The decoders and claim rules are the signer's (strict base64url and UTF-8), so the Worker and the signer
// accept exactly the same assertions and a cached signer URL never outlives that agreement.
import { checkClaims, decodeJwtJson, listSetting, type AccessJwtResult } from "@/shared/accessJwt.ts";
import { base64UrlDecode } from "@/shared/signerChannel.ts";

export interface AccessConfig {
  /** Team domain with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's audience (AUD) tag. */
  audience: string;
  /** Comma-separated client IDs of the service tokens accepted (agent tests); empty accepts none. */
  serviceClientIds?: string | undefined;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

const KEY_TTL_MS = 60 * 60 * 1000;

let keyCache: { team: string; fetchedAt: number; keys: Map<string, CryptoKey> } | null = null;

/** Clears cached signing keys; used by tests. */
export function resetAccessKeys(): void {
  keyCache = null;
}

async function fetchKeys(team: string): Promise<Map<string, CryptoKey>> {
  const response = await fetch(`${team}/cdn-cgi/access/certs`);
  if (!response.ok) throw new Error(`Access certs: HTTP ${String(response.status)}`);
  const body = await response.json<{ keys?: Jwk[] }>();
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (!jwk.kid || jwk.kty !== "RSA") continue;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    keys.set(jwk.kid, key);
  }
  return keys;
}

async function signingKey(team: string, kid: string): Promise<CryptoKey | null> {
  const fresh = keyCache && keyCache.team === team && Date.now() - keyCache.fetchedAt < KEY_TTL_MS;
  if (fresh && keyCache?.keys.has(kid)) return keyCache.keys.get(kid) ?? null;
  // Unknown key id or stale cache: Access may have rotated its keys.
  keyCache = { team, fetchedAt: Date.now(), keys: await fetchKeys(team) };
  return keyCache.keys.get(kid) ?? null;
}

/**
 * `unauthenticated`: no token, or one that is malformed, forged, expired, for another application, or with no
 * accepted subject; `unavailable`: the signing keys couldn't be fetched, so the token couldn't be checked.
 */
export type AccessResult = AccessJwtResult;

const UNAUTHENTICATED: AccessResult = { ok: false, reason: "unauthenticated" };

/** Checks the request's Access token; succeeds with the token's identity. */
export async function verifyAccess(request: Request, config: AccessConfig): Promise<AccessResult> {
  const token = request.headers.get("cf-access-jwt-assertion");
  const team = config.teamDomain.replace(/\/+$/, "");
  if (!token || !team.startsWith("https://") || !config.audience) return UNAUTHENTICATED;
  const parts = token.split(".");
  if (parts.length !== 3) return UNAUTHENTICATED;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: { alg?: unknown; kid?: unknown };
  try {
    const decoded = decodeJwtJson(headerPart);
    // A header that is valid JSON but not an object (e.g. `null`) is as malformed as one that isn't JSON.
    if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return UNAUTHENTICATED;
    header = decoded;
  } catch {
    return UNAUTHENTICATED;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return UNAUTHENTICATED;
  let key: CryptoKey | null;
  try {
    key = await signingKey(team, header.kid);
  } catch (error) {
    console.warn("Couldn't fetch the Access signing keys", error);
    return { ok: false, reason: "unavailable" };
  }
  if (!key) return UNAUTHENTICATED;
  const signature = base64UrlDecode(signaturePart);
  if (!signature) return UNAUTHENTICATED;
  try {
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature,
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
    if (!valid) return UNAUTHENTICATED;
    // The same claim rules as the signer (shared/accessJwt.ts), so a URL the Worker caches for one request is
    // never served to an assertion the signer would refuse.
    return checkClaims(
      decodeJwtJson(payloadPart),
      team,
      { audience: config.audience, serviceClientIds: listSetting(config.serviceClientIds) },
      Date.now() / 1000,
    );
  } catch {
    return UNAUTHENTICATED;
  }
}
