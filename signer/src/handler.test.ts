import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessJwtVerifier } from "arcanum-accounts/access";
import { base64UrlEncode, importChannelKey, signRequest } from "@/shared/signerChannel.ts";
import type { AssumeRole } from "@/signer/src/credentials.ts";
import { BUDGET_MS, handle, type FunctionUrlEvent, type SignerDeps } from "@/signer/src/handler.ts";
import {
  SETTINGS_TTL_MS,
  SettingsCache,
  ssmSettingsReader,
  type AwsEnvironment,
  type SignerSettings,
} from "@/signer/src/settings.ts";

const TEAM = "https://team.example.test";
const AUD = "test-audience";
const OWNER = "owner@example.test";
const KEY_A = base64UrlEncode(new Uint8Array(32).fill(7));
const KEY_B = base64UrlEncode(new Uint8Array(32).fill(9));
const ROLE = "arn:aws:iam::000000000000:role/test-origin-read";
// Recognisable dummy values: tests check none of them reach the logs.
const ISSUED = {
  accessKeyId: "ASIAISSUEDDUMMYKEY01",
  secretAccessKey: "issued-secret-DUMMY",
  sessionToken: "issued-session-token-DUMMY",
};
const AWS: AwsEnvironment = {
  accessKeyId: "ASIAEXAMPLE",
  secretAccessKey: "secret",
  sessionToken: "session-token",
  region: "ap-southeast-1",
};

let privateKey: CryptoKey;
let publicJwk: JsonWebKey;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  privateKey = pair.privateKey;
  publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
});

const b64 = (text: string) => base64UrlEncode(new TextEncoder().encode(text));

