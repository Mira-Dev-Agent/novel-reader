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

/** The BroadcastChannel pages post DENIAL_MESSAGE on; the service worker listens to it too. */
export const DENIAL_CHANNEL = "novel-reader-state";

/** A DENIAL_MESSAGE's observation id; undefined for "changed"; null for any other message. */
export function denialMessageOf(data: unknown): string | undefined | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as { type?: unknown; observation?: unknown };
  if (message.type !== DENIAL_MESSAGE) return null;
  return typeof message.observation === "string" ? message.observation : undefined;
}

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
 * - `denied`: the Worker's denial, a 403 whose body is `{ "error": "forbidden" }`. The Worker keeps no list of
 *   people (the Access policy decides who signs in), so it now sends this only on the legacy unscoped state
 *   API to an account other than the owner; an account the Access policy refuses is sent to Access's own
 *   denial page instead, which reaches the app as a redirect (`session`);
 * - `refused`: any other 403 whose body was read, such as sync's `cross_origin` check, which says nothing
 *   about the account;
 * - `unreadable`: a 403 whose body couldn't be read (the connection dropped, or the read was aborted), so
 *   it may have been the owner denial; callers treat it as unresolved, never as either answer;
 * - null: the server answered the request itself.
 * Only a 403's body is read, from a clone, so the caller can still read the response.
 */
export async function refusalOf(
  response: Response,
): Promise<"session" | "denied" | "refused" | "unreadable" | null> {
  if (sessionExpired(response)) return "session";
  if (response.status !== 403) return null;
  let text: string;
  try {
    text = await response.clone().text();
  } catch {
    return "unreadable";
  }
  try {
    const body = JSON.parse(text) as unknown;
    if (typeof body === "object" && body !== null && (body as { error?: unknown }).error === "forbidden")
      return "denied";
  } catch {
    // Read in full, but not the Worker's JSON: not an owner denial.
  }
  return "refused";
}

/**
 * Sent with every same-origin API request the app makes with `fetch`. Cloudflare Access treats such a request
 * as an AJAX call and answers an expired session with a 401 instead of a redirect to its sign-in page, so the
 * expiry is recognised from a plain status (`sessionExpired` accepts the redirect form too).
 */
export const API_HEADERS: Readonly<Record<string, string>> = { "x-requested-with": "XMLHttpRequest" };
