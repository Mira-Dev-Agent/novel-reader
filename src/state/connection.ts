/**
 * How the app's last requests to the server went, for the notices under the top bar:
 * - `online`: the last request reached the server (or nothing has failed yet);
 * - `offline`: a request failed at the network level (no connection, DNS, timeout);
 * - `session`: the sign-in session has expired. Cloudflare Access then answers API requests that carry
 *   `X-Requested-With` with a 401, and redirects others to its sign-in page, which `fetch` with
 *   `redirect: "manual"` reports as an `opaqueredirect`. The app first tries to renew the session quietly
 *   (session.ts); if that fails, only a full page load can sign in again.
 *
 * Content loads and sync report here; downloaded content keeps working in each of these states. A refusal of
 * the signed-in account itself (the Worker's owner denial) is not a connection state: it is kept as its own
 * sticky flag in denial.ts, and blocks downloaded content too.
 *
 * Every report also reaches the observers registered with `observeReports`, even when the state doesn't
 * change, because each report is a fresh answer from the server: session.ts starts a renewal on `session` and
 * ends a failed renewal's cooldown on `online`. Changes the app makes without a server answer (the browser's
 * online and offline events, the outcome of a renewal) go through `showConnection`, which observers don't see.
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
const observers = new Set<(reported: Connection) => void>();

/** Sets the state without telling the report observers; re-renders if it changed. */
export function showConnection(next: Connection): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

/**
 * How a request to the server just went. The state is set first, so an observer that reacts to a report
 * (a renewal starting on `session`) already sees it.
 */
export function reportConnection(next: Connection): void {
  showConnection(next);
  for (const observer of observers) observer(next);
}

/** Calls `observer` with every report made through `reportConnection`; returns the unsubscribe. */
export function observeReports(observer: (reported: Connection) => void): () => void {
  observers.add(observer);
  return () => observers.delete(observer);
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
  // offline state; an expired session stays until a request succeeds or a renewal does.
  addEventListener("offline", () => {
    if (state === "online") showConnection("offline");
  });
  addEventListener("online", () => {
    if (state === "offline") showConnection("online");
  });
}
