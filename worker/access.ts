/**
 * Cloudflare Access check for API requests.
 *
 * Access sits in front of the whole hostname, so a request only reaches the Worker after sign-in. The Worker
 * still verifies the signed token Access adds (`Cf-Access-Jwt-Assertion`) on every API request, so the API
 * stays closed if the Access application is ever misconfigured or the Worker is reached another way. The rules
 * are `arcanum-accounts/access`, the same ones the signer applies: RS256 against the team's published keys,
 * issuer, audience, expiry, `type: "app"`, and one subject, a person's email or a configured service token's
 * client ID. Who may sign in at all is the Access policy's decision (one group for every Arcanum site); the
 * Worker doesn't keep its own list of people.
 *
 * The outcome tells two failures apart, so the app can react to each: no valid token (sign in again), and
 * signing keys that couldn't be fetched (a temporary server problem, worth retrying).
 */
import { AccessJwtVerifier, listSetting, verifyRequest, type AccessJwtResult } from "arcanum-accounts/access";

export interface AccessConfig {
  /** Team domain with scheme, e.g. `https://<team>.cloudflareaccess.com`. */
  teamDomain: string;
  /** The Access application's audience (AUD) tag. */
  audience: string;
  /** Comma-separated client IDs of the service tokens accepted (agent tests); empty accepts none. */
  serviceClientIds?: string | undefined;
}

/**
 * `unauthenticated`: no token, or one that is malformed, forged, expired, for another application, or with no
 * accepted subject; `unavailable`: the signing keys couldn't be fetched, so the token couldn't be checked.
 */
export type AccessResult = AccessJwtResult;

// One verifier per isolate, so its signing-key cache is shared by every request the isolate serves.
let verifier = new AccessJwtVerifier();

/** Clears cached signing keys; used by tests. */
export function resetAccessKeys(): void {
  verifier = new AccessJwtVerifier();
}

/** Checks the request's Access token; succeeds with the token's identity. */
export function verifyAccess(request: Request, config: AccessConfig): Promise<AccessResult> {
  return verifyRequest(verifier, request, {
    teamOrigin: config.teamDomain,
    audience: config.audience,
    serviceClientIds: listSetting(config.serviceClientIds),
  });
}
