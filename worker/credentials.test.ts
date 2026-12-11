import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_UPDATER_HEADER, APP_UPDATER_VALUE } from "@/shared/appUpdate.ts";
import {
  base64UrlEncode,
  importChannelKey,
  parseSignRequest,
  verifyRequestMac,
  type SignRequest,
} from "@/shared/signerChannel.ts";
import { buildSigner } from "@/scripts/build-signer.ts";
import { resetAccessKeys } from "@/worker/access.ts";
import {
  FORCED_REFRESH_MIN_AGE_MS,
  REFRESH_MARGIN_MS,
  SIGNER_TIMEOUT_MS,
  readCredentials,
  resetCredentialsCache,
} from "@/worker/credentials.ts";
import worker, { type Env } from "@/worker/index.ts";
import { StateStore } from "@/worker/state.ts";
import { testStorage } from "@/worker/test-runtime.ts";

const TEAM = "https://team.example.test";
const AUD = "test-audience";
const OWNER = "owner@example.test";
const SIGNER = "https://signer.example.test/";
const BUCKET_ORIGIN = "https://test-bucket.s3.ap-southeast-1.amazonaws.com";
const CHANNEL_KEY = base64UrlEncode(new Uint8Array(32).fill(5));
const MANIFEST = {
  version: "1.1.0",
  versionCode: 10100,
  url: "/api/app/android/apk",
  sha256: "a".repeat(64),
  size: 4,
};

let privateKey: CryptoKey;
let publicJwk: JsonWebKey;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  privateKey = pair.privateKey;
  publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
});

const b64 = (text: string) => base64UrlEncode(new TextEncoder().encode(text));

async function token(extra: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const body = b64(
    JSON.stringify({ iss: TEAM, aud: [AUD], email: OWNER, exp: now + 600, nbf: now - 10, ...extra }),
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  const state = new StateStore(testStorage());
  return {
    ASSETS: { fetch: () => Promise.resolve(new Response("app shell")) },
    SYNC: { idFromName: () => "owner", get: () => state },
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    OWNER_EMAILS: OWNER,
    S3_ACCESS_KEY_ID: "AKIDEXAMPLE",
    S3_SECRET_ACCESS_KEY: "secret",
    S3_BUCKET: "test-bucket",
    S3_REGION: "ap-southeast-1",
    CONTENT_SOURCE: "signer",
    SIGNER_URL: SIGNER,
    SIGNER_KEY_ID: "k1",
    SIGNER_KEY: CHANNEL_KEY,
    ...overrides,
  } as unknown as Env;
}

/** Answers a signer call. */
type SignerStub = (request: SignRequest) => Response | Promise<Response>;
/** Answers a request to the bucket origin. */
type BucketStub = (request: Request) => Response | Promise<Response>;

let env: Env;
let signerCalls: SignRequest[];
let bucketCalls: Request[];
let signer: SignerStub;
let bucket: BucketStub;
let serial: number;

/** Access key ID for the `n`th issued set, so each request shows which set signed it. */
const accessKeyFor = (n: number) => `ASIATEST${String(n).padStart(8, "0")}`;

/** Credentials answer expiring `lifetime` seconds from now (on the faked or real clock). */
function issued(lifetime = 900, overrides: Record<string, unknown> = {}) {
  serial++;
  return {
    accessKeyId: accessKeyFor(serial),
    secretAccessKey: `secret-${String(serial)}`,
    sessionToken: `session-token-${String(serial)}`,
    expiresAt: Math.floor(Date.now() / 1000) + lifetime,
    bucket: "test-bucket",
    region: "ap-southeast-1",
    ...overrides,
  };
}

const defaultSigner: SignerStub = async (request) => {
  const key = await importChannelKey(CHANNEL_KEY, "verify");
  if (!key || !(await verifyRequestMac(request, key)))
    return Response.json({ error: "channel" }, { status: 401 });
  return Response.json(issued());
};

function routeFetch(signerHandler: (request: Request) => Promise<Response>) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${TEAM}/cdn-cgi/access/certs`)
      return Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256" }] });
    if (request.url === SIGNER) return signerHandler(request);
    if (request.url.startsWith(`${BUCKET_ORIGIN}/`)) {
      bucketCalls.push(request);
      return bucket(request);
    }
    throw new Error(`unexpected fetch ${request.url}`);
  });
}

beforeEach(() => {
  resetAccessKeys();
  resetCredentialsCache();
  env = makeEnv();
  signerCalls = [];
  bucketCalls = [];
  serial = 0;
  signer = defaultSigner;
  bucket = () => new Response('{"ok":1}', { status: 200, headers: { etag: '"e1"', "content-length": "8" } });
  routeFetch(async (request) => {
    const body = parseSignRequest(await request.json(), Date.now());
    if (!body) return Response.json({ error: "channel" }, { status: 401 });
    signerCalls.push(body);
    return signer(body);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function call(
  pathname: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    auth?: boolean;
    claims?: Record<string, unknown>;
  } = {},
) {
  const headers = new Headers(init.headers);
  if (init.auth !== false) headers.set("cf-access-jwt-assertion", await token(init.claims));
  return worker.fetch(
    new Request(`https://reader.example.test${pathname}`, { method: init.method ?? "GET", headers }),
    env,
  );
}

