import { mkdtempSync, rmSync } from "node:fs";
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
import worker, { type Env } from "@/worker/index.ts";
import { resetSignerCache } from "@/worker/signer.ts";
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

/** Answers a signer call: the default stub checks the MAC and returns a fake URL naming key, op and a serial. */
type SignerStub = (request: SignRequest) => Response | Promise<Response>;
/** Answers a request to the bucket origin. */
type BucketStub = (request: Request) => Response | Promise<Response>;

let env: Env;
let signerCalls: SignRequest[];
let bucketCalls: Request[];
let signer: SignerStub;
let bucket: BucketStub;
let serial: number;

const defaultSigner: SignerStub = async (request) => {
  const key = await importChannelKey(CHANNEL_KEY, "verify");
  if (!key || !(await verifyRequestMac(request, key)))
    return Response.json({ error: "channel" }, { status: 401 });
  serial++;
  return Response.json({
    url: `${BUCKET_ORIGIN}/${request.key}?op=${request.op}&n=${String(serial)}`,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  });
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
  resetSignerCache();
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

const apkHeaders = {
  [APP_UPDATER_HEADER]: APP_UPDATER_VALUE,
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};

describe("signer mode", () => {
  it("serves content through a presigned URL and reuses it while it is fresh", async () => {
    const first = await call("/api/content/library.json");
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('{"ok":1}');
    await call("/api/content/library.json");
    expect(signerCalls).toHaveLength(1);
    expect(signerCalls[0]).toMatchObject({ keyId: "k1", op: "GET", key: "library.json" });
    expect(bucketCalls.map((r) => new URL(r.url).searchParams.get("n"))).toEqual(["1", "1"]);
    // The presigned URL carries the authorization; the Worker adds no AWS headers of its own.
    expect(bucketCalls[0]?.headers.get("authorization")).toBeNull();
  });

  it("signs HEAD as HEAD for content and caches it separately from GET", async () => {
    await call("/api/content/library.json", { method: "HEAD" });
    await call("/api/content/library.json");
    expect(signerCalls.map((c) => c.op)).toEqual(["HEAD", "GET"]);
    expect(bucketCalls.map((r) => r.method)).toEqual(["HEAD", "GET"]);
  });

  it("drops a cached URL 30 seconds before it expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await call("/api/content/library.json");
      vi.setSystemTime(Date.now() + 29_000);
      await call("/api/content/library.json");
      expect(signerCalls).toHaveLength(1);
      vi.setSystemTime(Date.now() + 2_000);
      await call("/api/content/library.json");
      expect(signerCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never uses a cached URL for a request without a valid token", async () => {
    await call("/api/content/library.json");
    const res = await call("/api/content/library.json", { auth: false });
    expect(res.status).toBe(401);
    expect(bucketCalls).toHaveLength(1);
  });

  it("forwards If-None-Match and passes S3's 304 on", async () => {
    bucket = (r) =>
      r.headers.get("if-none-match") === '"e1"'
        ? new Response(null, { status: 304, headers: { etag: '"e1"' } })
        : new Response("{}", { status: 200 });
    const res = await call("/api/content/library.json", { headers: { "if-none-match": '"e1"' } });
    expect(res.status).toBe(304);
  });

  it("signs again once after S3 refuses a URL, then treats a second refusal as not found", async () => {
    let refusals = 1;
    bucket = () =>
      refusals-- > 0 ? new Response("denied", { status: 403 }) : new Response("{}", { status: 200 });
    expect((await call("/api/content/library.json")).status).toBe(200);
    expect(signerCalls).toHaveLength(2);

    resetSignerCache();
    signerCalls = [];
    bucket = () => new Response("denied", { status: 403 });
    const missing = await call("/api/content/novels/a/novel.json");
    expect(missing.status).toBe(404);
    expect(signerCalls).toHaveLength(2);
  });

  it("answers 503, never 404 or 403, when the signer fails", async () => {
    for (const answer of [
      () => Response.json({ error: "channel" }, { status: 401 }),
      () => Response.json({ error: "unavailable" }, { status: 503 }),
      () => Response.json({ error: "forbidden" }, { status: 403 }),
      () => new Response("rate exceeded", { status: 429 }),
      () => Response.json({ url: "http://insecure.example.test/", expiresAt: 1 }),
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ]) {
      resetSignerCache();
      signer = answer;
      const res = await call("/api/content/library.json");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "upstream_unavailable" });
    }
    expect(bucketCalls).toHaveLength(0);
  });

  it("refuses malformed claims the signer would refuse, with a cold or a warm cache", async () => {
    for (const claims of [{ nbf: null }, { aud: [AUD, 7] }]) {
      resetSignerCache();
      signerCalls = [];
      expect((await call("/api/content/library.json", { claims })).status).toBe(401);
      expect((await call("/api/content/library.json")).status).toBe(200);
      expect((await call("/api/content/library.json", { claims })).status).toBe(401);
      expect(signerCalls).toHaveLength(1);
    }
  });

  it("answers 503 without contacting S3 for a null, expired or overlong signer answer", async () => {
    for (const answer of [
      null,
      { url: `${BUCKET_ORIGIN}/library.json`, expiresAt: Math.floor(Date.now() / 1000) - 1 },
      { url: `${BUCKET_ORIGIN}/library.json`, expiresAt: Math.floor(Date.now() / 1000) + 3600 },
      { url: "not a url", expiresAt: Math.floor(Date.now() / 1000) + 60 },
    ]) {
      resetSignerCache();
      signer = () => Response.json(answer);
      expect((await call("/api/content/library.json")).status).toBe(503);
    }
    expect(bucketCalls).toHaveLength(0);
  });

  it("accepts a URL from a signer whose clock runs ahead within the channel's window", async () => {
    signer = (request) =>
      Response.json({
        url: `${BUCKET_ORIGIN}/${request.key}?skewed=1`,
        expiresAt: Math.floor(Date.now() / 1000) + 110,
      });
    expect((await call("/api/content/library.json")).status).toBe(200);
  });

  it("never serves a cached URL to an assertion longer than the signer accepts", async () => {
    expect((await call("/api/content/library.json")).status).toBe(200);
    const long = await call("/api/content/library.json", { claims: { pad: "x".repeat(12 * 1024) } });
    expect(long.status).toBe(503);
    expect(bucketCalls).toHaveLength(1);
  });

  it("refuses a token whose header decodes to null", async () => {
    const headers = new Headers({ "cf-access-jwt-assertion": `${b64("null")}.${b64("{}")}.AAAA` });
    const res = await worker.fetch(
      new Request("https://reader.example.test/api/content/library.json", { headers }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it("logs only known signer error codes", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    signer = () => Response.json({ error: "eyJsecret-fragment" }, { status: 401 });
    expect((await call("/api/content/library.json")).status).toBe(503);
    signer = () => Response.json({ error: "channel" }, { status: 401 });
    resetSignerCache();
    expect((await call("/api/content/library.json")).status).toBe(503);
    const logged = errors.mock.calls.map((c) => c.join(" "));
    expect(logged).toEqual(["Signer: HTTP 401 unknown", "Signer: HTTP 401 channel"]);
  });

  it("doesn't reuse cached URLs once the channel key changes under the same key ID", async () => {
    expect((await call("/api/content/library.json")).status).toBe(200);
    env = makeEnv({ SIGNER_KEY: base64UrlEncode(new Uint8Array(32).fill(6)) });
    expect((await call("/api/content/library.json")).status).toBe(503);
    expect(bucketCalls).toHaveLength(1);
  });

  it("answers a channel failure from a wrong key with a generic 503", async () => {
    env = makeEnv({ SIGNER_KEY: base64UrlEncode(new Uint8Array(32).fill(6)) });
    const res = await call("/api/content/library.json");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "upstream_unavailable" });
  });

  it("answers 502 when S3 can't be reached, and refuses redirects", async () => {
    bucket = () => {
      throw new TypeError("network");
    };
    expect((await call("/api/content/library.json")).status).toBe(502);
    resetSignerCache();
    bucket = () =>
      new Response(null, { status: 307, headers: { location: "https://elsewhere.example.test/" } });
    expect((await call("/api/content/library.json")).status).toBe(502);
  });

  it("is a configuration error without signer settings or with an unknown mode", async () => {
    for (const overrides of [{ SIGNER_URL: undefined }, { SIGNER_KEY: "short" }, { CONTENT_SOURCE: "s3" }]) {
      resetSignerCache();
      env = makeEnv(overrides as Partial<Env>);
      const res = await call("/api/content/library.json");
      expect([500, 503]).toContain(res.status);
    }
    env = makeEnv({ CONTENT_SOURCE: "bogus" });
    expect((await call("/api/content/library.json")).status).toBe(500);
  });
});

