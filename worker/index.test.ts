import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { version as APP_VERSION } from "@/package.json";
import { RENEW_SCRIPT, RENEWED_MESSAGE } from "@/shared/renew.ts";
import { resetAccessKeys } from "@/worker/access.ts";
import worker, { type Env } from "@/worker/index.ts";
import { StateStore } from "@/worker/state.ts";
import { testStorage } from "@/worker/test-runtime.ts";

const TEAM = "https://team.example.test";
const AUD = "test-audience";
const OWNER = "owner@example.test";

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

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function token(claims: Record<string, unknown>, kid = "k1"): Promise<string> {
  const head = b64url(JSON.stringify({ alg: "RS256", kid }));
  const body = b64url(JSON.stringify(claims));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
}

const goodClaims = () => ({
  iss: TEAM,
  aud: [AUD],
  type: "app",
  email: OWNER,
  exp: Math.floor(Date.now() / 1000) + 600,
  nbf: Math.floor(Date.now() / 1000) - 10,
});

let s3: (url: string, init?: RequestInit) => Response;

function makeEnv(): Env {
  // The namespace hands out one in-process state object per name, standing in for the RPC stubs.
  const states = new Map<string, StateStore>();
  stateNames = states;
  return {
    ASSETS: { fetch: () => Promise.resolve(new Response("app shell", { status: 200 })) },
    SYNC: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        let state = states.get(name);
        if (!state) states.set(name, (state = new StateStore(testStorage())));
        return state;
      },
    },
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    OWNER_EMAILS: `Alias@example.test, ${OWNER.toUpperCase()}`,
    ACCESS_SERVICE_CLIENT_IDS: `${SERVICE_ID}, other-test-client.access`,
    S3_ACCESS_KEY_ID: "AKIDEXAMPLE",
    S3_SECRET_ACCESS_KEY: "secret",
    S3_BUCKET: "test-bucket",
    S3_REGION: "ap-southeast-1",
  } as unknown as Env;
}

const SERVICE_ID = "agent-tests.access";
/** Service-token claims: the client ID as `common_name`, and an empty email. */
const serviceClaims = (id = SERVICE_ID) => ({ ...goodClaims(), email: "", common_name: id });

let env: Env;
let stateNames: Map<string, StateStore>;
let s3Requests: Request[];

beforeEach(() => {
  resetAccessKeys();
  env = makeEnv();
  s3Requests = [];
  s3 = () => new Response("{}", { status: 200, headers: { etag: '"abc"' } });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${TEAM}/cdn-cgi/access/certs`)
      return Promise.resolve(Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256" }] }));
    s3Requests.push(request);
    return Promise.resolve(s3(request.url, init));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Sends a request to the Worker. Like the app, it names the app version and the owner's scope unless the test
 * sets those headers itself or passes `scope: null` / `version: null` to leave them out.
 */
async function call(
  path: string,
  init: RequestInit & {
    claims?: Record<string, unknown> | null;
    scope?: string | null;
    version?: string | null;
  } = {},
) {
  const headers = new Headers(init.headers);
  if (init.claims !== null) headers.set("cf-access-jwt-assertion", await token(init.claims ?? goodClaims()));
  if (!headers.has("x-sync-scope") && init.scope !== null) headers.set("x-sync-scope", init.scope ?? "owner");
  if (!headers.has("x-client-version") && init.version !== null)
    headers.set("x-client-version", init.version ?? APP_VERSION);
  // Same-origin JSON, as the app sends, unless a test sets its own headers.
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (init.body && !headers.has("origin")) headers.set("origin", "https://reader.example.test");
  const request = new Request(`https://reader.example.test${path}`, {
    ...(init.method ? { method: init.method } : {}),
    // A streamed body needs half-duplex mode in Node's Request.
    ...(init.body ? { body: init.body, ...(typeof init.body === "string" ? {} : { duplex: "half" }) } : {}),
    headers,
  });
  return worker.fetch(request, env);
}