async function token(claims: Record<string, unknown>, kid = "k1", alg = "RS256"): Promise<string> {
  const head = b64(JSON.stringify({ alg, kid }));
  const body = b64(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

let clock: number;
const nowSeconds = () => Math.floor(clock / 1000);
const goodClaims = (): Record<string, unknown> => ({
  iss: TEAM,
  aud: [AUD],
  type: "app",
  email: OWNER,
  exp: nowSeconds() + 600,
  nbf: nowSeconds() - 10,
});

let settings: SignerSettings;
let readSettings: ReturnType<typeof vi.fn<() => Promise<SignerSettings>>>;
let certs: ReturnType<typeof vi.fn<() => Promise<Response>>>;
let logs: Record<string, unknown>[];
let assumeRole: ReturnType<typeof vi.fn<AssumeRole>>;
let deps: SignerDeps;

beforeEach(() => {
  clock = Date.UTC(2026, 11, 11, 4, 0, 0);
  settings = {
    teamOrigin: `${TEAM}/`,
    accessAud: AUD,
    ownerEmails: [" Owner@Example.test "],
    bucket: "test-bucket",
    channelKeys: { ka: KEY_A },
  };
  readSettings = vi.fn(() => Promise.resolve(structuredClone(settings)));
  certs = vi.fn(() => Promise.resolve(Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256" }] })));
  logs = [];
  assumeRole = vi.fn<AssumeRole>(() => Promise.resolve({ ...ISSUED, expiration: new Date(clock + 900_000) }));
  deps = {
    settings: new SettingsCache(readSettings, () => clock),
    verifier: new AccessJwtVerifier(
      (input) => {
        expect(input).toBe(`${TEAM}/cdn-cgi/access/certs`);
        return certs();
      },
      () => clock,
    ),
    aws: AWS,
    roleArn: ROLE,
    assumeRole,
    now: () => clock,
    log: (entry) => logs.push(entry),
  };
});

async function event(
  options: {
    keyId?: string;
    secret?: string;
    assertion?: string;
    at?: number;
  } = {},
): Promise<FunctionUrlEvent> {
  const secret = await importChannelKey(options.secret ?? KEY_A, "sign");
  if (!secret) throw new Error("bad test key");
  const body = await signRequest(
    options.keyId ?? "ka",
    secret,
    options.assertion ?? (await token(goodClaims())),
    options.at ?? clock,
  );
  return { body: JSON.stringify(body), requestContext: { http: { method: "POST" } } };
}

async function call(e: FunctionUrlEvent) {
  const result = await handle(e, deps);
  return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, unknown>, result };
}

describe("issuing", () => {
  it("returns 15-minute credentials for the bucket, from one AssumeRole with the session policy", async () => {
    const { status, body, result } = await call(await event());
    expect(status).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(body).toEqual({
      ...ISSUED,
      expiresAt: nowSeconds() + 900,
      bucket: "test-bucket",
      region: "ap-southeast-1",
    });
    expect(assumeRole).toHaveBeenCalledTimes(1);
    const [aws, request] = assumeRole.mock.calls[0] ?? [];
    expect(aws).toEqual(AWS);
    expect(request?.roleArn).toBe(ROLE);
    expect(request?.timeoutMs).toBe(BUDGET_MS);
    expect(JSON.parse(request?.policy ?? "")).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: "s3:GetObject",
          // Written out, not derived from the code's list, so a widened list fails here.
          Resource: [
            "arn:aws:s3:::test-bucket/library.json",
            "arn:aws:s3:::test-bucket/novels/*/novel.json",
            "arn:aws:s3:::test-bucket/novels/*/chapters/*",
            "arn:aws:s3:::test-bucket/novels/*/covers/*",
            "arn:aws:s3:::test-bucket/app/android/latest.json",
            "arn:aws:s3:::test-bucket/app/android/Arcanum.apk",
          ],
        },
      ],
    });
    expect(logs).toEqual([
      {
        outcome: "issued",
        status: 200,
        ms: 0,
        kind: "person",
        settingsMs: 0,
        macMs: 0,
        accessMs: 0,
        stsMs: 0,
      },
    ]);
  });

  it("is also reachable with a base64-encoded body", async () => {
    const e = await event();
    const { status } = await call({
      ...e,
      body: Buffer.from(e.body ?? "").toString("base64"),
      isBase64Encoded: true,
    });
    expect(status).toBe(200);
  });

  it("answers 503 when STS fails, and never logs credentials, the assertion or settings", async () => {
    assumeRole.mockRejectedValueOnce(new Error(`denied for ${ISSUED.secretAccessKey}`));
    const failed = await call(await event());
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: "unavailable" });
    await call(await event());
    await call(await event({ keyId: "zz" }));
    const text = JSON.stringify(logs);
    for (const secret of [
      "eyJ",
      ISSUED.accessKeyId,
      ISSUED.secretAccessKey,
      ISSUED.sessionToken,
      KEY_A,
      OWNER,
      ROLE,
    ])
      expect(text).not.toContain(secret);
    expect(JSON.stringify(failed.body)).not.toContain(ISSUED.secretAccessKey);
  });

  it("answers 503 without a role ARN, before STS", async () => {
    deps.roleArn = null;
    const { status, body } = await call(await event());
    expect(status).toBe(503);
    expect(body).toEqual({ error: "unavailable" });
    expect(assumeRole).not.toHaveBeenCalled();
  });

  it("gives STS only what is left of the time budget, and skips it when too little is left", async () => {
    // Each settings read takes 2 seconds of the budget.
    readSettings.mockImplementation(() => {
      clock += 2000;
      return Promise.resolve(structuredClone(settings));
    });
    await call(await event());
    expect(assumeRole.mock.calls[0]?.[1].timeoutMs).toBe(BUDGET_MS - 2000);

    readSettings.mockImplementation(() => {
      clock += BUDGET_MS - 100;
      return Promise.resolve(structuredClone(settings));
    });
    clock += SETTINGS_TTL_MS;
    const late = await call(await event({ at: clock }));
    expect(late.status).toBe(503);
    expect(assumeRole).toHaveBeenCalledTimes(1);
    expect(logs.at(-1)?.outcome).toBe("budget_spent");
  });
});