describe("signer mode, Android routes", () => {
  it("reads the manifest with GET even for a HEAD, and rejects invalid or oversized manifests", async () => {
    bucket = () => Response.json(MANIFEST);
    const head = await call("/api/app/android/latest", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(signerCalls.map((c) => [c.key, c.op])).toEqual([["app/android/latest.json", "GET"]]);
    expect(bucketCalls.map((r) => r.method)).toEqual(["GET"]);

    for (const body of ["not json", JSON.stringify({ ...MANIFEST, sha256: "x" }), "x".repeat(17 * 1024)]) {
      resetSignerCache();
      bucket = () => new Response(body);
      expect((await call("/api/app/android/latest", { method: "HEAD" })).status).toBe(502);
    }
  });

  it("refuses an APK request without the updater header before signing, even with a warm cache", async () => {
    bucket = () => new Response("apk!", { status: 200, headers: { "content-length": "4" } });
    expect((await call("/api/app/android/apk", { headers: apkHeaders })).status).toBe(200);
    const denied = await call("/api/app/android/apk", { headers: { "sec-fetch-mode": "navigate" } });
    expect(denied.status).toBe(403);
    expect(signerCalls).toHaveLength(1);
    expect(bucketCalls).toHaveLength(1);
  });

  it("sends no Range or conditional headers for the APK and accepts only 200", async () => {
    bucket = (r) => {
      expect(r.headers.get("range")).toBeNull();
      expect(r.headers.get("if-none-match")).toBeNull();
      return new Response("pa", { status: 206 });
    };
    const res = await call("/api/app/android/apk", {
      headers: { ...apkHeaders, range: "bytes=0-1", "if-none-match": '"x"' },
    });
    expect(res.status).toBe(502);
  });

  it("signs the APK HEAD as HEAD", async () => {
    bucket = () => new Response(null, { status: 200, headers: { "content-length": "4" } });
    const res = await call("/api/app/android/apk", { method: "HEAD", headers: apkHeaders });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("4");
    expect(signerCalls.map((c) => c.op)).toEqual(["HEAD"]);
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

  it("stays the default when CONTENT_SOURCE is unset", async () => {
    env = makeEnv({ CONTENT_SOURCE: undefined } as unknown as Partial<Env>);
    const res = await call("/api/content/library.json");
    expect(res.status).toBe(200);
    expect(signerCalls).toHaveLength(0);
    expect(bucketCalls[0]?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
  });
});

describe("contract with the bundled signer", () => {
  let dir: string;
  let handler: (
    event: unknown,
  ) => Promise<{ statusCode: number; headers: Record<string, string>; body: string }>;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "signer-bundle-"));
    const bundle = await buildSigner(path.join(dir, "index.mjs"));
    // The Lambda environment the bundle reads its role credentials, Region and parameter name from.
    vi.stubEnv("AWS_ACCESS_KEY_ID", "ASIACONTRACT");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "contract-secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "contract-session");
    vi.stubEnv("AWS_REGION", "ap-southeast-1");
    vi.stubEnv("SETTINGS_PARAMETER", "/test/signer/settings");
    ({ handler } = (await import(pathToFileURL(bundle).href)) as { handler: typeof handler });
  }, 60_000);

  afterAll(() => {
    vi.unstubAllEnvs();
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
    const ssmFetch = (request: Request) =>
      request.url === "https://ssm.ap-southeast-1.amazonaws.com/"
        ? Response.json({ Parameter: { Type: "SecureString", Value: JSON.stringify(settings) } })
        : null;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const ssm = ssmFetch(request);
      if (ssm) return ssm;
      if (request.url === `${TEAM}/cdn-cgi/access/certs`)
        return Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256" }] });
      if (request.url === SIGNER) {
        const result = await handler({
          body: await request.text(),
          isBase64Encoded: false,
          requestContext: { http: { method: request.method } },
        });
        const body = JSON.parse(result.body) as SignRequest;
        signerCalls.push(body);
        return new Response(result.body, { status: result.statusCode, headers: result.headers });
      }
      if (request.url.startsWith(`${BUCKET_ORIGIN}/`)) {
        bucketCalls.push(request);
        return bucket(request);
      }
      throw new Error(`unexpected fetch ${request.url}`);
    });
  });

  const signedParams = (r: Request | undefined) => {
    const url = new URL(r?.url ?? "");
    return {
      path: url.pathname,
      expires: url.searchParams.get("X-Amz-Expires"),
      credential: url.searchParams.get("X-Amz-Credential")?.split("/")[0],
      token: url.searchParams.get("X-Amz-Security-Token"),
    };
  };

  it("turns a manifest HEAD into a presigned S3 GET", async () => {
    bucket = () => Response.json(MANIFEST);
    const res = await call("/api/app/android/latest", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(bucketCalls.map((r) => r.method)).toEqual(["GET"]);
    expect(signedParams(bucketCalls[0])).toEqual({
      path: "/app/android/latest.json",
      expires: "60",
      credential: "ASIACONTRACT",
      token: "contract-session",
    });
  });

  it("signs the APK for GET and HEAD and rejects a 206", async () => {
    bucket = (r) => new Response(r.method === "HEAD" ? null : "apk!", { headers: { "content-length": "4" } });
    expect((await call("/api/app/android/apk", { headers: apkHeaders })).status).toBe(200);
    expect((await call("/api/app/android/apk", { method: "HEAD", headers: apkHeaders })).status).toBe(200);
    expect(bucketCalls.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
      ["GET", "/app/android/Library.apk"],
      ["HEAD", "/app/android/Library.apk"],
    ]);
    resetSignerCache();
    bucket = () => new Response("pa", { status: 206 });
    expect((await call("/api/app/android/apk", { headers: apkHeaders })).status).toBe(502);
  });

  it("agrees on the MAC: a wrong Worker key is refused by the bundle as a channel error", async () => {
    env = makeEnv({ SIGNER_KEY: base64UrlEncode(new Uint8Array(32).fill(6)) });
    const res = await call("/api/content/library.json");
    expect(res.status).toBe(503);
    expect(signerCalls.at(-1)).toEqual({ error: "channel" });
  });
});
