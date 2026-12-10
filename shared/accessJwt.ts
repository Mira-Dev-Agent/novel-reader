/**
 * Validation of Cloudflare Access assertions (`Cf-Access-Jwt-Assertion`) for code outside the Worker, used by
 * the signer. It applies the same rules as worker/access.ts:
 * - RS256 only, signed by a key from the team's `/cdn-cgi/access/certs`;
 * - the issuer equals the team origin (trailing slashes ignored on both sides);
 * - `aud` is a string or an array of strings and includes the application's audience tag;
 * - `exp` is required, `nbf` is honoured when present, both with 60 seconds of leeway;
 * - `email` is a string, compared lower-cased and trimmed against the owner list.
 * Any malformed value, including `null` where a number or string belongs, fails validation.
 *
 * Signing keys are cached per verifier for an hour. Refreshes are coalesced (concurrent callers share one
 * fetch), time-bounded, and rate-limited: an unknown key ID triggers at most one refresh a minute, and after
 * a failed fetch no new fetch starts for 10 seconds. A token whose key can't be found after that is simply
 * invalid; only a failed fetch with no usable keys reports `unavailable`.
 *
 * Uses only `fetch`, Web Crypto, `TextDecoder` and `atob`, so it runs in Node and in workers alike.
 */
import { base64UrlDecode } from "@/shared/signerChannel.ts";

const LEEWAY_SECONDS = 60;
const KEY_TTL_MS = 60 * 60 * 1000;
const UNKNOWN_KID_REFRESH_MS = 60 * 1000;
const FAILURE_BACKOFF_MS = 10 * 1000;
const FETCH_TIMEOUT_MS = 2000;

export interface AccessJwtConfig {
  /** Team origin with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
  teamOrigin: string;
  /** The Access application's audience (AUD) tag. */
  audience: string;
  /** Owner emails; compared lower-cased and trimmed. */
  ownerEmails: readonly string[];
}

export type AccessJwtResult =
  { ok: true; email: string } | { ok: false; reason: "unauthenticated" | "not_owner" | "unavailable" };

interface KeySet {
  team: string;
  fetchedAt: number;
  keys: Map<string, CryptoKey>;
}

const UNAUTHENTICATED: AccessJwtResult = { ok: false, reason: "unauthenticated" };

function decodeJson(part: string): unknown {
  const bytes = base64UrlDecode(part);
  if (!bytes) throw new Error("bad base64url");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const normalizeOrigin = (origin: string): string => origin.trim().replace(/\/+$/, "");

export class AccessJwtVerifier {
  private keySet: KeySet | null = null;
  private inFlight: Promise<KeySet> | null = null;
  private lastAttempt = 0;
  private lastFailure = 0;

  constructor(
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => number = Date.now,
  ) {}

  private async fetchKeys(team: string): Promise<KeySet> {
    const response = await this.fetchImpl(`${team}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Access certs: HTTP ${String(response.status)}`);
    const body = (await response.json()) as unknown;
    const keys = new Map<string, CryptoKey>();
    const list = isRecord(body) && Array.isArray(body.keys) ? (body.keys as unknown[]) : [];
    for (const jwk of list) {
      if (!isRecord(jwk) || typeof jwk.kid !== "string" || jwk.kty !== "RSA") continue;
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          jwk as unknown as JsonWebKey,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        keys.set(jwk.kid, key);
      } catch {
        // A key Web Crypto can't import is skipped; tokens signed with it fail as unknown keys.
      }
    }
    return { team, fetchedAt: this.now(), keys };
  }

  /** Starts a refresh, or joins the one already running. */
  private refresh(team: string): Promise<KeySet> {
    if (this.inFlight) return this.inFlight;
    this.lastAttempt = this.now();
    this.inFlight = this.fetchKeys(team)
      .then((set) => {
        this.keySet = set;
        return set;
      })
      .catch((error: unknown) => {
        this.lastFailure = this.now();
        throw error;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /**
   * The key for `kid`: from the cache when it is fresh and holds the key, otherwise after a refresh the rate
   * limits allow. Throws only when a refresh was needed, failed, and no cached keys for the team remain usable.
   */
  private async signingKey(team: string, kid: string): Promise<CryptoKey | null> {
    const now = this.now();
    const cached = this.keySet?.team === team ? this.keySet : null;
    const fresh = cached !== null && now - cached.fetchedAt < KEY_TTL_MS;
    if (fresh && cached.keys.has(kid)) return cached.keys.get(kid) ?? null;
    // A fresh set without this key: Access may have rotated, but an unknown key ID refreshes at most once a minute.
    if (fresh && now - this.lastAttempt < UNKNOWN_KID_REFRESH_MS) return null;
    if (now - this.lastFailure < FAILURE_BACKOFF_MS) {
      if (fresh) return null;
      throw new Error("Access certs: backing off after a failed fetch");
    }
    try {
      return (await this.refresh(team)).keys.get(kid) ?? null;
    } catch (error) {
      // A stale set is still better than none for keys it already holds.
      if (fresh) return null;
      throw error;
    }
  }

  /** Validates an assertion; succeeds with the owner's normalized email. */
  async verify(token: string, config: AccessJwtConfig): Promise<AccessJwtResult> {
    const team = normalizeOrigin(config.teamOrigin);
    if (!team.startsWith("https://") || !config.audience) return UNAUTHENTICATED;
    const parts = token.split(".");
    if (parts.length !== 3) return UNAUTHENTICATED;
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    let header: unknown;
    try {
      header = decodeJson(headerPart);
    } catch {
      return UNAUTHENTICATED;
    }
    if (!isRecord(header) || header.alg !== "RS256" || typeof header.kid !== "string") return UNAUTHENTICATED;
    let key: CryptoKey | null;
    try {
      key = await this.signingKey(team, header.kid);
    } catch {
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
      const claims = decodeJson(payloadPart);
      if (!isRecord(claims)) return UNAUTHENTICATED;
      const now = this.now() / 1000;
      if (typeof claims.iss !== "string" || normalizeOrigin(claims.iss) !== team) return UNAUTHENTICATED;
      const audiences: unknown[] = Array.isArray(claims.aud) ? (claims.aud as unknown[]) : [claims.aud];
      if (!audiences.every((a) => typeof a === "string") || !audiences.includes(config.audience))
        return UNAUTHENTICATED;
      if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return UNAUTHENTICATED;
      if (claims.exp + LEEWAY_SECONDS < now) return UNAUTHENTICATED;
      if ("nbf" in claims) {
        if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) return UNAUTHENTICATED;
        if (claims.nbf - LEEWAY_SECONDS > now) return UNAUTHENTICATED;
      }
      if (typeof claims.email !== "string") return UNAUTHENTICATED;
      const email = claims.email.trim().toLowerCase();
      const owners = config.ownerEmails.map((e) => e.trim().toLowerCase()).filter(Boolean);
      return email && owners.includes(email) ? { ok: true, email } : { ok: false, reason: "not_owner" };
    } catch {
      return UNAUTHENTICATED;
    }
  }
}
