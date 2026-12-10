import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ContentError } from "@/src/lib/content.ts";
import { getSession, useRenewal } from "@/src/state/session.ts";

export type Resource<T> =
  | { status: "loading" }
  | { status: "ok"; value: T }
  | { status: "error"; error: ContentError; retry: () => void };

/**
 * Runs `load` whenever `key` changes and tracks its result. `key` names what is being loaded; a result
 * that arrives after the key has changed is ignored, so a slow earlier request can't replace a newer page.
 * A null key loads nothing and stays in the loading state.
 *
 * A load that failed because the sign-in session had expired is tied to the quiet renewal (session.ts):
 * - while a renewal runs, it still shows as loading;
 * - once a renewal succeeds, it is loaded again. That covers a renewal that succeeded while the load was still
 *   out, too (its request went with the old token).
 * Only the load for the current key is retried, so a page left meanwhile isn't loaded again.
 */
export function useResource<T>(key: string | null, load: () => Promise<T>): Resource<T> {
  const [state, setState] = useState<{ key: string | null; attempt: number; result: Resource<T> }>({
    key,
    attempt: 0,
    result: { status: "loading" },
  });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const { renewing } = useRenewal();

  // The latest `load` is kept in a ref so the effect below reruns only when `key` or the attempt changes.
  const loadRef = useRef(load);
  useLayoutEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    if (key === null) return;
    let live = true;
    const session = getSession();
    const renewalsBefore = session.renewalCount();
    loadRef.current().then(
      (value) => {
        if (live) setState({ key, attempt, result: { status: "ok", value } });
      },
      (error: unknown) => {
        if (!live) return;
        const contentError =
          error instanceof ContentError ? error : new ContentError("failed", String(error), { cause: error });
        // The session was renewed while this request was out with the expired one: ask again.
        if (contentError.kind === "session" && session.renewalCount() !== renewalsBefore) retry();
        else setState({ key, attempt, result: { status: "error", error: contentError, retry } });
      },
    );
    return () => {
      live = false;
    };
  }, [key, attempt, retry]);

  const current = state.key === key && state.attempt === attempt;
  const expired = current && state.result.status === "error" && state.result.error.kind === "session";

  // Read by the renewal handler below, which outlives renders.
  const expiredRef = useRef(expired);
  useLayoutEffect(() => {
    expiredRef.current = expired;
  });
  useEffect(
    () =>
      getSession().onRenewed(() => {
        if (expiredRef.current) retry();
      }),
    [retry],
  );

  // A result for another key or an earlier attempt is stale: show loading until the current one arrives.
  if (!current) return { status: "loading" };
  // An expired session that a renewal is working on isn't shown as an error until the renewal fails.
  if (expired && renewing) return { status: "loading" };
  return state.result;
}
