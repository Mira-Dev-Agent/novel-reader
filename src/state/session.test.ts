import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RENEW_PATH, RENEWED_MESSAGE } from "@/shared/renew.ts";
import {
  getConnection,
  reportAuthenticated,
  reportConnection,
  showConnection,
} from "@/src/state/connection.ts";
import { Denial, PROBE_PATH, getDenial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import {
  CHECK_TIMEOUT_MS,
  EPISODE_KEY,
  HIDDEN_RECHECK_MS,
  LOCK_TIMEOUT_MS,
  MESSAGE_TIMEOUT_MS,
  RENEW_LOCK,
  SessionRenewal,
  type RenewLocks,
  type SessionEnv,
} from "@/src/state/session.ts";

const ORIGIN = "https://reader.example.test";

const ok = () => Response.json({ ok: true });
const expired = () => Response.json({ error: "unauthenticated" }, { status: 401 });
const forbidden = () => Response.json({ error: "forbidden" }, { status: 403 });

/** Web Locks for tabs of one test: exclusive per name, granted in request order, with `ifAvailable` and `signal`. */
function fakeLocks(): RenewLocks & { names: string[] } {
  const held = new Set<string>();
  const waiting = new Map<string, (() => void)[]>();
  const names: string[] = [];
  return {
    names,
    request: async (name, options, task) => {
      names.push(name);
      if (held.has(name)) {
        if (options.ifAvailable) return task(null);
        await new Promise<void>((resolve, reject) => {
          const queue = waiting.get(name) ?? [];
          waiting.set(name, queue);
          queue.push(resolve);
          options.signal?.addEventListener("abort", () => {
            queue.splice(queue.indexOf(resolve), 1);
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      held.add(name);
      try {
        return await task({ name });
      } finally {
        // Handed straight to the next waiter, so no other request can slip in between.
        const next = waiting.get(name)?.shift();
        if (next) next();
        else held.delete(name);
      }
    },
  };
}

/** localStorage stand-in shared by the tabs of one test; `broken` makes every call throw. */
function sharedStorage() {
  const data = new Map<string, string>();
  const state = { broken: false };
  const guard = () => {
    if (state.broken) throw new DOMException("blocked", "SecurityError");
  };
  return {
    state,
    data,
    getItem: (key: string) => {
      guard();
      return data.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      guard();
      data.set(key, value);
    },
    removeItem: (key: string) => {
      guard();
      data.delete(key);
    },
  };
}

interface Frame {
  src: string;
  attempt: string;
  source: MessageEventSource;
  removed: boolean;
  /** How many message listeners were installed when the frame was added. */
  listenersAtOpen: number;
}

/** What tabs of one test share: the locks, the storage, the network and the clock. */
function world() {
  const locks = fakeLocks();
  const storage = sharedStorage();
  const net = { online: true };
  const clock = { now: 1_000_000 };
  let me: () => Response | Promise<Response> = ok;
  const requests: { path: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
    requests.push({ path: input, init });
    if (!net.online) return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(me());
  });
  let attempts = 0;

  /** One tab: its own renewal, message listeners and frames. */
  const tab = (options: { onFrame?: (frame: Frame, reply: () => void) => void } = {}) => {
    const handlers = new Set<(event: MessageEvent) => void>();
    const frames: Frame[] = [];
    const post = (data: unknown, from: { origin?: string; source?: MessageEventSource | null } = {}) => {
      const event = {
        data,
        origin: from.origin ?? ORIGIN,
        source: from.source === undefined ? (frames.at(-1)?.source ?? null) : from.source,
      } as unknown as MessageEvent;
      for (const handler of [...handlers]) handler(event);
    };
    const reply = (frame: Frame) => {
      post({ type: RENEWED_MESSAGE, attempt: frame.attempt }, { source: frame.source });
    };
    const env: SessionEnv = {
      fetch: fetchImpl as unknown as typeof fetch,
      locks,
      storage,
      origin: ORIGIN,
      online: () => net.online,
      now: () => clock.now,
      newAttempt: () => `attempt-${String(++attempts).padStart(4, "0")}`,
      openFrame: (src) => {
        const frame: Frame = {
          src,
          attempt: new URL(src, ORIGIN).searchParams.get("attempt") ?? "",
          source: { frame: frames.length } as unknown as MessageEventSource,
          removed: false,
          listenersAtOpen: handlers.size,
        };
        frames.push(frame);
        if (options.onFrame)
          queueMicrotask(() => {
            options.onFrame?.(frame, () => {
              reply(frame);
            });
          });
        return {
          source: frame.source,
          remove: () => {
            frame.removed = true;
          },
        };
      },
      listenMessages: (handler) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    };
    const session = new SessionRenewal(env);
    return { session, env, frames, handlers, post, reply };
  };

  return {
    locks,
    storage,
    net,
    clock,
    requests,
    fetch: fetchImpl,
    tab,
    setMe: (next: () => Response | Promise<Response>) => {
      me = next;
    },
    /** `/api/me` requests made so far. */
    checks: () => requests.filter((r) => r.path === PROBE_PATH).length,
  };
}

/** An event target standing in for the window, with a document whose visibility tests set. */
function fakeWindow() {
  const target = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  return Object.assign(target, { document: doc as unknown as Document });
}

/** Lets pending promise callbacks run. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(async () => {
  const denial = new Denial(memoryDenialBackend(), null, () => true);
  setDenial(denial);
  await denial.ready();
  showConnection("session");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  showConnection("online");
});

describe("renew", () => {
  it("frames the renewal page, takes its message, confirms with /api/me and returns online", async () => {
    const w = world();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const renewed = vi.fn();
    t.session.onRenewed(renewed);

    expect(await t.session.renew()).toBe("renewed");

    expect(t.frames).toHaveLength(1);
    const frame = t.frames[0] as Frame;
    expect(frame.src).toBe(`${RENEW_PATH}?attempt=${frame.attempt}`);
    // The listener was in place before the frame could load.
    expect(frame.listenersAtOpen).toBe(1);
    expect(frame.removed).toBe(true);
    expect(t.handlers.size).toBe(0);
    expect(w.checks()).toBe(1);
    const init = w.requests[0]?.init;
    expect(init).toMatchObject({ cache: "no-store", redirect: "manual", credentials: "same-origin" });
    expect(init?.headers).toMatchObject({ "x-requested-with": "XMLHttpRequest" });
    expect(getConnection()).toBe("online");
    expect(renewed).toHaveBeenCalledTimes(1);
    expect(t.session.renewalCount()).toBe(1);
    expect(t.session.isRenewing()).toBe(false);
    expect(w.storage.data.has(EPISODE_KEY)).toBe(false);
    expect(w.locks.names).toContain(RENEW_LOCK);
  });

  it("ignores messages from another origin or source, of another type or attempt, and times out", async () => {
    vi.useFakeTimers();
    const w = world();
    const t = w.tab({
      onFrame: (frame) => {
        t.post({ type: RENEWED_MESSAGE, attempt: frame.attempt }, { origin: "https://other.example.test" });
        t.post({ type: RENEWED_MESSAGE, attempt: frame.attempt }, { source: {} as MessageEventSource });
        t.post({ type: RENEWED_MESSAGE, attempt: frame.attempt }, { source: null });
        t.post({ type: "something-else", attempt: frame.attempt });
        t.post({ type: RENEWED_MESSAGE, attempt: "attempt-other" });
        t.post({ type: RENEWED_MESSAGE });
        t.post(RENEWED_MESSAGE);
        t.post(null);
      },
    });
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS - 1);
    expect(t.session.isRenewing()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await renewing).toBe("failed");
    // Only the check a silent frame gets: the wrong messages never led to a confirmation.
    expect(w.checks()).toBe(1);
    expect(t.frames[0]?.removed).toBe(true);
    expect(t.handlers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(getConnection()).toBe("session");
    expect(w.storage.data.has(EPISODE_KEY)).toBe(true);
  });

  it("ignores a late message once the attempt has timed out", async () => {
    vi.useFakeTimers();
    const w = world();
    const t = w.tab();
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await renewing).toBe("failed");
    const frame = t.frames[0] as Frame;
    t.reply(frame);
    await flush();
    // The silent frame's check only; the late message starts no confirmation.
    expect(w.checks()).toBe(1);
    expect(getConnection()).toBe("session");
    expect(t.session.renewalCount()).toBe(0);
  });

  it.each([
    ["still expired", expired, "failed", true],
    ["a server error", () => Response.json({ error: "internal" }, { status: 500 }), "failed", true],
    ["a body other than exactly { ok: true }", () => Response.json({ ok: true, extra: 1 }), "failed", true],
    ["a 2xx other than 200", () => new Response(null, { status: 204 }), "failed", true],
    ["a redirect", () => Response.redirect("https://sign-in.example.test/", 302), "failed", true],
  ] as const)(
    "fails when the confirming check finds %s, and starts an episode",
    async (_name, answer, outcome, episode) => {
      const w = world();
      w.setMe(answer);
      const t = w.tab({
        onFrame: (_frame, reply) => {
          reply();
        },
      });
      expect(await t.session.renew()).toBe(outcome);
      expect(w.storage.data.has(EPISODE_KEY)).toBe(episode);
      expect(getConnection()).toBe("session");
      expect(t.frames[0]?.removed).toBe(true);
      expect(t.handlers.size).toBe(0);
    },
  );

  it("bounds the confirming check, and counts a stalled one as offline without an episode", async () => {
    vi.useFakeTimers();
    const w = world();
    w.setMe(() => new Promise<Response>(() => undefined));
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
    expect(await renewing).toBe("offline");
    expect(w.storage.data.has(EPISODE_KEY)).toBe(false);
    expect(getConnection()).toBe("session");
  });

  it("counts a network failure of the check as offline, without an episode", async () => {
    const w = world();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        w.net.online = false;
        reply();
      },
    });
    expect(await t.session.renew()).toBe("offline");
    expect(w.storage.data.has(EPISODE_KEY)).toBe(false);
  });

  it("cleans up when the frame can't be added", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const w = world();
    const t = w.tab();
    t.env.openFrame = () => {
      throw new Error("no body");
    };
    expect(await t.session.renew()).toBe("failed");
    expect(t.handlers.size).toBe(0);
    expect(t.session.isRenewing()).toBe(false);
  });

  it("doesn't start offline", async () => {
    const w = world();
    w.net.online = false;
    const t = w.tab();
    expect(await t.session.renew()).toBe("skipped");
    expect(t.frames).toHaveLength(0);
    expect(w.fetch).not.toHaveBeenCalled();
  });

  it("runs one attempt per page: calls made meanwhile share it", async () => {
    const w = world();
    let reply: () => void = () => undefined;
    const t = w.tab({
      onFrame: (_frame, r) => {
        reply = r;
      },
    });
    const first = t.session.renew();
    const second = t.session.renew();
    expect(second).toBe(first);
    await flush();
    reply();
    expect(await first).toBe("renewed");
    expect(t.frames).toHaveLength(1);
    expect(w.checks()).toBe(1);
  });
});

describe("across tabs", () => {
  it("lets a tab that waited on the lock re-check first, and skip the frame if the other tab renewed", async () => {
    const w = world();
    let replyA: () => void = () => undefined;
    const a = w.tab({
      onFrame: (_frame, reply) => {
        replyA = reply;
      },
    });
    const b = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const renewingA = a.session.renew();
    await flush();
    const renewingB = b.session.renew();
    await flush();
    expect(b.frames).toHaveLength(0);
    replyA();
    expect(await renewingA).toBe("renewed");
    expect(await renewingB).toBe("renewed");
    expect(b.frames).toHaveLength(0);
    // A's confirmation, then B's re-check.
    expect(w.checks()).toBe(2);
    expect(b.session.renewalCount()).toBe(1);
  });

  it("lets a tab that waited renew itself if the session is still expired", async () => {
    const w = world();
    w.setMe(expired);
    let releaseA: () => void = () => undefined;
    const a = w.tab({
      onFrame: (_frame, reply) => {
        releaseA = reply;
      },
    });
    const b = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const renewingA = a.session.renew();
    await flush();
    const renewingB = b.session.renew();
    await flush();
    // A's confirming check is answered 401: A fails and starts an episode, so B, once it gets the lock, stops.
    releaseA();
    expect(await renewingA).toBe("failed");
    expect(await renewingB).toBe("skipped");
    expect(b.frames).toHaveLength(0);
  });

  it("lets a tab that waited renew itself when the first tab's attempt ended without an episode", async () => {
    const w = world();
    // A's confirming check fails at the network; B's re-check still finds the session expired; B's own
    // confirming check succeeds.
    const answers: (() => Response)[] = [
      () => {
        throw new TypeError("Failed to fetch");
      },
      expired,
      ok,
    ];
    w.setMe(() => (answers.shift() ?? ok)());
    let releaseA: () => void = () => undefined;
    const a = w.tab({
      onFrame: (_frame, reply) => {
        releaseA = reply;
      },
    });
    const b = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const renewingA = a.session.renew();
    await flush();
    const renewingB = b.session.renew();
    await flush();
    releaseA();
    expect(await renewingA).toBe("offline");
    expect(await renewingB).toBe("renewed");
    expect(b.frames).toHaveLength(1);
    expect(w.checks()).toBe(3);
  });

  it("gives up waiting for a lock held too long", async () => {
    vi.useFakeTimers();
    const w = world();
    let release: () => void = () => undefined;
    void w.locks.request(RENEW_LOCK, {}, () => new Promise<void>((resolve) => (release = resolve)));
    const t = w.tab();
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(LOCK_TIMEOUT_MS);
    expect(await renewing).toBe("busy");
    expect(t.frames).toHaveLength(0);
    expect(w.storage.data.has(EPISODE_KEY)).toBe(false);
    expect(getConnection()).toBe("session");
    release();
  });

  it("shares a failed attempt's cooldown with the other tabs, until the episode ends", async () => {
    vi.useFakeTimers();
    const w = world();
    const a = w.tab();
    const b = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const failing = a.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await failing).toBe("failed");
    expect(await b.session.renew()).toBe("skipped");
    expect(await a.session.renew()).toBe("skipped");
    expect(b.frames).toHaveLength(0);
    expect(a.frames).toHaveLength(1);
    b.session.endEpisode();
    expect(await b.session.renew()).toBe("renewed");
  });

  it("keeps the cooldown in memory when localStorage fails", async () => {
    vi.useFakeTimers();
    const w = world();
    w.storage.state.broken = true;
    const t = w.tab();
    const failing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await failing).toBe("failed");
    expect(t.session.episodeActive()).toBe(true);
    expect(await t.session.renew()).toBe("skipped");
    expect(t.frames).toHaveLength(1);
  });
});

describe("triggers", () => {
  it("renews when a request reports an expired session, once per episode, and its own requests never trigger", async () => {
    vi.useFakeTimers();
    const w = world();
    // The frame never answers; the confirming check would be expired anyway.
    w.setMe(expired);
    const t = w.tab();
    const stop = t.session.start(fakeWindow());
    reportConnection("session");
    expect(t.session.isRenewing()).toBe(true);
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(t.session.isRenewing()).toBe(false);
    for (let i = 0; i < 5; i++) reportConnection("session");
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS * 3);
    expect(t.frames).toHaveLength(1);
    stop();
  });

  it("doesn't loop when the confirming check keeps saying expired", async () => {
    const w = world();
    w.setMe(expired);
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const stop = t.session.start(fakeWindow());
    reportConnection("session");
    await vi.waitFor(() => {
      expect(t.session.episodeActive()).toBe(true);
    });
    await flush();
    expect(t.frames).toHaveLength(1);
    expect(w.checks()).toBe(1);
    expect(t.session.isRenewing()).toBe(false);
    stop();
  });

  it("ends the episode on an authenticated answer, and on another tab ending it", async () => {
    vi.useFakeTimers();
    const w = world();
    const t = w.tab();
    const window = fakeWindow();
    const stop = t.session.start(window);
    const failing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    await failing;
    expect(t.session.episodeActive()).toBe(true);
    reportAuthenticated();
    expect(t.session.episodeActive()).toBe(false);
    expect(w.storage.data.has(EPISODE_KEY)).toBe(false);

    // With storage failing, the in-memory flag follows another tab's removal through the storage event.
    w.storage.state.broken = true;
    showConnection("session");
    const again = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    await again;
    expect(t.session.episodeActive()).toBe(true);
    window.dispatchEvent(Object.assign(new Event("storage"), { key: EPISODE_KEY, newValue: null }));
    expect(t.session.episodeActive()).toBe(false);
    stop();
  });

  it("renews on coming back online while the session is expired", async () => {
    const w = world();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    const window = fakeWindow();
    const stop = t.session.start(window);
    showConnection("session");
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => {
      expect(t.session.renewalCount()).toBe(1);
    });
    // Online again with the session working: nothing to do.
    window.dispatchEvent(new Event("online"));
    await flush();
    expect(t.frames).toHaveLength(1);
    stop();
  });

  it("checks /api/me after 30 minutes hidden, not before, and renews only if expired", async () => {
    const w = world();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    showConnection("online");

    await t.session.visibilityChanged(false);
    w.clock.now += HIDDEN_RECHECK_MS - 1;
    await t.session.visibilityChanged(true);
    expect(w.checks()).toBe(0);

    await t.session.visibilityChanged(false);
    w.clock.now += HIDDEN_RECHECK_MS;
    await t.session.visibilityChanged(true);
    expect(w.checks()).toBe(1);
    expect(t.frames).toHaveLength(0);

    w.setMe(expired);
    await t.session.visibilityChanged(false);
    w.clock.now += HIDDEN_RECHECK_MS;
    let calls = 0;
    w.setMe(() => (++calls === 1 ? expired() : ok()));
    await t.session.visibilityChanged(true);
    expect(t.frames).toHaveLength(1);
    expect(t.session.renewalCount()).toBe(1);
    expect(getConnection()).toBe("online");
  });

  it("follows the document's visibility once started", async () => {
    const w = world();
    const t = w.tab();
    const window = fakeWindow();
    const doc = window.document as unknown as EventTarget & { visibilityState: DocumentVisibilityState };
    const stop = t.session.start(window);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    w.clock.now += HIDDEN_RECHECK_MS;
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => {
      expect(w.checks()).toBe(1);
    });
    stop();
  });

  it("doesn't check on becoming visible while offline", async () => {
    const w = world();
    const t = w.tab();
    await t.session.visibilityChanged(false);
    w.clock.now += HIDDEN_RECHECK_MS;
    w.net.online = false;
    await t.session.visibilityChanged(true);
    expect(w.fetch).not.toHaveBeenCalled();
  });
});

describe("denials", () => {
  it("never starts while denied or while the denial record is unknown", async () => {
    const w = world();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    void getDenial().reportDenied();
    expect(await t.session.renew()).toBe("skipped");

    // A page whose record hasn't been read yet is blocked.
    setDenial(new Denial(memoryDenialBackend(), null, () => true));
    expect(getDenial().isBlocked()).toBe(true);
    expect(await t.session.renew()).toBe("skipped");
    await t.session.visibilityChanged(false);
    w.clock.now += HIDDEN_RECHECK_MS;
    await t.session.visibilityChanged(true);
    expect(w.fetch).not.toHaveBeenCalled();
    expect(t.frames).toHaveLength(0);
  });

  it("latches a Worker 403 from its check and never clears a denial", async () => {
    const probe = vi.spyOn(Denial.prototype, "probe");
    const confirm = vi.spyOn(Denial.prototype, "confirmAuthorised");
    const w = world();
    w.setMe(forbidden);
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    expect(await t.session.renew()).toBe("denied");
    expect(getDenial().isDenied()).toBe(true);
    expect(t.session.renewalCount()).toBe(0);
    expect(w.storage.data.has(EPISODE_KEY)).toBe(false);

    // A later successful renewal check doesn't clear it either: nothing starts while denied.
    w.setMe(ok);
    expect(await t.session.renew()).toBe("skipped");
    expect(getDenial().isDenied()).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("discards a success when a denial was latched during the attempt", async () => {
    const w = world();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        // Another request classifies an owner denial while the frame loads.
        void getDenial().reportDenied();
        reply();
      },
    });
    const renewed = vi.fn();
    t.session.onRenewed(renewed);
    expect(await t.session.renew()).toBe("denied");
    expect(renewed).not.toHaveBeenCalled();
    expect(getConnection()).toBe("session");
    expect(getDenial().isDenied()).toBe(true);
  });

  it("discards a success when a denial came and went during the attempt", async () => {
    const w = world();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        const denial = getDenial();
        void denial.reportDenied();
        // An authorised answer to a request sent after the denial was heard clears it again.
        void denial.confirmAuthorised(denial.stamp());
        expect(denial.isDenied()).toBe(false);
        reply();
      },
    });
    expect(await t.session.renew()).toBe("denied");
    expect(t.session.renewalCount()).toBe(0);
  });
});

describe("a frame that never answers", () => {
  it("still checks /api/me when another request reported offline but the browser is online, and latches the 403", async () => {
    vi.useFakeTimers();
    const w = world();
    w.setMe(forbidden);
    const t = w.tab({
      onFrame: () => {
        // An unrelated sync request times out meanwhile and reports offline; the browser stays online.
        reportConnection("offline");
      },
    });
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await renewing).toBe("denied");
    expect(w.checks()).toBe(1);
    expect(getDenial().isDenied()).toBe(true);
    expect(t.session.episodeActive()).toBe(false);
  });

  it("counts a network failure of that check as offline, without a cooldown", async () => {
    vi.useFakeTimers();
    const w = world();
    w.setMe(() => {
      throw new TypeError("Failed to fetch");
    });
    const t = w.tab();
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await renewing).toBe("offline");
    expect(w.checks()).toBe(1);
    expect(t.session.episodeActive()).toBe(false);
  });

  it("tries once more with a fresh frame after reconnecting during an attempt, with no cooldown from the interrupted one", async () => {
    vi.useFakeTimers();
    const w = world();
    const window = fakeWindow();
    let frames = 0;
    const t = w.tab({
      onFrame: (_frame, reply) => {
        if (++frames === 1) {
          // The connection drops and returns while the first frame navigates; that frame never answers, and
          // the check after it still finds the session expired.
          w.net.online = false;
          window.dispatchEvent(new Event("offline"));
          w.net.online = true;
          window.dispatchEvent(new Event("online"));
        } else reply();
      },
    });
    let calls = 0;
    w.setMe(() => (++calls === 1 ? expired() : ok()));
    const stop = t.session.start(window);
    showConnection("session");
    const first = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await first).toBe("offline");
    await vi.waitFor(() => {
      expect(t.session.renewalCount()).toBe(1);
    });
    expect(t.frames).toHaveLength(2);
    expect(t.session.episodeActive()).toBe(false);
    expect(getConnection()).toBe("online");
    stop();
  });

  it("checks /api/me after the timeout and latches the Worker's 403 for an account that isn't an owner", async () => {
    vi.useFakeTimers();
    const w = world();
    w.setMe(forbidden);
    const t = w.tab();
    const renewed = vi.fn();
    t.session.onRenewed(renewed);
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await renewing).toBe("denied");
    expect(w.checks()).toBe(1);
    expect(getDenial().isDenied()).toBe(true);
    expect(w.storage.data.has(EPISODE_KEY)).toBe(false);
    expect(renewed).not.toHaveBeenCalled();
    expect(t.frames[0]?.removed).toBe(true);
  });

  it("still needs the frame's message to succeed, even if the check after the timeout says ok", async () => {
    vi.useFakeTimers();
    const w = world();
    const t = w.tab();
    const renewing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await renewing).toBe("failed");
    expect(w.checks()).toBe(1);
    expect(t.session.renewalCount()).toBe(0);
  });

  it("counts the connection dropping during the navigation as offline, so coming back online tries once more", async () => {
    vi.useFakeTimers();
    const w = world();
    let frames = 0;
    const t = w.tab({
      onFrame: (_frame, reply) => {
        // The first navigation dies with the connection; the second one completes.
        if (++frames === 1) w.net.online = false;
        else reply();
      },
    });
    const window = fakeWindow();
    const stop = t.session.start(window);
    const first = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(await first).toBe("offline");
    expect(t.session.episodeActive()).toBe(false);
    expect(w.checks()).toBe(0);
    w.net.online = true;
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => {
      expect(t.session.renewalCount()).toBe(1);
    });
    expect(t.frames).toHaveLength(2);
    stop();
  });
});

describe("what ends an episode", () => {
  it("ends on an authenticated 2xx, not on any answer that reached the server", async () => {
    vi.useFakeTimers();
    const w = world();
    w.setMe(expired);
    const t = w.tab();
    const stop = t.session.start(fakeWindow());
    reportConnection("session");
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    expect(t.session.episodeActive()).toBe(true);
    // A 503 (or 404) reached the server, but says nothing about the sign-in; then the next request expires.
    reportConnection("online");
    reportConnection("session");
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS * 2);
    expect(t.frames).toHaveLength(1);
    expect(t.session.episodeActive()).toBe(true);
    reportAuthenticated();
    expect(t.session.episodeActive()).toBe(false);
    stop();
  });
});

describe("the visibility check and denials", () => {
  it("neither ends the episode nor resumes work when a denial came and went while the check was out", async () => {
    vi.useFakeTimers();
    const w = world();
    const t = w.tab();
    // A failed attempt leaves an episode and the expired-session notice.
    const failing = t.session.renew();
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    await failing;
    expect(t.session.episodeActive()).toBe(true);
    const renewed = vi.fn();
    t.session.onRenewed(renewed);
    w.setMe(() => {
      const denial = getDenial();
      void denial.reportDenied();
      void denial.confirmAuthorised(denial.stamp());
      return ok();
    });
    await t.session.visibilityChanged(false);
    w.clock.now += HIDDEN_RECHECK_MS;
    await t.session.visibilityChanged(true);
    expect(w.checks()).toBe(2);
    expect(getDenial().isDenied()).toBe(false);
    expect(t.session.episodeActive()).toBe(true);
    expect(renewed).not.toHaveBeenCalled();
    expect(getConnection()).toBe("session");
  });
});

describe("an interrupted attempt", () => {
  it("still tries once more when a timeout and the reconnect replaced the expired-session notice", async () => {
    vi.useFakeTimers();
    const w = world();
    const window = fakeWindow();
    let frames = 0;
    const t = w.tab({
      onFrame: (_frame, reply) => {
        if (++frames === 1) {
          // Another request times out (`offline`), the connection drops and returns, and the browser's online
          // event clears the offline notice: nothing shows the session as expired any more.
          reportConnection("offline");
          w.net.online = false;
          window.dispatchEvent(new Event("offline"));
          w.net.online = true;
          showConnection("online");
          window.dispatchEvent(new Event("online"));
        } else reply();
      },
    });
    let calls = 0;
    // The check after the silent first frame still finds the session expired.
    w.setMe(() => (++calls === 1 ? expired() : ok()));
    const stop = t.session.start(window);
    reportConnection("session");
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    await vi.waitFor(() => {
      expect(t.session.renewalCount()).toBe(1);
    });
    expect(t.frames).toHaveLength(2);
    expect(t.session.episodeActive()).toBe(false);
    stop();
  });

  it("still tries once more when an authenticated answer and a new expiry came in during the interrupted attempt", async () => {
    vi.useFakeTimers();
    const w = world();
    const window = fakeWindow();
    let frames = 0;
    const t = w.tab({
      onFrame: (_frame, reply) => {
        if (++frames === 1) {
          // While the first frame navigates, one request is answered as signed in, a later one reports the
          // session expired again (joining the running attempt), and the connection drops and returns.
          reportAuthenticated();
          reportConnection("session");
          w.net.online = false;
          window.dispatchEvent(new Event("offline"));
          w.net.online = true;
          window.dispatchEvent(new Event("online"));
        } else reply();
      },
    });
    let calls = 0;
    w.setMe(() => (++calls === 1 ? expired() : ok()));
    const stop = t.session.start(window);
    reportConnection("session");
    await vi.advanceTimersByTimeAsync(MESSAGE_TIMEOUT_MS);
    await vi.waitFor(() => {
      expect(t.session.renewalCount()).toBe(1);
    });
    expect(t.frames).toHaveLength(2);
    expect(t.session.episodeActive()).toBe(false);
    stop();
  });

  it("starts no cooldown when the lock request rejects after the connection dropped", async () => {
    vi.useFakeTimers();
    const w = world();
    const window = fakeWindow();
    const t = w.tab({
      onFrame: (_frame, reply) => {
        reply();
      },
    });
    let reject: (error: Error) => void = () => undefined;
    let requests = 0;
    const shared = t.env.locks;
    t.env.locks = {
      request: (name, options, task) => {
        // The first request stays pending until the test rejects it; later ones use the working locks.
        if (++requests > 1 && shared) return shared.request(name, options, task);
        return new Promise((_resolve, fail: (error: Error) => void) => {
          reject = fail;
        });
      },
    };
    const stop = t.session.start(window);
    const first = t.session.renew();
    w.net.online = false;
    window.dispatchEvent(new Event("offline"));
    w.net.online = true;
    window.dispatchEvent(new Event("online"));
    reject(new Error("lock request failed"));
    expect(await first).toBe("offline");
    expect(t.session.episodeActive()).toBe(false);
    await vi.waitFor(() => {
      expect(t.session.renewalCount()).toBe(1);
    });
    stop();
  });
});