/** The access key ID in an S3 request's SigV4 authorization header. */
const signedWith = (r: Request | undefined) =>
  /Credential=([A-Z0-9]+)\//.exec(r?.headers.get("authorization") ?? "")?.[1];

const apkHeaders = {
  [APP_UPDATER_HEADER]: APP_UPDATER_VALUE,
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};

/** Fakes only `Date`, at a whole second, so expiry arithmetic is exact. */
function fakeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 11, 11, 4, 0, 0));
}
const advance = (ms: number) => {
  vi.setSystemTime(Date.now() + ms);
};

describe("signer mode", () => {
  it("signs every object with one credential set and its session token", async () => {
    for (const key of ["library.json", "novels/a-b/novel.json", "novels/a-b/chapters/1.en.json"]) {
      const res = await call(`/api/content/${key}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"ok":1}');
    }
    expect(signerCalls).toHaveLength(1);
    expect(signerCalls[0]).toMatchObject({ v: 2, kind: "creds", keyId: "k1" });
    for (const r of bucketCalls) {
      expect(signedWith(r)).toBe(accessKeyFor(1));
      expect(r.headers.get("x-amz-security-token")).toBe("session-token-1");
      expect(r.headers.get("authorization")).toContain("x-amz-security-token");
    }
  });

  it("reports the Access check, credential and S3 steps in Server-Timing", async () => {
    const first = await call("/api/content/library.json");
    expect(first.headers.get("server-timing")).toMatch(/^access;dur=\d+, cred;dur=\d+, s3;dur=\d+$/);
    expect(await first.text()).toBe('{"ok":1}');
  });

  it("sends the session token on HEAD and on a conditional GET answered with 304", async () => {
    bucket = (r) =>
      r.headers.get("if-none-match") === '"e1"'
        ? new Response(null, { status: 304, headers: { etag: '"e1"' } })
        : new Response(null, { status: 200, headers: { etag: '"e1"' } });
    expect((await call("/api/content/library.json", { method: "HEAD" })).status).toBe(200);
    const res = await call("/api/content/library.json", { headers: { "if-none-match": '"e1"' } });
    expect(res.status).toBe(304);
    expect(bucketCalls.map((r) => r.method)).toEqual(["HEAD", "GET"]);
    for (const r of bucketCalls) expect(r.headers.get("x-amz-security-token")).toBe("session-token-1");
  });

  it("renews credentials once they have five minutes or less left", async () => {
    fakeClock();
    await call("/api/content/library.json");
    advance(900_000 - REFRESH_MARGIN_MS - 1000);
    await call("/api/content/library.json");
    expect(signerCalls).toHaveLength(1);
    advance(1000);
    await call("/api/content/library.json");
    expect(signerCalls).toHaveLength(2);
    expect(signedWith(bucketCalls.at(-1))).toBe(accessKeyFor(2));
  });

  it("accepts expiries from six minutes to the lifetime plus the channel skew, in seconds only", async () => {
    fakeClock();
    const now = () => Math.floor(Date.now() / 1000);
    const cases: [Record<string, unknown>, number][] = [
      [{ expiresAt: now() + 359 }, 503],
      [{ expiresAt: now() + 360 }, 200],
      [{ expiresAt: now() + 961 }, 200],
      [{ expiresAt: now() + 962 }, 503],
      [{ expiresAt: (now() + 900) * 1000 }, 503],
      [{ expiresAt: now() + 900.5 }, 503],
    ];
    for (const [overrides, status] of cases) {
      resetCredentialsCache();
      signer = () => Response.json(issued(900, overrides));
      expect((await call("/api/content/library.json")).status).toBe(status);
    }
  });

  it("refuses malformed credentials without contacting S3", async () => {
    for (const overrides of [
      { accessKeyId: "lowercase-key-id-1" },
      { accessKeyId: "SHORT" },
      { secretAccessKey: "" },
      { sessionToken: "" },
      { sessionToken: null },
      { bucket: "Bad.Bucket" },
      { region: "ap/southeast" },
    ]) {
      resetCredentialsCache();
      signer = () => Response.json(issued(900, overrides));
      expect((await call("/api/content/library.json")).status).toBe(503);
    }
    resetCredentialsCache();
    signer = () => Response.json(null);
    expect((await call("/api/content/library.json")).status).toBe(503);
    expect(bucketCalls).toHaveLength(0);
  });

  it("never uses cached credentials for a request without a valid token", async () => {
    await call("/api/content/library.json");
    const res = await call("/api/content/library.json", { auth: false });
    expect(res.status).toBe(401);
    expect(bucketCalls).toHaveLength(1);
  });

  describe("shared signer calls", () => {
    // These call `readCredentials` directly: it joins a running call synchronously, so a waiter started while
    // the gated call is pending is known to have joined it, whatever the timing of the Access checks.
    const config = { url: SIGNER, keyId: "k1", key: CHANNEL_KEY };
    const assertion = "header.payload.signature";
    let release: () => void;
    beforeEach(() => {
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      signer = async (request) => {
        await gate;
        return defaultSigner(request);
      };
    });

    it("share one call between concurrent requests on a cold isolate", async () => {
      const first = readCredentials(config, assertion);
      await vi.waitFor(() => {
        expect(signerCalls).toHaveLength(1);
      });
      const others = [readCredentials(config, assertion), readCredentials(config, assertion)];
      release();
      const results = await Promise.all([first, ...others]);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(signerCalls).toHaveLength(1);
    });

    it("don't repeat a shared call that failed", async () => {
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      signer = async () => {
        await gate;
        return Response.json({ error: "unavailable" }, { status: 503 });
      };
      const first = readCredentials(config, assertion);
      await vi.waitFor(() => {
        expect(signerCalls).toHaveLength(1);
      });
      const other = readCredentials(config, assertion);
      release();
      expect((await Promise.all([first, other])).map((r) => r.ok)).toEqual([false, false]);
      expect(signerCalls).toHaveLength(1);
    });

    /**
     * Fakes timers and the clock. The first `hangs` signer calls never answer, the rest go to `after`. Returns
     * `reached(n)`, which resolves once the `n`th call has reached the signer, so tests wait for a call to
     * start without advancing fake time.
     */
    function stalledSigner(hangs: number, after: SignerStub = defaultSigner) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(Date.UTC(2026, 11, 11, 4, 0, 0));
      let left = hangs;
      let calls = 0;
      const waiters: { n: number; resolve: () => void }[] = [];
      signer = async (request) => {
        calls++;
        for (const w of waiters) if (w.n <= calls) w.resolve();
        if (left > 0) {
          left--;
          // Stands in for a call whose originating request was cancelled: it never answers.
          return new Promise<Response>(() => undefined);
        }
        return after(request);
      };
      return (n: number) =>
        calls >= n
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              waiters.push({ n, resolve });
            });
    }

    it("replace a call that never settles, and later renewals don't wait on it", async () => {
      const reached = stalledSigner(1);
      void readCredentials(config, assertion);
      await reached(1);
      const waiting = readCredentials(config, assertion);
      await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
      expect((await waiting).ok).toBe(true);
      expect(signerCalls).toHaveLength(2);

      // The next renewal starts at once (no timer is advanced) and is shared again.
      vi.setSystemTime(Date.now() + 900_000 - REFRESH_MARGIN_MS);
      const renewals = await Promise.all([
        readCredentials(config, assertion),
        readCredentials(config, assertion),
      ]);
      expect(renewals.every((r) => r.ok)).toBe(true);
      expect(signerCalls).toHaveLength(3);
    });

    it("give every waiter on a dead call the same replacement, however late it joined", async () => {
      const reached = stalledSigner(1);
      void readCredentials(config, assertion);
      await reached(1);
      const early = readCredentials(config, assertion);
      await vi.advanceTimersByTimeAsync(3000);
      const late = readCredentials(config, assertion);
      await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS - 3000);
      const results = await Promise.all([early, late]);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(signerCalls).toHaveLength(2);
    });

    for (const [outcome, after, ok] of [
      ["succeeds", defaultSigner, true],
      ["fails", () => Response.json({ error: "unavailable" }, { status: 503 }), false],
    ] as const) {
      it(`give a dead call's waiters the successor a new request started, after it ${outcome}`, async () => {
        const reached = stalledSigner(1, after);
        void readCredentials(config, assertion);
        await reached(1);
        const waiting = readCredentials(config, assertion);
        // The clock passes the deadline without firing the waiter's timer, so a new request notices first.
        vi.setSystemTime(Date.now() + SIGNER_TIMEOUT_MS);
        expect((await readCredentials(config, assertion)).ok).toBe(ok);
        expect(signerCalls).toHaveLength(2);
        // The successor has finished; the waiter now wakes and must reuse it, not start a third call.
        await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
        expect((await waiting).ok).toBe(ok);
        expect(signerCalls).toHaveLength(2);
      });
    }

    it("never send a request whose deadline passed while it was being signed", async () => {
      stalledSigner(0);
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      const signSpy = vi
        .spyOn(crypto.subtle, "sign")
        .mockImplementation((...args: Parameters<typeof sign>) => {
          vi.setSystemTime(Date.now() + SIGNER_TIMEOUT_MS);
          return sign(...args);
        });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      // Wraps the routed stub so any network attempt, valid body or not, is counted.
      const routed = globalThis.fetch;
      const network = vi.fn(routed);
      vi.stubGlobal("fetch", network);
      expect((await readCredentials(config, assertion)).ok).toBe(false);
      // Signing completed, and the request was dropped by the deadline check rather than a signing failure.
      expect(signSpy).toHaveBeenCalledTimes(1);
      expect(errors).toHaveBeenCalledWith("Signer: request failed", "TimeoutError");
      expect(network).not.toHaveBeenCalled();
      expect(signerCalls).toHaveLength(0);
    });

    it("let a request after a dead replacement start a fresh call without waiting", async () => {
      const reached = stalledSigner(2);
      void readCredentials(config, assertion);
      await reached(1);
      const waiting = readCredentials(config, assertion);
      await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
      await reached(2);
      await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
      expect((await waiting).ok).toBe(false);
      // No timer is advanced from here: a request joining the dead replacement would never finish.
      expect((await readCredentials(config, assertion)).ok).toBe(true);
      expect(signerCalls).toHaveLength(3);
    });
  });

  describe("after S3 refuses a request (403)", () => {
    beforeEach(() => {
      bucket = (r) =>
        new URL(r.url).pathname.includes("missing")
          ? new Response("denied", { status: 403 })
          : new Response("{}", { status: 200 });
    });

    it("treats refusals with young credentials as not found, without asking the signer", async () => {
      fakeClock();
      for (const method of ["GET", "HEAD", "GET", "HEAD"]) {
        expect((await call("/api/content/novels/missing/novel.json", { method })).status).toBe(404);
        expect((await call("/api/content/library.json", { method })).status).toBe(200);
      }
      expect(signerCalls).toHaveLength(1);
    });

    it("replaces older credentials once, then treats further refusals as not found", async () => {
      fakeClock();
      await call("/api/content/library.json");
      advance(FORCED_REFRESH_MIN_AGE_MS);
      expect((await call("/api/content/novels/missing/novel.json")).status).toBe(404);
      expect(signerCalls).toHaveLength(2);
      // Retried with the new set.
      expect(bucketCalls.slice(-2).map(signedWith)).toEqual([accessKeyFor(1), accessKeyFor(2)]);
      for (const method of ["GET", "HEAD", "GET"])
        expect((await call("/api/content/novels/missing/novel.json", { method })).status).toBe(404);
      expect(signerCalls).toHaveLength(2);
      advance(FORCED_REFRESH_MIN_AGE_MS);
      expect((await call("/api/content/novels/missing/novel.json")).status).toBe(404);
      expect(signerCalls).toHaveLength(3);
    });

    it("serves a request that S3 refused with expired credentials, using the new set", async () => {
      fakeClock();
      await call("/api/content/library.json");
      advance(FORCED_REFRESH_MIN_AGE_MS);
      bucket = (r) =>
        signedWith(r) === accessKeyFor(1)
          ? new Response("expired", { status: 403 })
          : new Response('{"fresh":1}', { status: 200 });
      const res = await call("/api/content/library.json");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"fresh":1}');
    });

    it("lets concurrent refusals of the same credentials cause one signer call, and keeps serving meanwhile", async () => {
      fakeClock();
      await call("/api/content/library.json");
      advance(FORCED_REFRESH_MIN_AGE_MS);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      signer = async (request) => {
        await gate;
        return defaultSigner(request);
      };
      const refusals = Promise.all([
        call("/api/content/novels/missing/novel.json"),
        call("/api/content/novels/missing/novel.json", { method: "HEAD" }),
        call("/api/content/novels/missing2/novel.json"),
      ]);
      await vi.waitFor(() => {
        expect(signerCalls).toHaveLength(2);
      });
      // The old set still serves other requests while the refresh is pending.
      const during = await call("/api/content/library.json");
      expect(during.status).toBe(200);
      expect(signedWith(bucketCalls.at(-1))).toBe(accessKeyFor(1));
      release();
      expect((await refusals).map((r) => r.status)).toEqual([404, 404, 404]);
      expect(signerCalls).toHaveLength(2);
    });

    it("answers 503 when the forced refresh fails, and keeps the old set for other requests", async () => {
      fakeClock();
      await call("/api/content/library.json");
      advance(FORCED_REFRESH_MIN_AGE_MS);
      signer = () => Response.json({ error: "unavailable" }, { status: 503 });
      expect((await call("/api/content/novels/missing/novel.json")).status).toBe(503);
      expect((await call("/api/content/novels/missing/novel.json")).status).toBe(404);
      expect((await call("/api/content/library.json")).status).toBe(200);
      expect(signerCalls).toHaveLength(2);
    });

    it("never replaces credentials with an answer that expires earlier", async () => {
      fakeClock();
      await call("/api/content/library.json");
      advance(FORCED_REFRESH_MIN_AGE_MS);
      // A refresh answer expiring before the cached set (e.g. a delayed, older issuance) is not stored.
      signer = () => Response.json(issued(900 - FORCED_REFRESH_MIN_AGE_MS / 1000 - 30));
      expect((await call("/api/content/novels/missing/novel.json")).status).toBe(404);
      expect((await call("/api/content/library.json")).status).toBe(200);
      expect(signedWith(bucketCalls.at(-1))).toBe(accessKeyFor(1));
    });
  });

  it("answers 503, never 404 or 403, when the signer fails", async () => {
    for (const answer of [
      () => Response.json({ error: "channel" }, { status: 401 }),
      () => Response.json({ error: "unavailable" }, { status: 503 }),
      () => Response.json({ error: "forbidden" }, { status: 403 }),
      () => new Response("rate exceeded", { status: 429 }),
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ]) {
      resetCredentialsCache();
      signer = answer;
      const res = await call("/api/content/library.json");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "upstream_unavailable" });
    }
    expect(bucketCalls).toHaveLength(0);
  });

  it("refuses malformed claims the signer would refuse, with a cold or a warm cache", async () => {
    for (const claims of [{ nbf: null }, { aud: [AUD, 7] }]) {
      resetCredentialsCache();
      signerCalls = [];
      expect((await call("/api/content/library.json", { claims })).status).toBe(401);
      expect((await call("/api/content/library.json")).status).toBe(200);
      expect((await call("/api/content/library.json", { claims })).status).toBe(401);
      expect(signerCalls).toHaveLength(1);
    }
  });

  it("never serves cached credentials to an assertion longer than the signer accepts", async () => {
    expect((await call("/api/content/library.json")).status).toBe(200);
    const long = await call("/api/content/library.json", { claims: { pad: "x".repeat(12 * 1024) } });
    expect(long.status).toBe(503);
    expect(bucketCalls).toHaveLength(1);
  });

  it("logs only known signer error codes, and never credentials", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    signer = () => Response.json({ error: "eyJsecret-fragment" }, { status: 401 });
    expect((await call("/api/content/library.json")).status).toBe(503);
    signer = () => Response.json({ error: "channel" }, { status: 401 });
    expect((await call("/api/content/library.json")).status).toBe(503);
    signer = () => Response.json(issued(900, { bucket: "Bad.Bucket" }));
    expect((await call("/api/content/library.json")).status).toBe(503);
    const logged = errors.mock.calls.map((c) => c.join(" "));
    expect(logged).toEqual([
      "Signer: HTTP 401 unknown",
      "Signer: HTTP 401 channel",
      "Signer: malformed answer",
    ]);
    const all = JSON.stringify([errors.mock.calls, logs.mock.calls]);
    expect(all).not.toContain("secret-");
    expect(all).not.toContain("session-token-");
  });

  it("doesn't reuse cached credentials once the channel key changes under the same key ID", async () => {
    expect((await call("/api/content/library.json")).status).toBe(200);
    env = makeEnv({ SIGNER_KEY: base64UrlEncode(new Uint8Array(32).fill(6)) });
    expect((await call("/api/content/library.json")).status).toBe(503);
    expect(bucketCalls).toHaveLength(1);
  });

  it("sends one S3 request per attempt when S3 fails, without automatic retries", async () => {
    bucket = () => new Response("slow down", { status: 503 });
    expect((await call("/api/content/library.json")).status).toBe(502);
    expect(bucketCalls).toHaveLength(1);
  });

  it("answers 502 when S3 can't be reached, and never follows a redirect", async () => {
    bucket = () => {
      throw new TypeError("network");
    };
    expect((await call("/api/content/library.json")).status).toBe(502);
    bucketCalls = [];
    bucket = () =>
      new Response(null, { status: 307, headers: { location: `${BUCKET_ORIGIN}/elsewhere.json` } });
    expect((await call("/api/content/library.json")).status).toBe(502);
    expect(bucketCalls).toHaveLength(1);
    expect(bucketCalls[0]?.redirect).toBe("manual");
  });

  it("is a configuration error without signer settings or with an unknown mode", async () => {
    for (const overrides of [{ SIGNER_URL: undefined }, { SIGNER_KEY: "short" }, { CONTENT_SOURCE: "s3" }]) {
      resetCredentialsCache();
      env = makeEnv(overrides as Partial<Env>);
      const res = await call("/api/content/library.json");
      expect([500, 503]).toContain(res.status);
    }
    for (const mode of ["bogus", "signer-url"]) {
      env = makeEnv({ CONTENT_SOURCE: mode });
      expect((await call("/api/content/library.json")).status).toBe(500);
    }
  });
});