describe("channel", () => {
  it("answers 405 to anything but POST", async () => {
    const e = await event();
    expect((await call({ ...e, requestContext: { http: { method: "GET" } } })).status).toBe(405);
  });

  it("answers a generic channel error for every channel failure", async () => {
    const cases: FunctionUrlEvent[] = [
      await event({ keyId: "unknown" }),
      await event({ secret: KEY_B }),
      await event({ at: clock - 61_000 }),
      await event({ at: clock + 6_000 }),
      { body: "not json", requestContext: { http: { method: "POST" } } },
      { body: "x".repeat(17 * 1024), requestContext: { http: { method: "POST" } } },
      { requestContext: { http: { method: "POST" } } },
    ];
    const tampered = await event();
    const parsed = JSON.parse(tampered.body ?? "{}") as Record<string, unknown>;
    cases.push({ ...tampered, body: JSON.stringify({ ...parsed, ts: Number(parsed.ts) - 1 }) });
    cases.push({ ...tampered, body: JSON.stringify({ ...parsed, key: "library.json", op: "GET" }) });
    for (const e of cases) {
      const { status, body } = await call(e);
      expect(status).toBe(401);
      expect(body).toEqual({ error: "channel" });
    }
  });

  it("rejects stale, malformed and v1 requests before reading settings or calling STS", async () => {
    await call(await event({ at: clock - 120_000 }));
    const v1 = {
      keyId: "ka",
      op: "GET",
      key: "library.json",
      ts: nowSeconds(),
      assertion: await token(goodClaims()),
      mac: "x",
    };
    const { status, body } = await call({
      body: JSON.stringify(v1),
      requestContext: { http: { method: "POST" } },
    });
    expect(status).toBe(401);
    expect(body).toEqual({ error: "channel" });
    expect(readSettings).not.toHaveBeenCalled();
    expect(assumeRole).not.toHaveBeenCalled();
  });

  it("accepts both keys during a rotation and only the new one after it", async () => {
    settings.channelKeys = { ka: KEY_A, kb: KEY_B };
    expect((await call(await event({ keyId: "ka" }))).status).toBe(200);
    expect((await call(await event({ keyId: "kb", secret: KEY_B }))).status).toBe(200);

    // Retirement: the old key disappears from the parameter and takes effect at the next refresh.
    settings.channelKeys = { kb: KEY_B };
    expect((await call(await event({ keyId: "ka" }))).status).toBe(200);
    clock += SETTINGS_TTL_MS;
    expect((await call(await event({ keyId: "ka" }))).status).toBe(401);
    expect((await call(await event({ keyId: "kb", secret: KEY_B }))).status).toBe(200);

    // Rollback: putting the old key back restores it after the next refresh.
    settings.channelKeys = { ka: KEY_A, kb: KEY_B };
    clock += SETTINGS_TTL_MS;
    expect((await call(await event({ keyId: "ka" }))).status).toBe(200);
  });
});

describe("settings", () => {
  it("are read once and reused for five minutes", async () => {
    await call(await event());
    clock += SETTINGS_TTL_MS - 1;
    await call(await event());
    expect(readSettings).toHaveBeenCalledTimes(1);
    clock += 1;
    await call(await event());
    expect(readSettings).toHaveBeenCalledTimes(2);
  });

  it("answer 503 and keep nothing stale when a refresh fails", async () => {
    expect((await call(await event())).status).toBe(200);
    clock += SETTINGS_TTL_MS;
    readSettings.mockRejectedValueOnce(new Error("throttled"));
    const failed = await call(await event());
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: "unavailable" });
    // The next call reads again rather than using the expired settings.
    expect((await call(await event())).status).toBe(200);
    expect(readSettings).toHaveBeenCalledTimes(3);
  });

  it("answer 503 without execution-role credentials", async () => {
    deps.aws = null;
    expect((await call(await event())).status).toBe(503);
  });
});

