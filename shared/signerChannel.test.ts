import { describe, expect, it } from "vitest";
import {
  MAX_AGE_SECONDS,
  MAX_FUTURE_SECONDS,
  base64UrlDecode,
  importChannelKey,
  isSignable,
  parseSignRequest,
  signRequest,
  verifyRequestMac,
  type SignRequest,
  type SignerOp,
} from "@/shared/signerChannel.ts";

// Key bytes 0x00..0x1f. The expected MACs were computed independently with Node's `crypto.createHmac` over
// the documented message, so both the Worker and the signer are held to the same bytes.
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const TS = 1765400000;
const VECTORS: { op: SignerOp; key: string; assertion: string; mac: string }[] = [
  {
    op: "GET",
    key: "library.json",
    assertion: "header.payload.signature",
    mac: "hbaciSaK-JTNkBMtx7C-IdOQkAroOr5op83HzkBxosA",
  },
  {
    op: "HEAD",
    key: "novels/some-novel/chapters/001.en.json",
    assertion: "header.payload.signature",
    mac: "igvGPLWn_4p1o505bHqhbpZPFJ4OKZrYUXo_yDcbViA",
  },
  {
    op: "GET",
    key: "app/android/latest.json",
    assertion: "日本語.assertion",
    mac: "2DE9YbDl6p0YGZtWWOAajNiX8FIH89yggLNGX0nubow",
  },
];

async function keys() {
  const sign = await importChannelKey(KEY, "sign");
  const verify = await importChannelKey(KEY, "verify");
  if (!sign || !verify) throw new Error("test key didn't import");
  return { sign, verify };
}

describe("channel MAC", () => {
  it("matches the fixed vectors on both sides", async () => {
    const { sign, verify } = await keys();
    for (const v of VECTORS) {
      const request = await signRequest("k1", sign, v.op, v.key, v.assertion, TS * 1000 + 999);
      expect(request).toEqual({
        keyId: "k1",
        op: v.op,
        key: v.key,
        ts: TS,
        assertion: v.assertion,
        mac: v.mac,
      });
      expect(await verifyRequestMac(request, verify)).toBe(true);
    }
  });

  it("fails when any covered field changes", async () => {
    const { verify } = await keys();
    const base: SignRequest = {
      keyId: "k1",
      op: "GET",
      key: "library.json",
      ts: TS,
      assertion: "header.payload.signature",
      mac: VECTORS[0]?.mac ?? "",
    };
    expect(await verifyRequestMac(base, verify)).toBe(true);
    const changed: SignRequest[] = [
      { ...base, keyId: "k2" },
      { ...base, op: "HEAD" },
      { ...base, key: "novels/x/novel.json" },
      { ...base, ts: TS + 1 },
      { ...base, assertion: "header.payload.signaturf" },
      { ...base, mac: base.mac.replace(/^./, (c) => (c === "A" ? "B" : "A")) },
    ];
    for (const request of changed) expect(await verifyRequestMac(request, verify)).toBe(false);
  });

  it("rejects a MAC that isn't exactly 32 bytes of base64url", async () => {
    const { verify } = await keys();
    const base = { keyId: "k1", op: "GET" as const, key: "library.json", ts: TS, assertion: "a.b.c" };
    for (const mac of [
      "",
      "abc",
      `${VECTORS[0]?.mac ?? ""}AA`,
      "hbaciSaK+JTNkBMtx7C/IdOQkAroOr5op83HzkBxosA=",
    ])
      expect(await verifyRequestMac({ ...base, mac }, verify)).toBe(false);
  });

  it("imports only base64url keys of exactly 32 bytes", async () => {
    expect(await importChannelKey(KEY, "sign")).not.toBeNull();
    expect(await importChannelKey(KEY.slice(0, -1), "sign")).toBeNull();
    expect(await importChannelKey(`${KEY}AAAA`, "sign")).toBeNull();
    expect(await importChannelKey(`${KEY}=`, "sign")).toBeNull();
    expect(await importChannelKey("", "sign")).toBeNull();
    expect(base64UrlDecode("a+b/")).toBeNull();
  });
});

describe("request parsing", () => {
  const body = (ts: number): Record<string, unknown> => ({
    keyId: "k1",
    op: "GET",
    key: "library.json",
    ts,
    assertion: "a.b.c",
    mac: "x",
  });
  const now = TS * 1000;

  it("accepts timestamps from 60 seconds old to 5 seconds ahead, and nothing outside", () => {
    expect(parseSignRequest(body(TS - MAX_AGE_SECONDS), now)).not.toBeNull();
    expect(parseSignRequest(body(TS + MAX_FUTURE_SECONDS), now)).not.toBeNull();
    expect(parseSignRequest(body(TS - MAX_AGE_SECONDS - 1), now)).toBeNull();
    expect(parseSignRequest(body(TS + MAX_FUTURE_SECONDS + 1), now)).toBeNull();
  });

  it("rejects malformed fields", () => {
    const bad: Record<string, unknown>[] = [
      { ...body(TS), ts: String(TS) },
      { ...body(TS), ts: TS + 0.5 },
      { ...body(TS), ts: null },
      { ...body(TS), op: "PUT" },
      { ...body(TS), keyId: "bad key" },
      { ...body(TS), keyId: null },
      { ...body(TS), key: "" },
      { ...body(TS), assertion: null },
      { ...body(TS), mac: 1 },
    ];
    for (const b of bad) expect(parseSignRequest(b, now)).toBeNull();
    for (const b of [null, [], "x", 1]) expect(parseSignRequest(b, now)).toBeNull();
  });
});

describe("signable keys and operations", () => {
  it("allows content keys for GET and HEAD", () => {
    for (const key of [
      "library.json",
      "novels/a-b/novel.json",
      "novels/a-b/chapters/1.2.en.json",
      "novels/a-b/covers/main.webp",
    ]) {
      expect(isSignable(key, "GET")).toBe(true);
      expect(isSignable(key, "HEAD")).toBe(true);
    }
  });

  it("allows the manifest for GET only, and the APK for GET and HEAD", () => {
    expect(isSignable("app/android/latest.json", "GET")).toBe(true);
    expect(isSignable("app/android/latest.json", "HEAD")).toBe(false);
    expect(isSignable("app/android/Library.apk", "GET")).toBe(true);
    expect(isSignable("app/android/Library.apk", "HEAD")).toBe(true);
  });

  it("refuses other keys and operations", () => {
    for (const key of [
      "app/android/Library.apk.sha256",
      "_checks/reader-access.txt",
      "novels/../library.json",
      "novels/A/novel.json",
      "library.json/",
    ])
      expect(isSignable(key, "GET")).toBe(false);
    expect(isSignable("library.json", "PUT")).toBe(false);
  });
});
