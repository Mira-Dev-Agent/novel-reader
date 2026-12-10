import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runUpdate, type UpdatePhase } from "@/src/appUpdate/download.ts";
import {
  fakeAppServer,
  manifestFor,
  opaqueRedirect,
  sha256,
  type FakeAppServer,
} from "@/src/appUpdate/testServer.ts";
import { getConnection, reportConnection } from "@/src/state/connection.ts";
import { Denial, getDenial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";

const APK_A = new Uint8Array([1, 1, 1, 1, 1]);
const APK_B = new Uint8Array([2, 2, 2, 2, 2, 2]);
const APK_C = new Uint8Array([3, 3, 3]);
const INSTALLED_1_0_0 = 10000;
const A_110 = await manifestFor("1.1.0", APK_A);
const B_110 = await manifestFor("1.1.0", APK_B);
const B_120 = await manifestFor("1.2.0", APK_B);
const C_100 = await manifestFor("1.0.0", APK_C);

let server: FakeAppServer;
let phases: UpdatePhase[];
let saved: { name: string; bytes: Uint8Array }[];

const deps = () => ({
  onPhase: (phase: UpdatePhase) => {
    phases.push(phase);
  },
  save: (blob: Blob, name: string) => {
    void blob.arrayBuffer().then((buffer) => {
      saved.push({ name, bytes: new Uint8Array(buffer) });
    });
  },
});

async function settle(): Promise<void> {
  // Lets the saver's blob read finish.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  reportConnection("online");
  setDenial(new Denial(memoryDenialBackend()));
  server = fakeAppServer(A_110, APK_A);
  vi.stubGlobal("fetch", server.fetch);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  phases = [];
  saved = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("verified app download", () => {
  it("re-reads the manifest, downloads, checks and saves the APK", async () => {
    const offer = A_110;
    const outcome = await runUpdate(offer, INSTALLED_1_0_0, deps());
    await settle();
    expect(outcome).toEqual({ kind: "saved", manifest: offer });
    expect(phases).toEqual(["checking", "downloading", "verifying"]);
    expect(saved).toEqual([{ name: "library-1.1.0.apk", bytes: APK_A }]);
    expect(server.requests).toEqual(["/api/app/android/latest", "/api/app/android/apk"]);
  });

  it("downloads nothing when the manifest already names another version", async () => {
    server.latest = B_120;
    const outcome = await runUpdate(A_110, INSTALLED_1_0_0, deps());
    expect(outcome).toEqual({ kind: "reprompt", manifest: server.latest });
    expect(server.requests).toEqual(["/api/app/android/latest"]);
    expect(saved).toEqual([]);
  });

  it("drops an offer that is no longer newer than the installed app", async () => {
    const outcome = await runUpdate(A_110, 10100, deps());
    expect(outcome).toEqual({ kind: "dropped" });
    expect(server.requests).toEqual(["/api/app/android/latest"]);
  });

  describe("the APK replaced during the download", () => {
    it("retries once when the manifest still names the same version, then saves the new bytes", async () => {
      // The manifest was read for APK_A, but the bucket now holds a rebuilt APK_B of the same version.
      server.apk = APK_B;
      server.afterApk = () => {
        server.latest = B_110;
        server.afterApk = null;
      };
      const outcome = await runUpdate(A_110, INSTALLED_1_0_0, deps());
      await settle();
      expect(outcome).toEqual({ kind: "saved", manifest: B_110 });
      expect(server.requests).toEqual([
        "/api/app/android/latest",
        "/api/app/android/apk",
        "/api/app/android/latest",
        "/api/app/android/apk",
      ]);
      expect(saved).toEqual([{ name: "library-1.1.0.apk", bytes: APK_B }]);
    });

    it("stops with a mismatch when the retry still differs, and saves nothing", async () => {
      server.apk = APK_B;
      await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({
        kind: "mismatch",
      });
      await settle();
      expect(server.requests.filter((r) => r.endsWith("/apk"))).toHaveLength(2);
      expect(saved).toEqual([]);
    });

    it("checks the bytes even when the declared length matches", async () => {
      // Same length, different contents: only the checksum can tell.
      const forged = new Uint8Array([9, 9, 9, 9, 9]);
      expect(await sha256(forged)).not.toBe(await sha256(APK_A));
      server.next.apk = () => new Response(forged.slice(), { headers: { "content-length": "5" } });
      server.afterApk = () => {
        server.next.apk = () => new Response(forged.slice(), { headers: { "content-length": "5" } });
      };
      await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({
        kind: "mismatch",
      });
      await settle();
      expect(saved).toEqual([]);
    });

    it("asks again for a newer version published meanwhile, without downloading it", async () => {
      server.apk = APK_B;
      server.afterApk = () => {
        server.latest = B_120;
      };
      const outcome = await runUpdate(A_110, INSTALLED_1_0_0, deps());
      await settle();
      expect(outcome).toEqual({ kind: "reprompt", manifest: B_120 });
      expect(server.requests.filter((r) => r.endsWith("/apk"))).toHaveLength(1);
      expect(saved).toEqual([]);
    });

    it("drops the offer when the version published meanwhile isn't newer than the installed app", async () => {
      server.apk = APK_C;
      server.afterApk = () => {
        server.latest = C_100;
      };
      const outcome = await runUpdate(A_110, INSTALLED_1_0_0, deps());
      await settle();
      expect(outcome).toEqual({ kind: "dropped" });
      expect(saved).toEqual([]);
    });
  });

  describe("an expired Access session", () => {
    it("fails the check cleanly and reports the session", async () => {
      server.next.latest = opaqueRedirect;
      await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({
        kind: "session",
      });
      expect(getConnection()).toBe("session");
      expect(server.requests).toEqual(["/api/app/android/latest"]);
    });

    it("fails the download cleanly, saving nothing", async () => {
      server.next.apk = () => Response.json({ error: "unauthenticated" }, { status: 401 });
      await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({
        kind: "session",
      });
      await settle();
      expect(getConnection()).toBe("session");
      expect(saved).toEqual([]);
    });
  });

  it("records an owner denial", async () => {
    server.next.latest = () => Response.json({ error: "forbidden" }, { status: 403 });
    await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({
      kind: "denied",
    });
    expect(getDenial().isDenied()).toBe(true);
  });

  it("refuses an invalid manifest without downloading", async () => {
    server.next.latest = () => Response.json({ ...A_110, url: "https://elsewhere.test/a.apk" });
    await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({
      kind: "invalid",
    });
    expect(server.requests).toEqual(["/api/app/android/latest"]);
  });

  it("reports a network failure as offline", async () => {
    server.next.latest = () => {
      throw new TypeError("Failed to fetch");
    };
    await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({
      kind: "offline",
    });
    expect(getConnection()).toBe("offline");
  });
});