describe("assertion", () => {
  const withClaims = async (claims: Record<string, unknown>) =>
    call(await event({ assertion: await token(claims) }));

  it("accepts the audience as a string or an array, and an issuer with a trailing slash", async () => {
    expect((await withClaims({ ...goodClaims(), aud: AUD })).status).toBe(200);
    expect((await withClaims({ ...goodClaims(), aud: ["other", AUD] })).status).toBe(200);
    expect((await withClaims({ ...goodClaims(), iss: `${TEAM}/` })).status).toBe(200);
  });

  it("honours 60 seconds of leeway on exp and nbf", async () => {
    expect((await withClaims({ ...goodClaims(), exp: nowSeconds() - 59 })).status).toBe(200);
    expect((await withClaims({ ...goodClaims(), exp: nowSeconds() - 61 })).status).toBe(401);
    expect((await withClaims({ ...goodClaims(), nbf: nowSeconds() + 59 })).status).toBe(200);
    expect((await withClaims({ ...goodClaims(), nbf: nowSeconds() + 61 })).status).toBe(401);
  });

  it("rejects invalid or malformed claims with 401", async () => {
    const noExp = goodClaims();
    delete noExp.exp;
    const bad: Record<string, unknown>[] = [
      noExp,
      { ...goodClaims(), exp: null },
      { ...goodClaims(), exp: String(nowSeconds() + 600) },
      { ...goodClaims(), nbf: null },
      { ...goodClaims(), iss: "https://other.example.test" },
      { ...goodClaims(), iss: null },
      { ...goodClaims(), aud: "other" },
      { ...goodClaims(), aud: [AUD, null] },
      { ...goodClaims(), aud: null },
      { ...goodClaims(), email: null },
    ];
    for (const claims of bad) {
      const { status, body } = await withClaims(claims);
      expect(status).toBe(401);
      expect(body).toEqual({ error: "unauthenticated" });
    }
  });

  it("rejects forged, truncated and non-RS256 tokens", async () => {
    const good = await token(goodClaims());
    const [h, p] = good.split(".");
    const forged = `${h ?? ""}.${b64(JSON.stringify({ ...goodClaims(), email: "x@example.test" }))}.${good.split(".")[2] ?? ""}`;
    for (const assertion of [
      forged,
      `${h ?? ""}.${p ?? ""}`,
      await token(goodClaims(), "k1", "HS256"),
      "a.b.c",
    ])
      expect((await call(await event({ assertion }))).status).toBe(401);
  });

  it("issues credentials for any person the Access policy admitted", async () => {
    const { status } = await withClaims({ ...goodClaims(), email: "someone@example.test" });
    expect(status).toBe(200);
  });

  it("refuses service tokens until their client ID is configured, and tokens without one subject", async () => {
    const service = { ...goodClaims(), email: "", common_name: "agent-tests.access" };
    expect((await withClaims(service)).status).toBe(401);
    expect((await withClaims({ ...goodClaims(), type: "org" })).status).toBe(401);
    expect((await withClaims({ ...goodClaims(), common_name: "agent-tests.access" })).status).toBe(401);
  });

  it("issues credentials for a configured service token, and loads settings without the old owner list", async () => {
    settings = { ...settings, serviceClientIds: ["agent-tests.access"] };
    delete settings.ownerEmails;
    const service = { ...goodClaims(), email: "", common_name: "agent-tests.access" };
    expect((await withClaims(service)).status).toBe(200);
    expect((await withClaims({ ...service, common_name: "unrelated.access" })).status).toBe(401);
  });

  it("answers 503 when the Access keys can't be fetched", async () => {
    certs.mockRejectedValue(new Error("down"));
    const { status, body } = await call(await event());
    expect(status).toBe(503);
    expect(body).toEqual({ error: "unavailable" });
  });

  it("refreshes for an unknown key ID at most once a minute, answering unavailable in between", async () => {
    expect((await call(await event())).status).toBe(200);
    expect(certs).toHaveBeenCalledTimes(1);
    const unknown = await token(goodClaims(), "k9");
    // The first unknown key ID refreshes at once; the team doesn't have it.
    expect((await call(await event({ assertion: unknown }))).status).toBe(401);
    expect(certs).toHaveBeenCalledTimes(2);
    // Within the minute no further fetch: retried later, not refused as unauthenticated.
    expect((await call(await event({ assertion: unknown }))).status).toBe(503);
    expect(certs).toHaveBeenCalledTimes(2);
    clock += 60_000;
    expect((await call(await event({ assertion: unknown }))).status).toBe(401);
    expect(certs).toHaveBeenCalledTimes(3);
  });

  it("picks up a key Access starts using right after the last fetch", async () => {
    expect((await call(await event())).status).toBe(200);
    certs.mockImplementation(() =>
      Promise.resolve(Response.json({ keys: [{ ...publicJwk, kid: "k2", alg: "RS256" }] })),
    );
    clock += 1000;
    expect((await call(await event({ assertion: await token(goodClaims(), "k2") }))).status).toBe(200);
  });

  it("lets concurrent requests for a newly rotated key join the running refresh", async () => {
    expect((await call(await event())).status).toBe(200);
    clock += 60_000;
    // The fetch signals when it starts, so the response is released only once a refresh is really running.
    let release: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    certs.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => {
            resolve(Response.json({ keys: [{ ...publicJwk, kid: "k2", alg: "RS256" }] }));
          };
          markStarted();
        }),
    );
    const rotated = await token(goodClaims(), "k2");
    const lookups = vi.spyOn(
      deps.verifier as unknown as { signingKey: () => Promise<unknown> },
      "signingKey",
    );
    const pending = Promise.all([
      call(await event({ assertion: rotated })),
      call(await event({ assertion: rotated })),
    ]);
    await started;
    // Holds the fetch open until the second request has looked up its key: `signingKey` checks the cache and the
    // running refresh synchronously when called, so by then it has joined the refresh rather than found a cache.
    await vi.waitFor(() => {
      expect(lookups).toHaveBeenCalledTimes(2);
    });
    release();
    expect((await pending).map((r) => r.status)).toEqual([200, 200]);
    expect(certs).toHaveBeenCalledTimes(2);
  });

  it("answers 503, not 401, when a refresh for an unknown key fails or finds no usable keys", async () => {
    expect((await call(await event())).status).toBe(200);
    const unknown = await token(goodClaims(), "k9");
    certs.mockRejectedValueOnce(new Error("down"));
    expect((await call(await event({ assertion: unknown }))).status).toBe(503);
    expect(certs).toHaveBeenCalledTimes(2);
    // After the unknown-key limit, the next refresh is made and reads a document without usable keys.
    clock += 60_000;
    certs.mockResolvedValueOnce(Response.json({ keys: [] }));
    expect((await call(await event({ assertion: unknown }))).status).toBe(503);
    expect(certs).toHaveBeenCalledTimes(3);
    // Keys already cached keep working throughout.
    expect((await call(await event())).status).toBe(200);
  });

  it("starts no key fetch for 10 seconds after a failed one, answering 503 meanwhile", async () => {
    certs.mockRejectedValueOnce(new Error("down"));
    expect((await call(await event())).status).toBe(503);
    expect((await call(await event())).status).toBe(503);
    expect(certs).toHaveBeenCalledTimes(1);
    clock += 10_000;
    expect((await call(await event())).status).toBe(200);
    expect(certs).toHaveBeenCalledTimes(2);
  });

  it("shares one key fetch between concurrent requests", async () => {
    const events = await Promise.all([event(), event(), event()]);
    const results = await Promise.all(events.map(call));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(certs).toHaveBeenCalledTimes(1);
  });
});