describe("signer mode, Android routes", () => {
  it("reads the manifest with GET even for a HEAD, and rejects invalid or oversized manifests", async () => {
    bucket = () => Response.json(MANIFEST);
    const head = await call("/api/app/android/latest", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(bucketCalls.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
      ["GET", "/app/android/latest.json"],
    ]);
    expect(bucketCalls[0]?.headers.get("x-amz-security-token")).toBe("session-token-1");

    for (const body of ["not json", JSON.stringify({ ...MANIFEST, sha256: "x" }), "x".repeat(17 * 1024)]) {
      bucket = () => new Response(body);
      expect((await call("/api/app/android/latest", { method: "HEAD" })).status).toBe(502);
    }
  });

  it("refuses an APK request without the updater header before reading S3", async () => {
    bucket = () => new Response("apk!", { status: 200, headers: { "content-length": "4" } });
    expect((await call("/api/app/android/apk", { headers: apkHeaders })).status).toBe(200);
    const denied = await call("/api/app/android/apk", { headers: { "sec-fetch-mode": "navigate" } });
    expect(denied.status).toBe(403);
    expect(bucketCalls).toHaveLength(1);
  });

  it("sends no Range or conditional headers for the APK and accepts only 200", async () => {
    bucket = () => new Response("pa", { status: 206 });
    const res = await call("/api/app/android/apk", {
      headers: { ...apkHeaders, range: "bytes=0-1", "if-none-match": '"x"' },
    });
    expect(res.status).toBe(502);
    expect(bucketCalls).toHaveLength(1);
    expect(bucketCalls[0]?.headers.get("range")).toBeNull();
    expect(bucketCalls[0]?.headers.get("if-none-match")).toBeNull();
  });

  it("signs the APK GET and HEAD with the session token", async () => {
    bucket = (r) => new Response(r.method === "HEAD" ? null : "apk!", { headers: { "content-length": "4" } });
    expect((await call("/api/app/android/apk", { headers: apkHeaders })).status).toBe(200);
    const head = await call("/api/app/android/apk", { method: "HEAD", headers: apkHeaders });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("4");
    expect(bucketCalls.map((r) => r.method)).toEqual(["GET", "HEAD"]);
    for (const r of bucketCalls) expect(r.headers.get("x-amz-security-token")).toBe("session-token-1");
  });
});

