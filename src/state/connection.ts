/**
 * How the app's last requests to the server went, for the notices under the top bar:
 * - `online`: the last request reached the server (or nothing has failed yet);
 * - `offline`: a request failed at the network level (no connection, DNS, timeout);
 * - `session`: the sign-in session has expired. Cloudflare Access then redirects API requests to its sign-in
 *   page, which `fetch` with `redirect: "manual"` reports as an `opaqueredirect` (or answers 401). Only a full
 *   page load can sign in again.
 * - `denied`: the server refused the signed-in account (the Worker's 403: a valid sign-in that isn't on the
 *   owner list; a missing, forged or expired token gets 401 and counts as `session`). Signing in again through
 *   the same account wouldn't help, so the app says so instead of offering a reload, which would only loop.
 *
 * Content loads and sync report here; downloaded content keeps working in every failure state.
 */
import { useSyncExternalStore } from "react";

export type Connection = "online" | "offline" | "session" | "denied";

/** The parts of a `Response` the classification reads. */
export interface ResponseLike {
  type: string;
  status: number;
}

/**
 * Whether a response means the request never got past sign-in:
 * - `session`: a redirect (only the sign-in redirect happens on API paths) or a 401;
 * - `denied`: the Worker's 403;
 * - null: the server answered the request itself.
 */
export function signInFailure(response: ResponseLike): "session" | "denied" | null {
  if (response.status === 403) return "denied";
  if (
    response.type === "opaqueredirect" ||
    response.status === 401 ||
    (response.status >= 300 && response.status < 400 && response.status !== 304)
  )
    return "session";
  return null;
}

/**
 * True for a network-level failure: `fetch` rejects with a TypeError when offline, and a `Response.error()`
 * (type "error") stands for the same thing. Aborts and other errors are not network failures.
 */
export function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError;
}

let state: Connection = "online";
const listeners = new Set<() => void>();

export function reportConnection(next: Connection): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

export const getConnection = (): Connection => state;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The connection state, re-rendering when it changes. */
export function useConnection(): Connection {
  return useSyncExternalStore(subscribe, getConnection);
}

if (typeof addEventListener === "function") {
  // The browser's own signal: going offline shows the notice at once. Coming back online clears only the
  // offline state; an expired session stays until a request succeeds.
  addEventListener("offline", () => {
    if (state === "online") reportConnection("offline");
  });
  addEventListener("online", () => {
    if (state === "offline") reportConnection("online");
  });
}