describe("routing", () => {
  it("passes non-API paths to the assets layer", async () => {
    for (const path of ["/", "/some-novel/chapters/1", "/apiary"]) {
      const res = await worker.fetch(new Request(`https://reader.example.test${path}`), env);
      expect(await res.text()).toBe("app shell");
    }
  });

  it("serves the access-denied page without a token", async () => {
    const res = await worker.fetch(new Request("https://reader.example.test/access-denied"), env);
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("This reader is private");
  });

  it("never serves the app under the access-denied path", async () => {
    const res = await worker.fetch(new Request("https://reader.example.test/access-denied/x"), env);
    expect(res.status).toBe(404);
  });

  it("answers unknown API paths with a JSON 404", async () => {
    const res = await call("/api/unknown");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("Android asset links", () => {
  const PACKAGE = "test.example.reader";
  const FP_A = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join(":");
  const FP_B = Array.from({ length: 32 }, () => "AB").join(":");
  const get = (path = "/.well-known/assetlinks.json", method = "GET") =>
    worker.fetch(new Request(`https://reader.example.test${path}`, { method }), env);

  it("answers 404 until the package and fingerprints are set", async () => {
    expect((await get()).status).toBe(404);
    env.ASSETLINKS_PACKAGE = PACKAGE;
    expect((await get()).status).toBe(404);
    env.ASSETLINKS_FINGERPRINTS = "not-a-fingerprint";
    expect((await get()).status).toBe(404);
  });

  it("serves the statement as JSON without a token, with every valid fingerprint upper-cased", async () => {
    env.ASSETLINKS_PACKAGE = PACKAGE;
    env.ASSETLINKS_FINGERPRINTS = ` ${FP_A} , ${FP_B},bad`;
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await res.json()).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: PACKAGE,
          sha256_cert_fingerprints: [FP_A.toUpperCase(), FP_B],
        },
      },
    ]);
    const head = await get(undefined, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect((await get(undefined, "POST")).status).toBe(405);
  });

  it("serves one statement per listed package, skipping invalid and repeated names", async () => {
    env.ASSETLINKS_PACKAGE = ` ${PACKAGE}, test.example.older ,not a package,${PACKAGE}`;
    env.ASSETLINKS_FINGERPRINTS = FP_B;
    const statement = (packageName: string) => ({
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: packageName, sha256_cert_fingerprints: [FP_B] },
    });
    expect(await (await get()).json()).toEqual([statement(PACKAGE), statement("test.example.older")]);
    env.ASSETLINKS_PACKAGE = "not a package, ,";
    expect((await get()).status).toBe(404);
  });

  it("never serves the app or anything else under the path", async () => {
    env.ASSETLINKS_PACKAGE = PACKAGE;
    env.ASSETLINKS_FINGERPRINTS = FP_B;
    for (const path of ["/.well-known/assetlinks.json/x", "/.well-known/assetlinks.json/"]) {
      const res = await get(path);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toBe("app shell");
    }
  });
});

describe("Access check", () => {
  it.each([
    ["no token", null],
    ["wrong audience", { ...goodClaims(), aud: ["other"] }],
    ["wrong issuer", { ...goodClaims(), iss: "https://evil.example.test" }],
    ["expired", { ...goodClaims(), exp: Math.floor(Date.now() / 1000) - 600 }],
    ["not yet valid", { ...goodClaims(), nbf: Math.floor(Date.now() / 1000) + 600 }],
  ])("asks for sign-in again on a request with %s", async (_name, claims) => {
    const res = await call("/api/state", { claims });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthenticated" });
  });

  it("accepts any person the Access policy admitted", async () => {
    const res = await call("/api/me", { claims: { ...goodClaims(), email: "someone@example.test" } });
    expect(res.status).toBe(200);
  });

  it("accepts only the configured service tokens", async () => {
    expect((await call("/api/me", { claims: serviceClaims() })).status).toBe(200);
    const other = await call("/api/me", { claims: serviceClaims("unrelated.access") });
    expect(other.status).toBe(401);
    expect(await other.json()).toEqual({ error: "unauthenticated" });
    env.ACCESS_SERVICE_CLIENT_IDS = undefined;
    expect((await call("/api/me", { claims: serviceClaims() })).status).toBe(401);
  });

  it.each([
    ["no type", { ...goodClaims(), type: undefined }],
    ["an organization token", { ...goodClaims(), type: "org" }],
    ["no subject", { ...goodClaims(), email: "" }],
    ["both an email and a service client ID", { ...goodClaims(), common_name: SERVICE_ID }],
    ["a non-string email", { ...goodClaims(), email: 42 }],
  ])("refuses a token with %s", async (_name, claims) => {
    expect((await call("/api/state", { claims })).status).toBe(401);
  });

  it("answers 503 when the signing keys can't be fetched, so the app retries", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("down", { status: 502 })));
    const res = await call("/api/state");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "access_unavailable" });
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")));
    expect((await call("/api/state")).status).toBe(503);
  });

  it("refuses a token with a tampered payload", async () => {
    const good = await token(goodClaims());
    const [head, , sig] = good.split(".");
    const forged = `${head ?? ""}.${b64url(JSON.stringify({ ...goodClaims(), email: OWNER }))}x.${sig ?? ""}`;
    const res = await worker.fetch(
      new Request("https://reader.example.test/api/state", {
        headers: { "cf-access-jwt-assertion": forged },
      }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it("accepts an owner email case-insensitively", async () => {
    const res = await call("/api/state", { claims: { ...goodClaims(), email: "OWNER@example.test" } });
    expect(res.status).toBe(200);
  });
});

describe("account check", () => {
  it("answers an owner with ok and no caching", async () => {
    const res = await call("/api/me");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true });
  });

  it("refuses tokens without an accepted subject and missing tokens like every API path, and allows only GET and HEAD", async () => {
    expect((await call("/api/me", { claims: serviceClaims("unrelated.access") })).status).toBe(401);
    expect((await call("/api/me", { claims: null })).status).toBe(401);
    expect((await call("/api/me", { method: "POST" })).status).toBe(405);
    expect((await call("/api/me", { method: "HEAD" })).status).toBe(200);
  });
});