describe("key mode", () => {
  it("refuses a token whose signature isn't strict base64url, as the signer does", async () => {
    env = makeEnv({ CONTENT_SOURCE: "key" });
    const headers = new Headers({ "cf-access-jwt-assertion": `${await token()}=` });
    const res = await worker.fetch(
      new Request("https://reader.example.test/api/content/library.json", { headers }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it("stays the default when CONTENT_SOURCE is unset, signing with the key and no session token", async () => {
    env = makeEnv({ CONTENT_SOURCE: undefined } as unknown as Partial<Env>);
    const res = await call("/api/content/library.json");
    expect(res.status).toBe(200);
    expect(signerCalls).toHaveLength(0);
    expect(signedWith(bucketCalls[0])).toBe("AKIDEXAMPLE");
    expect(bucketCalls[0]?.headers.get("x-amz-security-token")).toBeNull();
  });
});

describe("contract with the bundled signer", () => {
  let dir: string;
  let sts: Server;
  let stsRequests: URLSearchParams[];
  /** When set, the stand-in STS reads the request but never answers. */
  let stsHangs = false;
  /** For each withheld request, how long (ms) the client kept its connection open. */
  let stsHeldFor: Promise<number>[] = [];
  let handler: (
    event: unknown,
  ) => Promise<{ statusCode: number; headers: Record<string, string>; body: string }>;

  /** A minimal STS: answers AssumeRole in the query protocol's XML, as AWS does. */
  function startSts(): Promise<string> {
    sts = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        const params = new URLSearchParams(body);
        stsRequests.push(params);
        if (stsHangs) {
          const received = performance.now();
          stsHeldFor.push(
            new Promise((resolve) => {
              req.socket.once("close", () => {
                resolve(performance.now() - received);
              });
            }),
          );
          return;
        }
        const expiration = new Date(
          Date.now() + Number(params.get("DurationSeconds") ?? "0") * 1000,
        ).toISOString();
        res.writeHead(200, { "content-type": "text/xml" });
        res.end(
          `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult>` +
            `<Credentials><AccessKeyId>ASIASTSCONTRACT01</AccessKeyId><SecretAccessKey>sts-secret</SecretAccessKey>` +
            `<SessionToken>sts-session-token</SessionToken><Expiration>${expiration}</Expiration></Credentials>` +
            `<AssumedRoleUser><AssumedRoleId>AROATEST:novel-reader-signer</AssumedRoleId>` +
            `<Arn>arn:aws:sts::000000000000:assumed-role/test-origin-read/novel-reader-signer</Arn></AssumedRoleUser>` +
            `</AssumeRoleResult><ResponseMetadata><RequestId>r1</RequestId></ResponseMetadata></AssumeRoleResponse>`,
        );
      });
    });
    return new Promise((resolve) => {
      sts.listen(0, "127.0.0.1", () => {
        resolve(`http://127.0.0.1:${String((sts.address() as AddressInfo).port)}`);
      });
    });
  }

  beforeAll(async () => {
    stsRequests = [];
    dir = mkdtempSync(path.join(tmpdir(), "signer-bundle-"));
    const bundle = await buildSigner(path.join(dir, "index.mjs"));
    // The Lambda environment the bundle reads its role credentials, Region, parameter and role from; STS is
    // pointed at the local stand-in through the SDK's standard endpoint override.
    vi.stubEnv("AWS_ACCESS_KEY_ID", "ASIACONTRACT");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "contract-secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "contract-session");
    vi.stubEnv("AWS_REGION", "ap-southeast-1");
    vi.stubEnv("SETTINGS_PARAMETER", "/test/signer/settings");
    vi.stubEnv("ORIGIN_ROLE_ARN", "arn:aws:iam::000000000000:role/test-origin-read");
    vi.stubEnv("AWS_ENDPOINT_URL_STS", await startSts());
    ({ handler } = (await import(pathToFileURL(bundle).href)) as { handler: typeof handler });
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    const closed = new Promise((resolve) => sts.close(resolve));
    sts.closeAllConnections();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    const settings = {
      teamOrigin: TEAM,
      accessAud: AUD,
      ownerEmails: [OWNER],
      bucket: "test-bucket",
      channelKeys: { k1: CHANNEL_KEY },
    };
    // The Worker's signer calls go to the bundled handler as Function URL events; its own SSM and Access-key
    // fetches are answered here too.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === "https://ssm.ap-southeast-1.amazonaws.com/")
        return Response.json({ Parameter: { Type: "SecureString", Value: JSON.stringify(settings) } });
      if (request.url === `${TEAM}/cdn-cgi/access/certs`)
        return Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256" }] });
      if (request.url === SIGNER) {
        const result = await handler({
          body: await request.text(),
          isBase64Encoded: false,
          requestContext: { http: { method: request.method } },
        });
        signerCalls.push(JSON.parse(result.body) as SignRequest);
        return new Response(result.body, { status: result.statusCode, headers: result.headers });
      }
      if (request.url.startsWith(`${BUCKET_ORIGIN}/`)) {
        bucketCalls.push(request);
        return bucket(request);
      }
      throw new Error(`unexpected fetch ${request.url}`);
    });
  });

  it("issues credentials through STS that the Worker signs S3 requests with", async () => {
    bucket = () => Response.json(MANIFEST);
    const res = await call("/api/app/android/latest", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(bucketCalls.map((r) => r.method)).toEqual(["GET"]);
    expect(signedWith(bucketCalls[0])).toBe("ASIASTSCONTRACT01");
    expect(bucketCalls[0]?.headers.get("x-amz-security-token")).toBe("sts-session-token");

    const assume = stsRequests.at(-1);
    expect(assume?.get("Action")).toBe("AssumeRole");
    expect(assume?.get("RoleArn")).toBe("arn:aws:iam::000000000000:role/test-origin-read");
    expect(assume?.get("RoleSessionName")).toBe("novel-reader-signer");
    expect(assume?.get("DurationSeconds")).toBe("900");
    expect(JSON.parse(assume?.get("Policy") ?? "{}")).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: "s3:GetObject",
          Resource: [
            "arn:aws:s3:::test-bucket/library.json",
            "arn:aws:s3:::test-bucket/novels/*/novel.json",
            "arn:aws:s3:::test-bucket/novels/*/chapters/*",
            "arn:aws:s3:::test-bucket/novels/*/covers/*",
            "arn:aws:s3:::test-bucket/app/android/latest.json",
            "arn:aws:s3:::test-bucket/app/android/Arcanum.apk",
            "arn:aws:s3:::test-bucket/app/android/Library.apk",
          ],
        },
      ],
    });
  });

  it("answers 503 within the STS time limit when STS doesn't answer, after one attempt", async () => {
    resetCredentialsCache();
    stsHangs = true;
    stsHeldFor = [];
    const before = stsRequests.length;
    try {
      const res = await call("/api/content/library.json");
      expect(res.status).toBe(503);
      expect(signerCalls.at(-1)).toEqual({ error: "unavailable" });
      expect(stsRequests.length - before).toBe(1);
      // Measured at the stand-in, from receiving the request to the client closing the connection, so
      // signing and Access checks don't count. STS is limited to 2 seconds; the margin covers socket teardown.
      const [held] = await Promise.all(stsHeldFor);
      expect(held).toBeLessThan(3000);
    } finally {
      stsHangs = false;
    }
  }, 15_000);

  it("agrees on the MAC: a wrong Worker key is refused by the bundle as a channel error", async () => {
    resetCredentialsCache();
    env = makeEnv({ SIGNER_KEY: base64UrlEncode(new Uint8Array(32).fill(6)) });
    const res = await call("/api/content/library.json");
    expect(res.status).toBe(503);
    expect(signerCalls.at(-1)).toEqual({ error: "channel" });
  });
});
