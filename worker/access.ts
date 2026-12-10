/**
 * Cloudflare Access check for API requests.
 *
 * Access sits in front of the whole hostname, so a request only reaches the Worker after sign-in. The Worker
 * still verifies the signed token Access adds (`Cf-Access-Jwt-Assertion`) on every API request, so the API
 * stays closed if the Access application is ever misconfigured or the Worker is reached another way:
 * - RS256 signature against the team's published keys (cached in memory, refetched for an unknown key id);
 * - issuer is the team domain and the audience includes the application's AUD tag;
 * - not expired and not used before its start time (60 s clock leeway);
 * - the email belongs to the owner list.
 *
 * The outcome tells three failures apart, so the app can react to each: no valid token (sign in again), a
 * valid token for an account that isn't an owner (no access), and signing keys that couldn't be fetched (a
 * temporary server problem, worth retrying).
 */

export interface AccessConfig {
  /** Team domain with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's audience (AUD) tag. */
  audience: string;
  /** Comma-separated owner email addresses. */
  ownerEmails: string;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

const LEEWAY_SECONDS = 60;
const KEY_TTL_MS = 60 * 60 * 1000;

let keyCache: { team: string; fetchedAt: number; keys: Map<string, CryptoKey> } | null = null;

/** Clears cached signing keys; used by tests. */
export function resetAccessKeys(): void {
  keyCache = null;
}

function base64UrlDecode(part: string): Uint8Array {
  const base64 = part
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(part.length / 4) * 4, "=");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(part: string): unknown {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(part)));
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
 * `unauthenticated`: no token, or one that is malformed, forged, expired or for another application;
 * `not_owner`: a valid token whose email isn't on the owner list; `unavailable`: the signing keys couldn't be
 * fetched, so the token couldn't be checked.
 */
export type AccessResult =
  { ok: true; email: string } | { ok: false; reason: "unauthenticated" | "not_owner" | "unavailable" };

const UNAUTHENTICATED: AccessResult = { ok: false, reason: "unauthenticated" };

/** Checks the request's Access token; succeeds with the signed-in owner's email. */
export async function verifyAccess(request: Request, config: AccessConfig): Promise<AccessResult> {
  const token = request.headers.get("cf-access-jwt-assertion");
  const team = config.teamDomain.replace(/\/+$/, "");
  if (!token || !team.startsWith("https://") || !config.audience) return UNAUTHENTICATED;
  const parts = token.split(".");
  if (parts.length !== 3) return UNAUTHENTICATED;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: { alg?: unknown; kid?: unknown };
  try {
    header = decodeJson(headerPart) as { alg?: unknown; kid?: unknown };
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
  try {
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64UrlDecode(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
    if (!valid) return UNAUTHENTICATED;
    const claims = decodeJson(payloadPart) as {
      iss?: unknown;
      aud?: unknown;
      exp?: unknown;
      nbf?: unknown;
      email?: unknown;
    };
    const now = Date.now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== team || !audiences.includes(config.audience)) return UNAUTHENTICATED;
    if (typeof claims.exp !== "number" || claims.exp + LEEWAY_SECONDS < now) return UNAUTHENTICATED;
    if (typeof claims.nbf === "number" && claims.nbf - LEEWAY_SECONDS > now) return UNAUTHENTICATED;
    if (typeof claims.email !== "string") return UNAUTHENTICATED;
    const email = claims.email.toLowerCase();
    const owners = config.ownerEmails
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    return owners.includes(email) ? { ok: true, email } : { ok: false, reason: "not_owner" };
  } catch {
    return UNAUTHENTICATED;
  }
}