describe("content proxy", () => {
  it("signs a request for a valid key and passes the ETag through", async () => {
    const res = await call("/api/content/novels/novel/chapters/001-prologue.en.json", {
      headers: { "if-none-match": '"old"' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"abc"');
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    const upstream = s3Requests[0];
    expect(upstream?.url).toBe(
      "https://test-bucket.s3.ap-southeast-1.amazonaws.com/novels/novel/chapters/001-prologue.en.json",
    );
    expect(upstream?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(upstream?.headers.get("if-none-match")).toBe('"old"');
  });

  it("reports the Access check and S3 durations, and nothing else, in Server-Timing", async () => {
    for (const s3Status of [200, 404]) {
      s3 = () => new Response(s3Status === 200 ? "{}" : "<Error/>", { status: s3Status });
      const res = await call("/api/content/library.json");
      expect(res.headers.get("server-timing")).toMatch(/^access;dur=\d+, s3;dur=\d+$/);
    }
    // Other API answers don't carry it.
    expect((await call("/api/me")).headers.get("server-timing")).toBeNull();
  });

  it("forwards HEAD to S3 as HEAD and answers without a body", async () => {
    const res = await call("/api/content/library.json", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(s3Requests[0]?.method).toBe("HEAD");
    expect(await res.text()).toBe("");
  });

  it("returns 304 when S3 does", async () => {
    s3 = () => new Response(null, { status: 304, headers: { etag: '"abc"' } });
    const res = await call("/api/content/library.json");
    expect(res.status).toBe(304);
  });

  it.each([403, 404])("maps S3 %i to 404", async (status) => {
    s3 = () => new Response("<Error/>", { status });
    expect((await call("/api/content/library.json")).status).toBe(404);
  });

  it("never requests keys outside the content layout", async () => {
    for (const key of [
      "secrets.json",
      "novels/novel/../../x",
      "novels%2F..%2Fx",
      "novels/novel/covers/a.png",
    ]) {
      const res = await call(`/api/content/${key}`);
      expect(res.status).toBe(404);
    }
    expect(s3Requests).toHaveLength(0);
  });
});

describe("sync API", () => {
  const put = (path: string, body: unknown, method = "PUT") =>
    call(path, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const state = async () => (await call("/api/state")).json<Record<string, unknown[]>>();

  it("stores settings, covers, current chapters and read marks", async () => {
    const settings = { lang: "ja", theme: "dark", font: "sans", size: 20, leading: "2" };
    expect(
      (
        await put(
          "/api/state/settings",
          { mutationId: "mutation-01", patch: { lang: "ja", theme: "dark" } },
          "PATCH",
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await put(
          "/api/state/settings",
          { mutationId: "mutation-1b", patch: { font: "sans", size: 20 } },
          "PATCH",
        )
      ).status,
    ).toBe(204);
    expect(
      (await put("/api/state/settings", { mutationId: "mutation-1c", patch: { leading: "2" } }, "PATCH"))
        .status,
    ).toBe(204);
    expect(
      (await put("/api/state/novels/novel/cover", { mutationId: "mutation-02", cover: "vol2" })).status,
    ).toBe(204);
    expect(
      (await put("/api/state/novels/novel/current", { mutationId: "mutation-03", chapter: "011-8" })).status,
    ).toBe(204);
    const read = {
      mutationId: "mutation-04",
      changes: [
        { id: "001-prologue", state: "read" },
        { id: "011-8", state: "unread" },
      ],
    };
    expect((await put("/api/state/novels/novel/read", read, "POST")).status).toBe(204);

    const s = await state();
    expect(s.settings).toMatchObject({ value: settings });
    expect(s.covers).toMatchObject([{ slug: "novel", cover: "vol2" }]);
    expect(s.current).toMatchObject([{ slug: "novel", chapter: "011-8" }]);
    expect(s.read).toMatchObject([
      { slug: "novel", id: "001-prologue", state: "read" },
      { slug: "novel", id: "011-8", state: "unread" },
    ]);
  });

  it("ignores a retried change instead of overwriting a newer one", async () => {
    await put("/api/state/novels/novel/cover", { mutationId: "mutation-a1", cover: "vol1" });
    await put("/api/state/novels/novel/cover", { mutationId: "mutation-b2", cover: "vol2" });
    // The first change arrives again (a retry after a lost reply).
    expect(
      (await put("/api/state/novels/novel/cover", { mutationId: "mutation-a1", cover: "vol1" })).status,
    ).toBe(204);
    expect((await state()).covers).toMatchObject([{ cover: "vol2" }]);
  });

  it.each([
    ["bad JSON", "/api/state/novels/novel/cover", "{", 400],
    [
      "empty settings patch",
      "/api/state/settings",
      JSON.stringify({ mutationId: "mutation-08", patch: {} }),
      422,
    ],
    [
      "invalid body",
      "/api/state/novels/novel/cover",
      JSON.stringify({ mutationId: "x", cover: "vol1" }),
      422,
    ],
    [
      "bad chapter id",
      "/api/state/novels/novel/current",
      JSON.stringify({ mutationId: "mutation-09", chapter: "../x" }),
      422,
    ],
  ])("rejects %s", async (_name, path, body, status) => {
    const res = await call(path, { method: path.endsWith("/settings") ? "PATCH" : "PUT", body });
    expect(res.status).toBe(status);
  });

  it("rejects bodies over the size limit", async () => {
    const res = await call("/api/state/settings", { method: "PATCH", body: "x".repeat(200 * 1024) });
    expect(res.status).toBe(413);
  });

  it("stops reading a streamed body without a length once it passes the limit", async () => {
    let pulls = 0;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const body = new ReadableStream<Uint8Array>({
      // Ends after 20 chunks (1.25 MiB), so a handler that reads the whole body still finishes and fails.
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
        if (pulls === 20) controller.close();
      },
    });
    const res = await call("/api/state/settings", { method: "PATCH", body });
    expect(res.status).toBe(413);
    expect(pulls).toBeLessThan(10);
  });

  it("refuses changes that aren't same-origin JSON", async () => {
    const body = JSON.stringify({ mutationId: "mutation-20", cover: "vol1" });
    const plain = await call("/api/state/novels/novel/cover", {
      method: "PUT",
      body,
      headers: { "content-type": "text/plain", origin: "https://reader.example.test" },
    });
    expect(plain.status).toBe(415);
    const foreign = await call("/api/state/novels/novel/cover", {
      method: "PUT",
      body,
      headers: { "content-type": "application/json", origin: "https://evil.example.test" },
    });
    expect(foreign.status).toBe(403);
    expect((await state()).covers).toEqual([]);
  });

  it("rejects wrong methods and bad slugs", async () => {
    expect((await call("/api/state", { method: "POST", body: "{}" })).status).toBe(405);
    expect((await call("/api/state/novels/novel/read", { method: "PUT", body: "{}" })).status).toBe(405);
    expect(
      (await put("/api/state/novels/Bad_Slug/cover", { mutationId: "mutation-10", cover: "v" })).status,
    ).toBe(404);
  });
});

describe("Android app download routes", () => {
  const BUCKET_URL = "https://test-bucket.s3.ap-southeast-1.amazonaws.com";
  const manifest = {
    version: "1.1.0",
    versionCode: 10100,
    url: "/api/app/android/apk",
    sha256: "ab".repeat(32),
    size: 4,
  };
  /** What the app's updater sends with each APK request. */
  const updater = { "x-library-updater": "1" };
  const serveBucket = (latest: string | null, apk: Uint8Array | null = new Uint8Array([1, 2, 3, 4])) => {
    s3 = (url) => {
      if (url === `${BUCKET_URL}/app/android/latest.json` && latest !== null)
        return new Response(latest, { status: 200 });
      if (url === `${BUCKET_URL}/app/android/Arcanum.apk` && apk !== null)
        return new Response(apk, { status: 200, headers: { "content-length": String(apk.byteLength) } });
      return new Response("<Error/>", { status: 403 });
    };
  };

  it("serves the checked manifest from its fixed key with no caching", async () => {
    serveBucket(JSON.stringify({ ...manifest, notes: "extra fields are dropped" }));
    const res = await call("/api/app/android/latest");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(manifest);
    expect(s3Requests.map((r) => r.url)).toEqual([`${BUCKET_URL}/app/android/latest.json`]);
    expect(s3Requests[0]?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  it("serves the APK as an Android package with its size, and HEAD without a body", async () => {
    serveBucket(null);
    const res = await call("/api/app/android/apk", { headers: updater });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.android.package-archive");
    expect(res.headers.get("content-length")).toBe("4");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    const head = await call("/api/app/android/apk", { method: "HEAD", headers: updater });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("4");
    expect(await head.text()).toBe("");
    expect(s3Requests[1]?.method).toBe("HEAD");
  });

  it("serves the APK to the updater's same-origin fetch, never as an attachment", async () => {
    serveBucket(null);
    const fetchHeaders = {
      ...updater,
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
      "sec-fetch-site": "same-origin",
    };
    for (const method of ["GET", "HEAD"]) {
      const res = await call("/api/app/android/apk", { method, headers: fetchHeaders });
      expect(res.status, method).toBe(200);
      expect(res.headers.get("content-disposition"), method).toBeNull();
    }
    const sameOriginMode = await call("/api/app/android/apk", {
      headers: { ...fetchHeaders, "sec-fetch-mode": "same-origin" },
    });
    expect(new Uint8Array(await sameOriginMode.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(s3Requests).toHaveLength(3);
  });

  it.each([
    [
      "an address-bar visit",
      { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" },
    ],
    [
      "a link",
      { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" },
    ],
    [
      "a download link",
      { "sec-fetch-mode": "navigate", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" },
    ],
    [
      "a frame",
      { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
    ],
    ["an embed", { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "embed", "sec-fetch-site": "same-origin" }],
    [
      "another site's fetch",
      { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site" },
    ],
  ])("refuses %s to the APK before reading the bucket", async (_name, headers) => {
    serveBucket(JSON.stringify(manifest));
    for (const method of ["GET", "HEAD"]) {
      // With the updater's header too, so only the Fetch Metadata check can refuse these.
      const res = await call("/api/app/android/apk", { method, headers: { ...updater, ...headers } });
      expect(res.status).toBe(403);
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      if (method === "GET") expect(await res.json()).toEqual({ error: "fetch_only" });
    }
    // The manifest is plain data and stays readable however it is opened.
    expect((await call("/api/app/android/latest", { headers })).status).toBe(200);
    expect(s3Requests.map((r) => r.url)).toEqual([`${BUCKET_URL}/app/android/latest.json`]);
  });

  it.each([
    ["no Fetch Metadata", {}],
    [
      "a same-origin fetch",
      { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" },
    ],
    ["a navigation", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }],
    ["another header value", { "x-library-updater": "yes" }],
  ])(
    "refuses an APK request without the updater's header (%s) before reading the bucket",
    async (_name, headers) => {
      serveBucket(null);
      for (const method of ["GET", "HEAD"]) {
        const res = await call("/api/app/android/apk", { method, headers });
        expect(res.status, method).toBe(403);
        if (method === "GET") expect(await res.json()).toEqual({ error: "fetch_only" });
      }
      expect(s3Requests).toHaveLength(0);
    },
  );

  it("answers other paths under /api/app with 404 and never asks the bucket", async () => {
    serveBucket(JSON.stringify(manifest));
    for (const path of [
      "/api/app",
      "/api/app/",
      "/api/app/android",
      "/api/app/android/",
      "/api/app/android/latest.json",
      "/api/app/android/Arcanum.apk",
      "/api/app/android/apk/",
      "/api/app/android/apk/x",
      "/api/app/android/%61pk",
      "/api/app/ios/latest",
    ]) {
      const res = await call(path);
      expect(res.status, path).toBe(404);
    }
    expect(s3Requests).toHaveLength(0);
  });

  it("allows only GET and HEAD", async () => {
    serveBucket(JSON.stringify(manifest));
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      expect((await call("/api/app/android/latest", { method })).status).toBe(405);
      expect((await call("/api/app/android/apk", { method })).status).toBe(405);
    }
    expect(s3Requests).toHaveLength(0);
  });

  it("refuses missing tokens and unaccepted service tokens before reading the bucket", async () => {
    serveBucket(JSON.stringify(manifest));
    for (const path of ["/api/app/android/latest", "/api/app/android/apk"]) {
      expect((await call(path, { claims: null })).status).toBe(401);
      expect((await call(path, { claims: serviceClaims("unrelated.access") })).status).toBe(401);
    }
    expect(s3Requests).toHaveLength(0);
  });

  it("answers 404 for a missing object and 502 when S3 refuses the read", async () => {
    serveBucket(null, null);
    expect((await call("/api/app/android/latest")).status).toBe(404);
    expect((await call("/api/app/android/apk", { headers: updater })).status).toBe(404);
    // A 4xx other than 403/404 (aws4fetch retries 5xx answers with backoff).
    s3 = () => new Response("<Error/>", { status: 400 });
    expect((await call("/api/app/android/latest")).status).toBe(502);
    expect((await call("/api/app/android/apk", { headers: updater })).status).toBe(502);
  });

  it.each([
    ["not JSON", "{"],
    ["a different url", JSON.stringify({ ...manifest, url: "https://elsewhere.example.test/app.apk" })],
    ["an upper-case checksum", JSON.stringify({ ...manifest, sha256: "AB".repeat(32) })],
    ["a short checksum", JSON.stringify({ ...manifest, sha256: "ab".repeat(31) })],
    ["a size over 64 MiB", JSON.stringify({ ...manifest, size: 64 * 1024 * 1024 + 1 })],
    ["a zero size", JSON.stringify({ ...manifest, size: 0 })],
    ["a fractional size", JSON.stringify({ ...manifest, size: 1.5 })],
    ["a mismatched versionCode", JSON.stringify({ ...manifest, versionCode: 10000 })],
    ["a patch over 99", JSON.stringify({ ...manifest, version: "1.0.100", versionCode: 10100 })],
    ["a missing field", JSON.stringify({ ...manifest, size: undefined })],
    ["an oversized file", JSON.stringify({ ...manifest, padding: "x".repeat(20_000) })],
  ])("refuses a manifest with %s", async (_name, body) => {
    serveBucket(body);
    const res = await call("/api/app/android/latest");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "invalid_manifest" });
  });
});

describe("sign-in renewal page", () => {
  const ATTEMPT = "attempt-0123456789";

  it("serves the owner a no-store page that posts the attempt to its parent under a hash-only policy", async () => {
    const res = await call(`/api/auth/renew?attempt=${ATTEMPT}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain(`data-attempt="${ATTEMPT}"`);
    const script = /<script>([^<]*)<\/script>/.exec(html)?.[1];
    expect(script).toBe(RENEW_SCRIPT);
    expect(script).toContain(`type: "${RENEWED_MESSAGE}"`);
    expect(script).toContain("location.origin");
    const hash = createHash("sha256")
      .update(script ?? "")
      .digest("base64");
    expect(res.headers.get("content-security-policy")).toBe(
      `default-src 'none'; script-src 'sha256-${hash}'; base-uri 'none'; frame-ancestors 'self'`,
    );
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it("echoes only a valid attempt id", async () => {
    for (const bad of ["", "short", "a".repeat(65), "abcdefgh%22%3E", "abcdefgh<x>", "abc def gh"]) {
      const res = await call(`/api/auth/renew?attempt=${bad}`);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
    }
    expect((await call("/api/auth/renew")).status).toBe(400);
  });

  it("refuses unaccepted service tokens and missing tokens like every API path", async () => {
    const denied = await call(`/api/auth/renew?attempt=${ATTEMPT}`, {
      claims: serviceClaims("unrelated.access"),
    });
    expect(denied.status).toBe(401);
    const missing = await call(`/api/auth/renew?attempt=${ATTEMPT}`, { claims: null });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "unauthenticated" });
  });

  it("allows only GET", async () => {
    for (const method of ["POST", "PUT", "DELETE", "HEAD"])
      expect((await call(`/api/auth/renew?attempt=${ATTEMPT}`, { method })).status).toBe(405);
  });

  it("never reaches the app shell, even under a longer path", async () => {
    const res = await call(`/api/auth/renew/x?attempt=${ATTEMPT}`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toBe("app shell");
  });
});

describe("per-person reading state", () => {
  const SCOPE = "x-sync-scope";
  const person = (email: string) => ({ ...goodClaims(), email });
  const scopeOf = async (claims: Record<string, unknown>) =>
    (await call("/api/me", { claims })).headers.get(SCOPE) ?? "";
  const setCover = (
    claims: Record<string, unknown>,
    cover: string,
    scope: string | null,
    base = "/api/state",
  ) =>
    call(`${base}/novels/some-novel/cover`, {
      method: "PUT",
      claims,
      scope,
      body: JSON.stringify({ mutationId: crypto.randomUUID(), cover }),
      headers: { "content-type": "application/json" },
    });
  const coverOf = async (claims: Record<string, unknown>) => {
    const res = await call("/api/state", { claims, headers: { [SCOPE]: await scopeOf(claims) } });
    const body = await res.json<{ covers: { slug: string; cover: string }[] }>();
    return { scope: res.headers.get(SCOPE), cover: body.covers.find((c) => c.slug === "some-novel")?.cover };
  };

  it("names the scope on /api/me without changing its body", async () => {
    const res = await call("/api/me");
    expect(res.headers.get(SCOPE)).toBe("owner");
    expect(await res.json()).toEqual({ ok: true });
    expect(await scopeOf(person("mira@example.test"))).toMatch(/^p-[0-9a-f]{32}$/);
    expect(await scopeOf(serviceClaims())).toMatch(/^s-[0-9a-f]{32}$/);
  });

  it("keeps both owner emails on the original owner state, and gives others their own", async () => {
    expect((await setCover(goodClaims(), "vol-a", "owner")).status).toBe(204);
    expect(await coverOf(person(" alias@EXAMPLE.test "))).toEqual({ scope: "owner", cover: "vol-a" });
    const mira = await coverOf(person("mira@example.test"));
    expect(mira.cover).toBeUndefined();
    const service = await coverOf(serviceClaims());
    expect(service.cover).toBeUndefined();
    expect(new Set([mira.scope, service.scope, "owner"]).size).toBe(3);
    expect([...stateNames.keys()].sort()).toEqual([
      "owner",
      "person:mira@example.test",
      `service:${SERVICE_ID}`,
    ]);
  });

  it("refuses a change or read for another account, or without a scope, naming the signed-in scope", async () => {
    const mira = person("mira@example.test");
    const scope = await scopeOf(mira);
    for (const asked of ["owner", null]) {
      const refused = await setCover(mira, "vol-b", asked);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "scope_mismatch" });
      expect(refused.headers.get(SCOPE)).toBe(scope);
    }
    expect((await call("/api/state", { claims: mira, headers: { [SCOPE]: "owner" } })).status).toBe(409);
    expect((await call("/api/state", { claims: mira })).status).toBe(409);
    expect((await setCover(goodClaims(), "vol-x", null)).status).toBe(409);
    expect((await coverOf(goodClaims())).cover).toBeUndefined();
    expect((await setCover(mira, "vol-b", scope)).status).toBe(204);
    expect((await coverOf(mira)).cover).toBe("vol-b");
  });

  it("tells apps too old for the state API to update", async () => {
    for (const base of ["/api/sync", "/api/state"]) {
      const old = base === "/api/sync" ? {} : { version: null };
      const read = await call(base, old);
      expect(read.status).toBe(426);
      expect(await read.json()).toEqual({ error: "update_required" });
    }
    expect((await call("/api/sync", { scope: null })).status).toBe(426);
    expect((await setCover(goodClaims(), "vol-c", null, "/api/sync")).status).toBe(426);
    expect((await call("/api/state", { version: "1.8" })).status).toBe(426);
    expect((await coverOf(goodClaims())).cover).toBeUndefined();
  });

  it("refuses versions below MIN_CLIENT_VERSION, capping it at the deployed version", async () => {
    const [major = 0, minor = 0, patch = 0] = APP_VERSION.split(".").map(Number);
    const v = (...parts: number[]) => parts.join(".");
    const older = major > 0 ? v(major - 1, minor, patch) : "0.0.0";
    env.MIN_CLIENT_VERSION = APP_VERSION;
    expect((await call("/api/state", { version: older })).status).toBe(426);
    expect((await call("/api/state")).status).toBe(200);
    expect((await call("/api/state", { version: v(major, minor, patch + 1) })).status).toBe(200);
    // Set above this deployment's own version: the current app is still served, older ones aren't.
    env.MIN_CLIENT_VERSION = v(major + 1, 0, 0);
    expect((await call("/api/state")).status).toBe(200);
    expect((await call("/api/state", { version: older })).status).toBe(426);
    // A malformed minimum applies none.
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    env.MIN_CLIENT_VERSION = "soon";
    expect((await call("/api/state", { version: "0.0.1" })).status).toBe(200);
  });
});

describe("positions API", () => {
  const SCOPE = "x-sync-scope";
  const event = (over: Record<string, unknown> = {}) => ({
    chapter: "011-8",
    position: { lang: "en", contentRev: "r1", section: "body", block: 3, key: "k3x9a01mq2" },
    savedAt: Date.now() - 1000,
    eventId: "event-0001",
    ...over,
  });
  const put = (body: unknown, init: Parameters<typeof call>[1] = {}) =>
    call("/api/positions/some-novel", {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      ...init,
    });
  const slot = async (init: Parameters<typeof call>[1] = {}) => {
    const res = await call("/api/positions/some-novel", init);
    expect(res.status).toBe(200);
    return (await res.json<{ winner: unknown }>()).winner;
  };

  it("answers an empty slot with a null winner", async () => {
    const res = await call("/api/positions/some-novel");
    expect(res.status).toBe(200);
    expect(res.headers.get(SCOPE)).toBe("owner");
    expect(await res.json()).toEqual({ winner: null });
  });

  it("keeps one slot per novel: the higher event wins whatever its chapter", async () => {
    const first = event();
    expect(await (await put(first)).json()).toEqual({
      eventId: "event-0001",
      result: "accepted",
      winner: first,
    });
    const later = event({
      chapter: "012-9",
      position: { top: true },
      savedAt: first.savedAt + 10,
      eventId: "event-0002",
    });
    expect(await (await put(later)).json()).toMatchObject({ result: "accepted", winner: later });
    const older = event({ savedAt: first.savedAt - 10, eventId: "event-0003" });
    expect(await (await put(older)).json()).toEqual({
      eventId: "event-0003",
      result: "superseded",
      winner: later,
    });
    expect(await slot()).toEqual(later);
    // Another novel's slot is separate.
    expect(await (await call("/api/positions/other-novel")).json()).toEqual({ winner: null });
  });

  it("lets a finish win a tie on time, and recognises a retry of the winner", async () => {
    const save = event();
    await put(save);
    const finish = event({ position: null, eventId: "event-0000" });
    expect(await (await put(finish)).json()).toMatchObject({ result: "accepted", winner: finish });
    expect(await (await put(finish)).json()).toMatchObject({ result: "duplicate", winner: finish });
    // A retry of the replaced save loses again instead of coming back.
    expect(await (await put(save)).json()).toMatchObject({ result: "superseded", winner: finish });
    expect(await slot()).toEqual(finish);
  });

  it("refuses an event dated more than five minutes ahead, with the server time", async () => {
    const stored = event();
    await put(stored);
    const before = Date.now();
    const ahead = event({ savedAt: before + 6 * 60 * 1000, eventId: "event-0009" });
    const answer = await (await put(ahead)).json<{ result: string; serverTime: number; winner: unknown }>();
    expect(answer).toMatchObject({ eventId: "event-0009", result: "clock", winner: stored });
    expect(answer.serverTime).toBeGreaterThanOrEqual(before);
    expect(await slot()).toEqual(stored);
    // Within the allowance it is accepted.
    const near = event({ savedAt: Date.now() + 60 * 1000, eventId: "event-0010" });
    expect(await (await put(near)).json()).toMatchObject({ result: "accepted" });
  });

  it("validates events and requests like the state API", async () => {
    expect((await put(event({ eventId: "short" }))).status).toBe(422);
    expect((await put(event({ position: { lang: "en", section: "body", block: -1 } }))).status).toBe(422);
    expect((await put({ ...event(), extra: 1 })).status).toBe(422);
    // The largest event the field limits allow fits the size bound.
    const largest = event({
      chapter: "a".repeat(64),
      position: {
        lang: "en",
        contentRev: "r".repeat(128),
        section: "afterword",
        block: 1999,
        part: 1999,
        key: "k".repeat(32),
      },
      eventId: "e".repeat(64),
    });
    expect((await put(largest)).status).toBe(200);
    expect((await put(event(), { headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await call("/api/positions/some-novel", { method: "POST", body: "{}" })).status).toBe(405);
    expect((await call("/api/positions/Bad_Slug")).status).toBe(404);
    expect((await call("/api/positions")).status).toBe(404);
    expect((await call("/api/positions/some-novel/extra")).status).toBe(404);
  });

  it("applies the account checks: scope and app version", async () => {
    const wrong = await call("/api/positions/some-novel", { scope: "p-0123" });
    expect(wrong.status).toBe(409);
    expect(wrong.headers.get(SCOPE)).toBe("owner");
    expect((await put(event(), { scope: null })).status).toBe(409);
    expect((await call("/api/positions/some-novel", { version: "1.8" })).status).toBe(426);
    expect((await call("/api/positions/some-novel", { claims: null })).status).toBe(401);
  });

  it("keeps each account's slots apart and leaves the reading state untouched", async () => {
    await call("/api/state/novels/some-novel/current", {
      method: "PUT",
      body: JSON.stringify({ mutationId: "mutation-cur1", chapter: "001-prologue" }),
    });
    await put(event());
    const mira = { ...goodClaims(), email: "mira@example.test" };
    const miraScope = (await call("/api/me", { claims: mira })).headers.get(SCOPE) ?? "";
    expect(await slot({ claims: mira, scope: miraScope })).toBeNull();
    const state = await (await call("/api/state")).json<{ current: unknown[] }>();
    expect(state.current).toMatchObject([{ slug: "some-novel", chapter: "001-prologue" }]);
  });
});
