import { afterEach, describe, expect, it, vi } from "vitest";
import { coverLockName, memoryLocks } from "@/src/offline/locks.ts";
import { createHandlers, type CacheLike, type HandlerEnv } from "@/src/sw/handlers.ts";
import { SHELL_URL } from "@/src/sw/routing.ts";

const ORIGIN = "https://reader.example.test";
const COVER = "/api/content/novels/novel/covers/vol1.webp";

/** Response fields the handlers read, for kinds the Response constructor can't make. */
const fake = (fields: Partial<Response>) => ({ ok: false, status: 0, ...fields }) as Response;
const image = (body: string) => {
  const response = new Response(body, { status: 200 });
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
};

function memoryCache(entries: Record<string, Response> = {}): CacheLike & { entries: Map<string, Response> } {
  const map = new Map(Object.entries(entries));
  return {
    entries: map,
    match: (key) => Promise.resolve(map.get(key)?.clone()),
    put: (key, response) => {
      map.set(key, response);
      return Promise.resolve();
    },
  };
}

function setup(fetch: HandlerEnv["fetch"], caches: Record<string, CacheLike>, locks = memoryLocks()) {
  return createHandlers({
    fetch,
    openCache: (name) => Promise.resolve(caches[name] ?? memoryCache()),
    shellCache: "shell",
    coversCache: "covers",
    timeoutMs: 50,
    locks,
  });
}

const navigate = () => new Request(`${ORIGIN}/novel`);
const coverRequest = () => new Request(ORIGIN + COVER);

afterEach(() => {
  vi.useRealTimers();
});

describe("navigation", () => {
  const shell = () => memoryCache({ [SHELL_URL]: new Response("shell") });

  it("passes a sign-in redirect through untouched", async () => {
    const redirect = fake({ type: "opaqueredirect" });
    const { navigation } = setup(() => Promise.resolve(redirect), { shell: shell() });
    expect(await navigation(navigate())).toBe(redirect);
  });

  it("passes error pages through untouched", async () => {
    const { navigation } = setup(() => Promise.resolve(new Response("down", { status: 502 })), {
      shell: shell(),
    });
    expect((await navigation(navigate())).status).toBe(502);
  });

  it("falls back to the cached shell when the network fails", async () => {
    const { navigation } = setup(() => Promise.reject(new TypeError("offline")), { shell: shell() });
    expect(await (await navigation(navigate())).text()).toBe("shell");
  });

  it("falls back to the cached shell when the network is too slow", async () => {
    vi.useFakeTimers();
    const { navigation } = setup(() => new Promise<Response>(() => undefined), { shell: shell() });
    const answer = navigation(navigate());
    await vi.advanceTimersByTimeAsync(60);
    expect(await (await answer).text()).toBe("shell");
  });

  it("waits for the network when no shell is cached yet", async () => {
    vi.useFakeTimers();
    let respond: (response: Response) => void = () => undefined;
    const { navigation } = setup(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
      { shell: memoryCache() },
    );
    const answer = navigation(navigate());
    await vi.advanceTimersByTimeAsync(60);
    respond(new Response("late"));
    expect(await (await answer).text()).toBe("late");
  });
});

describe("cover", () => {
  const run = async (fetch: HandlerEnv["fetch"], covers: ReturnType<typeof memoryCache>) => {
    const work: Promise<unknown>[] = [];
    const response = await setup(fetch, { covers }).cover(coverRequest(), (w) => work.push(w));
    await Promise.all(work);
    return response;
  };

  it("returns a fresh cover and refreshes a downloaded copy", async () => {
    const covers = memoryCache({ [COVER]: image("old") });
    const response = await run(() => Promise.resolve(image("new")), covers);
    expect(await response.text()).toBe("new");
    expect(await covers.entries.get(COVER)?.text()).toBe("new");
  });

  it("doesn't write a cover back that was deleted while the fresh copy arrived", async () => {
    let finish: () => void = () => undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("new"));
        finish = () => {
          controller.close();
        };
      },
    });
    const fresh = new Response(body, { status: 200 });
    Object.defineProperty(fresh, "type", { value: "basic" });
    const covers = memoryCache({ [COVER]: image("old") });
    const work: Promise<unknown>[] = [];
    await setup(() => Promise.resolve(fresh), { covers }).cover(coverRequest(), (w) => work.push(w));
    covers.entries.delete(COVER);
    finish();
    await Promise.all(work);
    expect(covers.entries.has(COVER)).toBe(false);
  });

  it("waits for the cover lock before refreshing, and skips a cover deleted while it waited", async () => {
    const locks = memoryLocks();
    const covers = memoryCache({ [COVER]: image("old") });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A page's explicit delete holds the lock and removes the cover.
    const deleting = locks.request(coverLockName("novel"), async () => {
      await held;
      covers.entries.delete(COVER);
    });
    const work: Promise<unknown>[] = [];
    const response = await setup(() => Promise.resolve(image("new")), { covers }, locks).cover(
      coverRequest(),
      (w) => work.push(w),
    );
    expect(await response.text()).toBe("new");
    await vi.waitFor(() => {
      expect(locks.pending()).toEqual([coverLockName("novel")]);
    });
    release();
    await Promise.all([deleting, ...work]);
    expect(covers.entries.has(COVER)).toBe(false);
  });

  it("doesn't add covers that were never downloaded", async () => {
    const covers = memoryCache();
    await run(() => Promise.resolve(image("new")), covers);
    expect(covers.entries.size).toBe(0);
  });

  it("uses the downloaded copy when offline, redirected to sign-in or given an error", async () => {
    for (const fetch of [
      () => Promise.reject(new TypeError("offline")),
      () => Promise.resolve(fake({ type: "opaqueredirect" })),
      () => Promise.resolve(new Response("", { status: 502 })),
    ]) {
      const response = await run(fetch, memoryCache({ [COVER]: image("stored") }));
      expect(await response.text()).toBe("stored");
    }
  });

  it("uses the downloaded copy when the network is too slow", async () => {
    vi.useFakeTimers();
    const covers = memoryCache({ [COVER]: image("stored") });
    const answer = setup(() => new Promise<Response>(() => undefined), { covers }).cover(
      coverRequest(),
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(60);
    expect(await (await answer).text()).toBe("stored");
  });

  it("passes a 404 on even when a copy is stored, so a removed cover isn't shown", async () => {
    const response = await run(
      () => Promise.resolve(new Response("", { status: 404 })),
      memoryCache({ [COVER]: image("stored") }),
    );
    expect(response.status).toBe(404);
  });

  it("gives a network error when offline with nothing stored", async () => {
    const response = await run(() => Promise.reject(new TypeError("offline")), memoryCache());
    expect(response.type).toBe("error");
  });
});
