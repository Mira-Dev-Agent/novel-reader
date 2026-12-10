import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfflineDb, clearDenialIn, denialOf, openDatabase, recordDenialIn } from "@/src/offline/db.ts";
import { DENIAL_MESSAGE } from "@/src/lib/refusal.ts";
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
    delete: (key) => Promise.resolve(map.delete(key)),
  };
}

const REVISION = "abc123";
/** An index.html as a build writes it, with the build marker when `revision` is given. */
const page = (body: string, revision?: string, init: ResponseInit = {}) =>
  new Response(
    `<html><head>${revision === undefined ? "" : `<meta name="app-build" content="${revision}">`}</head>${body}</html>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, ...init },
  );

/** The worker's denial hooks, allowed and writable unless overridden. */
const denialEnv = (overrides: Partial<HandlerEnv["denial"]> = {}): HandlerEnv["denial"] => ({
  isDenied: () => Promise.resolve(false),
  record: () => Promise.resolve(true),
  announce: () => undefined,
  retryMs: 10,
  ...overrides,
});

/** A durable "unresolved" mark kept in memory, with the database's rules. */
function memoryUnresolved(): HandlerEnv["unresolved"] {
  let at: number | null = null;
  return {
    get: () => Promise.resolve(at),
    mark: (next) => {
      if (at === null || next > at) at = next;
      return Promise.resolve();
    },
    clear: (startedAt) => {
      if (at !== null && at < startedAt) at = null;
      return Promise.resolve();
    },
  };
}

/** A clock that moves on by 1 ms on every reading, so requests and answers are strictly ordered. */
const ticking = () => {
  let t = 0;
  return () => (t += 1);
};

function setup(
  fetch: HandlerEnv["fetch"],
  caches: Record<string, CacheLike>,
  locks = memoryLocks(),
  denial: HandlerEnv["denial"] = denialEnv(),
  extra: Partial<HandlerEnv> = {},
) {
  return createHandlers({
    revision: REVISION,
    precacheUrls: [],
    matchAny: () => Promise.resolve(undefined),
    fetch,
    openCache: (name) => Promise.resolve(caches[name] ?? memoryCache()),
    shellCache: "shell",
    coversCache: "covers",
    timeoutMs: 50,
    locks,
    update: () => undefined,
    denial,
    unresolved: memoryUnresolved(),
    now: ticking(),
    ...extra,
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

describe("build marker", () => {
  const ownShell = () => memoryCache({ [SHELL_URL]: page("own", REVISION) });
  const install = (
    fetch: HandlerEnv["fetch"],
    caches: Record<string, CacheLike>,
    extra: Partial<HandlerEnv> = {},
  ) => setup(fetch, caches, memoryLocks(), undefined, extra).install();

  it("fails the install when the server's shell belongs to another build", async () => {
    const shell = memoryCache();
    await expect(install(() => Promise.resolve(page("newer", "fff999")), { shell })).rejects.toThrow(
      /another build/,
    );
    expect(shell.entries.has(SHELL_URL)).toBe(false);
  });

  it("deletes a leftover shell from another build and fails, so the retry fetches it afresh", async () => {
    const shell = memoryCache({ [SHELL_URL]: page("leftover", "fff999") });
    const fetch = vi.fn(() => Promise.resolve(page("own", REVISION)));
    await expect(install(fetch, { shell })).rejects.toThrow(/another build/);
    expect(shell.entries.has(SHELL_URL)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    await install(fetch, { shell });
    expect(await shell.entries.get(SHELL_URL)?.text()).toContain("own");
  });

  it("installs under a worker from before the marker, ignoring that build's unmarked shell", async () => {
    // The older worker's shell cache, named after its own revision, holds an index.html with no marker.
    const old = memoryCache({ [SHELL_URL]: page("old"), "/assets/app-1.js": new Response("js") });
    const shell = memoryCache();
    const fetch = vi.fn((input: RequestInfo) =>
      Promise.resolve(input === SHELL_URL ? page("own", REVISION) : new Response("fresh")),
    );
    await install(
      fetch,
      { shell, "novel-reader-shell-0123": old },
      {
        precacheUrls: ["/assets/app-1.js", "/manifest.webmanifest"],
        matchAny: (key) => old.match(key),
      },
    );
    expect(await shell.entries.get(SHELL_URL)?.text()).toContain("own");
    // The immutable asset is copied from the older build; the rest comes from the network.
    expect(await shell.entries.get("/assets/app-1.js")?.text()).toBe("js");
    expect(fetch.mock.calls.map(([input]) => input)).toEqual([SHELL_URL, "/manifest.webmanifest"]);
    expect(await old.entries.get(SHELL_URL)?.text()).toContain("old");
  });

  it("serves the worker's own shell when the network returns another build's page", async () => {
    const { navigation } = setup(() => Promise.resolve(page("newer", "fff999")), { shell: ownShell() });
    expect(await (await navigation(navigate())).text()).toContain("own");
  });

  it("serves the worker's own shell when the network returns a page with no marker", async () => {
    const { navigation } = setup(() => Promise.resolve(page("old")), { shell: ownShell() });
    expect(await (await navigation(navigate())).text()).toContain("own");
  });

  it("returns the network's page when it belongs to this build, with its body intact", async () => {
    const { navigation } = setup(() => Promise.resolve(page("fresh", REVISION)), { shell: ownShell() });
    expect(await (await navigation(navigate())).text()).toContain("fresh");
  });

  it("falls back to the cached shell when the page's body stalls", async () => {
    vi.useFakeTimers();
    const stalled = new Response(new ReadableStream<Uint8Array>(), {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    const { navigation } = setup(() => Promise.resolve(stalled), { shell: ownShell() });
    const answer = navigation(navigate());
    await vi.advanceTimersByTimeAsync(60);
    expect(await (await answer).text()).toContain("own");
  });

  it("returns another build's page when its own shell is missing, and looks for the newer worker", async () => {
    const update = vi.fn();
    const { navigation } = setup(
      () => Promise.resolve(page("newer", "fff999")),
      { shell: memoryCache() },
      memoryLocks(),
      undefined,
      { update },
    );
    expect(await (await navigation(navigate())).text()).toContain("newer");
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("asks for the newer worker when it serves its own shell in place of another build's page", async () => {
    const update = vi.fn();
    const { navigation } = setup(
      () => Promise.resolve(page("newer", "fff999")),
      { shell: ownShell() },
      memoryLocks(),
      undefined,
      { update },
    );
    expect(await (await navigation(navigate())).text()).toContain("own");
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("doesn't look for another worker when the page belongs to this build", async () => {
    const update = vi.fn();
    const { navigation } = setup(
      () => Promise.resolve(page("fresh", REVISION)),
      { shell: ownShell() },
      memoryLocks(),
      undefined,
      { update },
    );
    await navigation(navigate());
    expect(update).not.toHaveBeenCalled();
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

describe("cover while the account is refused", () => {
  const forbidden = () => Response.json({ error: "forbidden" }, { status: 403 });
  const offline = () => Promise.reject(new TypeError("offline"));

  it("passes the Worker's 403 straight through, without the stored copy, and records the denial", async () => {
    const record = vi.fn<(observation: string) => Promise<boolean>>(() => Promise.resolve(true));
    const announce = vi.fn();
    const covers = memoryCache({ [COVER]: image("stored") });
    const work: Promise<unknown>[] = [];
    const response = await setup(
      () => Promise.resolve(forbidden()),
      { covers },
      memoryLocks(),
      denialEnv({ record, announce }),
    ).cover(coverRequest(), (w) => work.push(w));
    expect(response.status).toBe(403);
    await Promise.all(work);
    // The observation itself at once, then "changed" once its write added a generation.
    const observation = record.mock.calls[0]?.[0];
    expect(typeof observation).toBe("string");
    expect(announce.mock.calls).toEqual([[observation], []]);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("doesn't bring a denial back when its write is retried after a page recorded and cleared it", async () => {
    vi.useFakeTimers();
    // The shared record, with the same rules as the database's.
    let shared = denialOf(undefined);
    let failing = true;
    const announce = vi.fn((observation?: string) => {
      // An open page hears the observation and records it itself (src/state/denial.ts).
      if (observation !== undefined) shared = recordDenialIn(shared, observation).record;
    });
    let answer: () => Promise<Response> = () => Promise.resolve(forbidden());
    const { cover } = setup(
      () => answer(),
      { covers: memoryCache({ [COVER]: image("stored") }) },
      memoryLocks(),
      denialEnv({
        announce,
        retryMs: 1_000,
        isDenied: () => Promise.resolve(shared.denied),
        record: (observation) => {
          if (failing) return Promise.reject(new Error("unavailable"));
          const write = recordDenialIn(shared, observation);
          shared = write.record;
          return Promise.resolve(write.advanced);
        },
      }),
    );
    await cover(coverRequest(), () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(shared).toMatchObject({ generation: 1, denied: true });
    // The page's probe, sent after it heard of the denial, succeeds: the record is cleared.
    shared = clearDenialIn(shared, 1).record;
    // The worker's write now succeeds on its retry: same observation, so nothing changes, and no
    // "changed" goes out.
    failing = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shared).toMatchObject({ generation: 1, denied: false });
    expect(announce.mock.calls.filter((call) => call[0] === undefined)).toEqual([]);
    // With the observation written, the record alone decides: the cached cover is served again.
    answer = offline;
    expect(await (await cover(coverRequest(), () => undefined)).text()).toBe("stored");
  });

  it("passes another 403 through without recording a denial", async () => {
    const record = vi.fn<(observation: string) => Promise<boolean>>(() => Promise.resolve(true));
    const work: Promise<unknown>[] = [];
    const response = await setup(
      () => Promise.resolve(Response.json({ error: "cross_origin" }, { status: 403 })),
      { covers: memoryCache({ [COVER]: image("stored") }) },
      memoryLocks(),
      denialEnv({ record }),
    ).cover(coverRequest(), (w) => work.push(w));
    expect(response.status).toBe(403);
    await Promise.all(work);
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses the cached copy while denied", async () => {
    const response = await setup(
      offline,
      { covers: memoryCache({ [COVER]: image("stored") }) },
      memoryLocks(),
      denialEnv({ isDenied: () => Promise.resolve(true) }),
    ).cover(coverRequest(), () => undefined);
    expect(response.status).toBe(403);
  });

  it("records a denial it sees with no page open in the shared record a page then reads", async () => {
    const factory = new IDBFactory();
    const db = new OfflineDb(() => openDatabase(factory, "shared"));
    const work: Promise<unknown>[] = [];
    await setup(
      () => Promise.resolve(forbidden()),
      { covers: memoryCache() },
      memoryLocks(),
      denialEnv({
        isDenied: async () => (await db.getDenial()).denied,
        record: async (observation) => (await db.recordDenial(observation)).advanced,
      }),
    ).cover(coverRequest(), (w) => work.push(w));
    await Promise.all(work);
    // A page opened afterwards reads the same record before rendering (src/state/denial.ts).
    const page = new OfflineDb(() => openDatabase(factory, "shared"));
    expect(await page.getDenial()).toMatchObject({ generation: 1, denied: true });
  });

  it("records an owner denial that arrives after the cached copy was served, for a page to read", async () => {
    const factory = new IDBFactory();
    const db = new OfflineDb(() => openDatabase(factory, "late"));
    let respond: (response: Response) => void = () => undefined;
    const work: Promise<unknown>[] = [];
    const response = await setup(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
      { covers: memoryCache({ [COVER]: image("stored") }) },
      memoryLocks(),
      denialEnv({
        isDenied: async () => (await db.getDenial()).denied,
        record: async (observation) => (await db.recordDenial(observation)).advanced,
      }),
    ).cover(coverRequest(), (w) => work.push(w));
    // The deadline passed: the cached copy was served while the record still said allowed.
    expect(await response.text()).toBe("stored");
    respond(forbidden());
    await Promise.all(work);
    const page = new OfflineDb(() => openDatabase(factory, "late"));
    expect(await page.getDenial()).toMatchObject({ generation: 1, denied: true });
  });

  it("refreshes a downloaded cover with a fresh copy that arrives after the deadline", async () => {
    let respond: (response: Response) => void = () => undefined;
    const covers = memoryCache({ [COVER]: image("old") });
    const work: Promise<unknown>[] = [];
    const response = await setup(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
      { covers },
    ).cover(coverRequest(), (w) => work.push(w));
    expect(await response.text()).toBe("old");
    respond(image("new"));
    await Promise.all(work);
    expect(await covers.entries.get(COVER)?.text()).toBe("new");
  });

  it("serves no cached copy while the denial record can't be read", async () => {
    const covers = memoryCache({ [COVER]: image("stored") });
    const unreadable = denialEnv({ isDenied: () => Promise.reject(new Error("unreadable")) });
    const offlineAnswer = await setup(offline, { covers }, memoryLocks(), unreadable).cover(
      coverRequest(),
      () => undefined,
    );
    expect(offlineAnswer.type).toBe("error");
    const failed = await setup(
      () => Promise.resolve(new Response("", { status: 502 })),
      { covers },
      memoryLocks(),
      unreadable,
    ).cover(coverRequest(), () => undefined);
    expect(failed.status).toBe(502);
  });

  it("keeps a denial it couldn't write in memory, tells the pages at once, and writes it later", async () => {
    vi.useFakeTimers();
    const record = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(true);
    const announce = vi.fn();
    const covers = memoryCache({ [COVER]: image("stored") });
    let answer: () => Promise<Response> = () => Promise.resolve(forbidden());
    const { cover } = setup(
      () => answer(),
      { covers },
      memoryLocks(),
      denialEnv({ record, announce, retryMs: 1_000 }),
    );
    const work: Promise<unknown>[] = [];
    expect((await cover(coverRequest(), (w) => work.push(w))).status).toBe(403);
    await vi.advanceTimersByTimeAsync(0);
    // The pages hear of the denial itself before any write has succeeded.
    expect(announce).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    // The record still reads "allowed", but the worker's own memory refuses the cached copy.
    answer = offline;
    expect((await cover(coverRequest(), (w) => work.push(w))).status).toBe(403);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(work);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("refuses a cached copy when the denial is committed while the cache is being read", async () => {
    let denied = false;
    const stored = memoryCache({ [COVER]: image("stored") });
    const covers: CacheLike = {
      ...stored,
      match: async (key) => {
        const hit = await stored.match(key);
        // Another tab records the denial while the cache answers.
        denied = true;
        return hit;
      },
    };
    const response = await setup(
      offline,
      { covers },
      memoryLocks(),
      denialEnv({ isDenied: () => Promise.resolve(denied) }),
    ).cover(coverRequest(), () => undefined);
    expect(response.status).toBe(403);
  });

  it("returns an on-time 403 at once even when its body stalls, and serves no cached copy meanwhile", async () => {
    const stalled = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
      }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
    const covers = memoryCache({ [COVER]: image("stored") });
    let answer: () => Promise<Response> = () => Promise.resolve(stalled);
    const { cover } = setup(() => answer(), { covers });
    const first = await cover(coverRequest(), () => undefined);
    expect(first.status).toBe(403);
    // Whether that 403 is the owner denial isn't known yet, so a cached copy isn't served.
    answer = offline;
    const second = await cover(coverRequest(), () => undefined);
    expect(second.type).toBe("error");
  });
});

describe("the worker's denial state", () => {
  const offline = () => Promise.reject(new TypeError("offline"));
  const stalled403 = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
      }),
      { status: 403, headers: { "content-type": "application/json" } },
    );

  it("refuses cached covers once it hears a page's observation, while that page's write is pending", async () => {
    const record = vi.fn<(observation: string) => Promise<boolean>>(() => new Promise(() => undefined));
    const announce = vi.fn();
    const { cover, heard } = setup(
      offline,
      { covers: memoryCache({ [COVER]: image("stored") }) },
      memoryLocks(),
      denialEnv({ record, announce }),
    );
    void heard("page:1");
    expect((await cover(coverRequest(), () => undefined)).status).toBe(403);
    // Written by the worker too, but not sent back to the pages.
    expect(record).toHaveBeenCalledWith("page:1");
    expect(announce).not.toHaveBeenCalled();
  });

  it("holds cached covers back after a 403 it couldn't classify, until a later request gets a fresh cover", async () => {
    const covers = memoryCache({ [COVER]: image("stored") });
    let answer: () => Promise<Response> = () => Promise.resolve(stalled403());
    const { cover } = setup(() => answer(), { covers });
    const work: Promise<unknown>[] = [];
    expect((await cover(coverRequest(), (w) => work.push(w))).status).toBe(403);
    // Classification gives up at the deadline (50 ms here), so the worker doesn't stay "classifying".
    await Promise.all(work);
    answer = offline;
    expect((await cover(coverRequest(), () => undefined)).type).toBe("error");
    // The server sends a fresh cover to a request sent afterwards: the account is accepted again.
    answer = () => Promise.resolve(image("fresh"));
    expect(await (await cover(coverRequest(), (w) => work.push(w))).text()).toBe("fresh");
    await Promise.all(work);
    answer = offline;
    expect(await (await cover(coverRequest(), () => undefined)).text()).toBe("fresh");
  });

  it("treats a 403 whose body can't be read as unresolved", async () => {
    const broken = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError("connection dropped"));
        },
      }),
      { status: 403 },
    );
    let answer: () => Promise<Response> = () => Promise.resolve(broken);
    const { cover } = setup(() => answer(), { covers: memoryCache({ [COVER]: image("stored") }) });
    const work: Promise<unknown>[] = [];
    await cover(coverRequest(), (w) => work.push(w));
    await Promise.all(work);
    answer = offline;
    expect((await cover(coverRequest(), () => undefined)).type).toBe("error");
  });
});

describe("a worker that stops and starts again", () => {
  const offline = () => Promise.reject(new TypeError("offline"));
  const stalled403 = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
      }),
      { status: 403, headers: { "content-type": "application/json" } },
    );

  /** One database, one covers cache and one clock, shared by every run of the worker made with `run`. */
  function lifetimes() {
    const factory = new IDBFactory();
    const db = new OfflineDb(() => openDatabase(factory, "worker"));
    const covers = memoryCache({ [COVER]: image("stored") });
    let time = 0;
    const now = () => (time += 1);
    const run = (fetch: HandlerEnv["fetch"], record?: (observation: string) => Promise<boolean>) =>
      setup(
        fetch,
        { covers },
        memoryLocks(),
        denialEnv({
          isDenied: async () => (await db.getDenial()).denied,
          record: record ?? (async (observation) => (await db.recordDenial(observation)).advanced),
        }),
        {
          now,
          unresolved: {
            get: () => db.getUnresolved(),
            mark: (at) => db.markUnresolved(at),
            clear: (startedAt) => db.clearUnresolved(startedAt),
          },
        },
      );
    return { db, run };
  }

  it("refuses cached covers on a page's observation sent to it directly, while its write is pending", async () => {
    const { run } = lifetimes();
    // The worker that was asleep is started by the page's message; its write of the observation stalls.
    const woken = run(offline, () => new Promise(() => undefined));
    const kept: Promise<unknown>[] = [];
    expect(woken.message({ type: DENIAL_MESSAGE, observation: "page:1" }, (w) => kept.push(w))).toBe(true);
    expect(kept).toHaveLength(1);
    expect((await woken.cover(coverRequest(), () => undefined)).status).toBe(403);
    // Other messages are left to the worker's other handling.
    expect(woken.message({ type: "SKIP_WAITING" }, () => undefined)).toBe(false);
  });

  it("keeps an unresolved 403 across a restart, until a later request gets a fresh cover", async () => {
    const { db, run } = lifetimes();
    const work: Promise<unknown>[] = [];
    expect(
      (await run(() => Promise.resolve(stalled403())).cover(coverRequest(), (w) => work.push(w))).status,
    ).toBe(403);
    await Promise.all(work);
    expect(await db.getUnresolved()).not.toBeNull();
    // A new run of the worker, offline: the record still says allowed, but the mark holds the cover back.
    expect((await run(offline).cover(coverRequest(), () => undefined)).type).toBe("error");
    // A later run gets a fresh cover, which ends the mark; offline afterwards, the cover is served.
    const fresh = run(() => Promise.resolve(image("fresh")));
    expect(await (await fresh.cover(coverRequest(), (w) => work.push(w))).text()).toBe("fresh");
    await Promise.all(work);
    expect(await db.getUnresolved()).toBeNull();
    expect(await (await run(offline).cover(coverRequest(), () => undefined)).text()).toBe("fresh");
  });
});
