import { describe, expect, it } from "vitest";
import {
  MAX_AGE_SECONDS,
  MAX_FUTURE_SECONDS,
  base64UrlDecode,
  importChannelKey,
  parseSignRequest,
  signRequest,
  verifyRequestMac,
  type SignRequest,
} from "@/shared/signerChannel.ts";

// Key bytes 0x00..0x1f. The expected MACs were computed independently with Python's `hmac` over the
// documented message, so both the Worker and the signer are held to the same bytes.
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const TS = 1765400000;
const VECTORS: { keyId: string; assertion: string; mac: string }[] = [
  { keyId: "k1", assertion: "header.payload.signature", mac: "b6cjykpb5pbk0u8UG924BPnFuzNNs5jxFk4PkP2rDUM" },
  { keyId: "k1", assertion: "日本語.assertion", mac: "qn9YFzZEi7tl10VE403SeRrmixQODcMByomacrEMT44" },
  {
    keyId: "k2026a",
    assertion: "header.payload.signature",
    mac: "Av-Vi5dO8YQxzl1CaIoziiEtgtYDA4AaUwn80rszEl0",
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
      const request = await signRequest(v.keyId, sign, v.assertion, TS * 1000 + 999);
      expect(request).toEqual({
        v: 2,
        kind: "creds",
        keyId: v.keyId,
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
      v: 2,
      kind: "creds",
      keyId: "k1",
      ts: TS,
      assertion: "header.payload.signature",
      mac: VECTORS[0]?.mac ?? "",
    };
    expect(await verifyRequestMac(base, verify)).toBe(true);
    const changed: SignRequest[] = [
      { ...base, keyId: "k2" },
      { ...base, ts: TS + 1 },
      { ...base, assertion: "header.payload.signaturf" },
      { ...base, mac: base.mac.replace(/^./, (c) => (c === "A" ? "B" : "A")) },
    ];
    for (const request of changed) expect(await verifyRequestMac(request, verify)).toBe(false);
  });

  it("never accepts a MAC made for the per-object v1 protocol", async () => {
    const { verify } = await keys();
    // A real v1 vector (key, timestamp and assertion as above; GET library.json), from the v1 test suite.
    const v1Mac = "hbaciSaK-JTNkBMtx7C-IdOQkAroOr5op83HzkBxosA";
    const request: SignRequest = {
      v: 2,
      kind: "creds",
      keyId: "k1",
      ts: TS,
      assertion: "header.payload.signature",
      mac: v1Mac,
    };
    expect(await verifyRequestMac(request, verify)).toBe(false);
  });

  it("rejects a MAC that isn't exactly 32 bytes of base64url", async () => {
    const { verify } = await keys();
    const base = { v: 2 as const, kind: "creds" as const, keyId: "k1", ts: TS, assertion: "a.b.c" };
    for (const mac of [
      "",
      "abc",
      `${VECTORS[0]?.mac ?? ""}AA`,
      "b6cjykpb5pbk0u8UG924BPnFuzNNs5jxFk4PkP2rDUM=",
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
    v: 2,
    kind: "creds",
    keyId: "k1",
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
      { ...body(TS), keyId: "bad key" },
      { ...body(TS), keyId: null },
      { ...body(TS), assertion: "" },
      { ...body(TS), assertion: null },
      { ...body(TS), mac: 1 },
    ];
    for (const b of bad) expect(parseSignRequest(b, now)).toBeNull();
    for (const b of [null, [], "x", 1]) expect(parseSignRequest(b, now)).toBeNull();
  });

  it("rejects v1 bodies, mixed shapes, other versions and unknown fields", () => {
    const v1 = { keyId: "k1", op: "GET", key: "library.json", ts: TS, assertion: "a.b.c", mac: "x" };
    const bad: Record<string, unknown>[] = [
      v1,
      { ...body(TS), op: "GET" },
      { ...body(TS), key: "library.json" },
      { ...body(TS), v: 1 },
      { ...body(TS), v: "2" },
      { ...body(TS), kind: "url" },
      { ...body(TS), extra: true },
    ];
    for (const b of bad) expect(parseSignRequest(b, now)).toBeNull();
    const withoutVersion = body(TS);
    delete withoutVersion.v;
    expect(parseSignRequest(withoutVersion, now)).toBeNull();
  });
});
