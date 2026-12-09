import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ContentError } from "@/src/lib/content.ts";

export type Resource<T> =
  | { status: "loading" }
  | { status: "ok"; value: T }
  | { status: "error"; error: ContentError; retry: () => void };

/**
 * Runs `load` whenever `key` changes and tracks its result. `key` names what is being loaded; a result
 * that arrives after the key has changed is ignored, so a slow earlier request can't replace a newer page.
 * A null key loads nothing and stays in the loading state.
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

  // The latest `load` is kept in a ref so the effect below reruns only when `key` or the attempt changes.
  const loadRef = useRef(load);
  useLayoutEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    if (key === null) return;
    let live = true;
    loadRef.current().then(
      (value) => {
        if (live) setState({ key, attempt, result: { status: "ok", value } });
      },
      (error: unknown) => {
        const contentError =
          error instanceof ContentError ? error : new ContentError("failed", String(error), { cause: error });
        if (live) setState({ key, attempt, result: { status: "error", error: contentError, retry } });
      },
    );
    return () => {
      live = false;
    };
  }, [key, attempt, retry]);

  // A result for another key or an earlier attempt is stale: show loading until the current one arrives.
  if (state.key !== key || state.attempt !== attempt) return { status: "loading" };
  return state.result;
}