describe("SSM settings reader", () => {
  const good = (): SignerSettings => ({
    teamOrigin: TEAM,
    accessAud: AUD,
    ownerEmails: [OWNER],
    bucket: "test-bucket",
    channelKeys: { ka: KEY_A },
  });

  it("reads the SecureString with decryption and validates it", async () => {
    const requests: Request[] = [];
    const read = ssmSettingsReader(
      "/novel-reader/signer/settings",
      () => AWS,
      (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return Promise.resolve(
          Response.json({ Parameter: { Type: "SecureString", Value: JSON.stringify(good()) } }),
        );
      },
    );
    expect(await read()).toEqual(good());
    const [request] = requests;
    expect(request?.url).toBe("https://ssm.ap-southeast-1.amazonaws.com/");
    expect(request?.headers.get("x-amz-target")).toBe("AmazonSSM.GetParameter");
    expect(request?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE\//);
    expect(await request?.json()).toEqual({ Name: "/novel-reader/signer/settings", WithDecryption: true });
  });

  it("retries once, then fails", async () => {
    let calls = 0;
    const flaky = ssmSettingsReader(
      "p",
      () => AWS,
      () => {
        calls++;
        return Promise.resolve(
          calls === 1
            ? new Response("throttled", { status: 400 })
            : Response.json({ Parameter: { Type: "SecureString", Value: JSON.stringify(good()) } }),
        );
      },
    );
    expect(await flaky()).toEqual(good());
    expect(calls).toBe(2);

    calls = 0;
    const down = ssmSettingsReader(
      "p",
      () => AWS,
      () => {
        calls++;
        return Promise.reject(new Error("timeout"));
      },
    );
    await expect(down()).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it("refuses a plaintext String parameter", async () => {
    const read = ssmSettingsReader(
      "p",
      () => AWS,
      () => Promise.resolve(Response.json({ Parameter: { Type: "String", Value: JSON.stringify(good()) } })),
    );
    await expect(read()).rejects.toThrow("not a SecureString");
  });

  it("rejects invalid settings without echoing their values", async () => {
    const invalid: unknown[] = [
      { ...good(), channelKeys: {} },
      { ...good(), channelKeys: { ka: "short" } },
      { ...good(), teamOrigin: "http://team.example.test" },
      { ...good(), serviceClientIds: [""] },
      { ...good(), bucket: "Bad.Bucket" },
      { ...good(), extra: true },
    ];
    for (const value of invalid) {
      const read = ssmSettingsReader(
        "p",
        () => AWS,
        () =>
          Promise.resolve(
            Response.json({ Parameter: { Type: "SecureString", Value: JSON.stringify(value) } }),
          ),
      );
      const error = await read().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(OWNER);
      expect((error as Error).message).not.toContain(KEY_A);
    }
  });
});

describe("phase timing in the log", () => {
  it("logs each phase's duration next to the total", async () => {
    readSettings.mockImplementation(() => {
      clock += 40;
      return Promise.resolve(structuredClone(settings));
    });
    certs.mockImplementation(() => {
      clock += 25;
      return Promise.resolve(Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256" }] }));
    });
    assumeRole.mockImplementation(() => {
      clock += 300;
      return Promise.resolve({ ...ISSUED, expiration: new Date(clock + 900_000) });
    });
    const e = await event();
    await call(e);
    expect(logs).toEqual([
      {
        outcome: "issued",
        status: 200,
        ms: 365,
        kind: "person",
        settingsMs: 40,
        macMs: 0,
        accessMs: 25,
        stsMs: 300,
      },
    ]);
  });

  it("leaves out phases that never ran on an early refusal", async () => {
    await call({ body: "{}", requestContext: { http: { method: "POST" } } });
    await call(await event({ keyId: "zz" }));
    expect(logs).toEqual([
      { outcome: "channel_shape", status: 401, ms: 0 },
      { outcome: "channel_mac", status: 401, ms: 0, settingsMs: 0, macMs: 0 },
    ]);
  });

  it("logs the STS time of a failed call", async () => {
    assumeRole.mockImplementation(() => {
      clock += 120;
      return Promise.reject(new Error("throttled"));
    });
    await call(await event());
    expect(logs).toEqual([
      { outcome: "sts_failed", status: 503, ms: 120, settingsMs: 0, macMs: 0, accessMs: 0, stsMs: 120 },
    ]);
  });

  it("has no STS time when the budget is spent before STS", async () => {
    certs.mockImplementation(() => {
      clock += BUDGET_MS;
      return Promise.resolve(Response.json({ keys: [{ ...publicJwk, kid: "k1", alg: "RS256" }] }));
    });
    const e = await event();
    await call(e);
    expect(logs).toEqual([
      { outcome: "budget_spent", status: 503, ms: BUDGET_MS, settingsMs: 0, macMs: 0, accessMs: BUDGET_MS },
    ]);
    expect(assumeRole).not.toHaveBeenCalled();
  });
});
