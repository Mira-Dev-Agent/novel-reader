/**
 * Classifying the server's refusals of API requests, shared by the pages and the service worker (no page or
 * React APIs here).
 */

/**
 * Message about the shared denial record (see src/state/denial.ts), sent by the service worker to pages and by
 * pages to each other on the `novel-reader-state` channel. With an `observation` id it reports an owner denial
 * as soon as it was classified; without one it says a write changed the record.
 */
export const DENIAL_MESSAGE = "denial-changed";

/** The parts of a `Response` the classification reads. */
export interface ResponseLike {
  type: string;
  status: number;
}

/**
 * Whether a response means the sign-in session has expired: a redirect (only the sign-in redirect happens on
 * API paths) or a 401 (a missing, forged or expired token).
 */
export function sessionExpired(response: ResponseLike): boolean {
  return (
    response.type === "opaqueredirect" ||
    response.status === 401 ||
    (response.status >= 300 && response.status < 400 && response.status !== 304)
  );
}

/**
 * How a response refused the request, if it did:
 * - `session`: the sign-in session has expired (`sessionExpired`);
 * - `denied`: the Worker's owner denial, a 403 whose body is `{ "error": "forbidden" }` (a valid sign-in for an
 *   account that isn't on the owner list);
 * - `refused`: any other 403, such as sync's `cross_origin` check, which says nothing about the account;
 * - null: the server answered the request itself.
 * Only a 403's body is read, from a clone, so the caller can still read the response.
 */
export async function refusalOf(response: Response): Promise<"session" | "denied" | "refused" | null> {
  if (sessionExpired(response)) return "session";
  if (response.status !== 403) return null;
  try {
    const body = (await response.clone().json()) as unknown;
    if (typeof body === "object" && body !== null && (body as { error?: unknown }).error === "forbidden")
      return "denied";
  } catch {
    // Not the Worker's JSON: not an owner denial.
  }
  return "refused";
}
