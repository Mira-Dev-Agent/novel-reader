/**
 * How the app's last requests to the server went, for the notices under the top bar:
 * - `online`: the last request reached the server (or nothing has failed yet);
 * - `offline`: a request failed at the network level (no connection, DNS, timeout);
 * - `session`: the sign-in session has expired. Cloudflare Access then redirects API requests to its sign-in
 *   page, which `fetch` with `redirect: "manual"` reports as an `opaqueredirect` (or answers 401). Only a full
 *   page load can sign in again.
 *
 * Content loads and sync report here; downloaded content keeps working in each of these states. A refusal of
 * the signed-in account itself (the Worker's owner denial) is not a connection state: it is kept as its own
 * sticky flag in denial.ts, and blocks downloaded content too.
 */
import { useSyncExternalStore } from "react";

export type Connection = "online" | "offline" | "session";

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
