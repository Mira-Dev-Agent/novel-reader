// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RENEWED_MESSAGE } from "@/shared/renew.ts";
import { useResource } from "@/src/hooks/useResource.ts";
import { ContentError } from "@/src/lib/content.ts";
import { showConnection } from "@/src/state/connection.ts";
import { Denial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { SessionRenewal, openHiddenFrame, setSession, type SessionEnv } from "@/src/state/session.ts";

const ORIGIN = "https://reader.example.test";

/**
 * A renewal whose frame is answered when the test calls `answer`, and whose `/api/me` check says ok. `answer`
 * resolves once the attempt has settled.
 */
function renewal() {
  let handler: ((event: MessageEvent) => void) | null = null;
  let pending: { source: MessageEventSource; attempt: string } | null = null;
  const env: SessionEnv = {
    fetch: () => Promise.resolve(Response.json({ ok: true })),
    locks: null,
    storage: null,
    origin: ORIGIN,
    online: () => true,
    now: () => Date.now(),
    newAttempt: () => "attempt-0001",
    openFrame: (src) => {
      const source = {} as MessageEventSource;
      pending = { source, attempt: new URL(src, ORIGIN).searchParams.get("attempt") ?? "" };
      return { source, remove: () => undefined };
    },
    listenMessages: (h) => {
      handler = h;
      return () => {
        handler = null;
      };
    },
  };
  const session = new SessionRenewal(env);
  setSession(session);
  return {
    session,
    start: () => session.renew(),
    /** Resolves once the attempt's frame is open. */
    frameOpen: () =>
      waitFor(() => {
        expect(pending).not.toBeNull();
      }),
    /** Posts the frame's message at once, without waiting for anything. */
    post: () => {
      const frame = pending as unknown as { source: MessageEventSource; attempt: string };
      handler?.({
        data: { type: RENEWED_MESSAGE, attempt: frame.attempt },
        origin: ORIGIN,
        source: frame.source,
      } as unknown as MessageEvent);
    },
    answer: async (running: Promise<unknown>) => {
      await waitFor(() => {
        expect(pending).not.toBeNull();
      });
      const frame = pending as unknown as { source: MessageEventSource; attempt: string };
      handler?.({
        data: { type: RENEWED_MESSAGE, attempt: frame.attempt },
        origin: ORIGIN,
        source: frame.source,
      } as unknown as MessageEvent);
      await act(async () => {
        await running;
      });
    },
  };
}

const expired = (key: string) => new ContentError("session", `${key}: sign-in expired`);

beforeEach(async () => {
  const denial = new Denial(memoryDenialBackend(), null, () => true);
  setDenial(denial);
  await denial.ready();
  showConnection("session");
});
afterEach(() => {
  cleanup();
  setSession(null);
  showConnection("online");
});

describe("useResource and sign-in renewal", () => {
  it("shows loading while a renewal runs, then loads the page on screen again once it succeeds", async () => {
    const r = renewal();
    const running = r.start();
    let calls = 0;
    const load = vi.fn(() => (++calls === 1 ? Promise.reject(expired("chapter")) : Promise.resolve("text")));
    const { result } = renderHook(() => useResource("chapter", load));
    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status).toBe("loading");
    await r.answer(running);
    await waitFor(() => {
      expect(result.current).toEqual({ status: "ok", value: "text" });
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("retries an expired-session error already on screen when a renewal succeeds later", async () => {
    const r = renewal();
    let calls = 0;
    const load = vi.fn(() => (++calls === 1 ? Promise.reject(expired("chapter")) : Promise.resolve("text")));
    const { result } = renderHook(() => useResource("chapter", load));
    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    await r.answer(r.start());
    await waitFor(() => {
      expect(result.current).toEqual({ status: "ok", value: "text" });
    });
  });

  it("shows the error once a renewal fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = renewal();
      const running = r.start();
      const load = vi.fn(() => Promise.reject(expired("chapter")));
      const { result } = renderHook(() => useResource("chapter", load));
      await waitFor(() => {
        expect(load).toHaveBeenCalledTimes(1);
      });
      expect(result.current.status).toBe("loading");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        await running;
      });
      await waitFor(() => {
        expect(result.current.status).toBe("error");
      });
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't load a page left meanwhile again", async () => {
    const r = renewal();
    const running = r.start();
    const loads: string[] = [];
    const load = (key: string) => () => {
      loads.push(key);
      return key === "chapter-1" ? Promise.reject(expired(key)) : Promise.resolve(key);
    };
    const { result, rerender } = renderHook(({ key }) => useResource(key, load(key)), {
      initialProps: { key: "chapter-1" },
    });
    await waitFor(() => {
      expect(loads).toEqual(["chapter-1"]);
    });
    rerender({ key: "chapter-2" });
    await waitFor(() => {
      expect(result.current).toEqual({ status: "ok", value: "chapter-2" });
    });
    await r.answer(running);
    await act(async () => {
      await Promise.resolve();
    });
    expect(loads).toEqual(["chapter-1", "chapter-2"]);
  });

  it("loads again when the renewal succeeded while the load was still out", async () => {
    const r = renewal();
    let rejectFirst: (error: unknown) => void = () => undefined;
    let calls = 0;
    const load = vi.fn(() =>
      ++calls === 1
        ? new Promise<string>((_resolve, reject) => {
            rejectFirst = reject;
          })
        : Promise.resolve("text"),
    );
    const { result } = renderHook(() => useResource("chapter", load));
    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(1);
    });
    await r.answer(r.start());
    await act(async () => {
      rejectFirst(expired("chapter"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current).toEqual({ status: "ok", value: "text" });
    });
  });

  it("loads again when the renewal succeeds after the load failed but before its error was committed", async () => {
    const r = renewal();
    const running = r.start();
    await r.frameOpen();
    let rejectFirst: (error: unknown) => void = () => undefined;
    let calls = 0;
    const load = vi.fn(() =>
      ++calls === 1
        ? new Promise<string>((_resolve, reject) => {
            rejectFirst = reject;
          })
        : Promise.resolve("text"),
    );
    const { result } = renderHook(() => useResource("chapter", load));
    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(1);
    });
    // Inside one act, React commits nothing until the end: the load's error is queued, then the renewal
    // succeeds, and only then does the error reach the screen.
    await act(async () => {
      rejectFirst(expired("chapter"));
      for (let i = 0; i < 5; i++) await Promise.resolve();
      r.post();
      await running;
    });
    await waitFor(() => {
      expect(result.current).toEqual({ status: "ok", value: "text" });
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("leaves other errors alone", async () => {
    const r = renewal();
    const load = vi.fn(() => Promise.reject(new ContentError("missing", "gone")));
    const { result } = renderHook(() => useResource("chapter", load));
    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    await r.answer(r.start());
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("a loader that throws before returning a promise", () => {
  it("ends as a load error instead of escaping", async () => {
    const { result } = renderHook(() =>
      useResource<string>("broken", () => {
        throw new Error("invalid slug");
      }),
    );
    await waitFor(() => {
      expect(result.current).toMatchObject({ status: "error", error: { kind: "failed" } });
    });
  });
});

describe("the renewal frame", () => {
  it("is hidden, out of the tab order and the accessibility tree, and removed on request", () => {
    const frame = openHiddenFrame("/api/auth/renew?attempt=attempt-0001");
    const element = document.querySelector("iframe");
    expect(element).not.toBeNull();
    expect(element?.getAttribute("src")).toBe("/api/auth/renew?attempt=attempt-0001");
    expect(element?.getAttribute("aria-hidden")).toBe("true");
    expect(element?.tabIndex).toBe(-1);
    expect(element?.width).toBe("0");
    expect(element?.height).toBe("0");
    expect(element?.style.visibility).toBe("hidden");
    expect(frame.source).toBe(element?.contentWindow);
    frame.remove();
    expect(document.querySelector("iframe")).toBeNull();
  });
});
