import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchLatest, runUpdate, type UpdatePhase } from "@/src/appUpdate/download.ts";
import {
  fakeAppServer,
  manifestFor,
  opaqueRedirect,
  sha256,
  type FakeAppServer,
} from "@/src/appUpdate/testServer.ts";
import { getConnection, reportConnection } from "@/src/state/connection.ts";
import { Denial, getDenial, memoryDenialBackend, setDenial, type DenialBackend } from "@/src/state/denial.ts";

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
    expect(saved).toEqual([{ name: "arcanum-1.1.0.apk", bytes: APK_A }]);
    expect(server.requests).toEqual(["/api/app/android/latest", "/api/app/android/apk"]);
    // The APK route answers only requests that carry the updater's header.
    expect(server.apkHeaders.map((headers) => headers.get("x-library-updater"))).toEqual(["1"]);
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
    expect(outcome).toEqual({ kind: "dropped", manifest: A_110 });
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
      expect(saved).toEqual([{ name: "arcanum-1.1.0.apk", bytes: APK_B }]);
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
      expect(outcome).toEqual({ kind: "dropped", manifest: C_100 });
      expect(saved).toEqual([]);
    });
  });

  describe("a reinstall of the version shown", () => {
    it("downloads the version shown even when it is the installed one", async () => {
      const outcome = await runUpdate(A_110, 10100, deps(), { reinstall: true });
      await settle();
      expect(outcome).toEqual({ kind: "saved", manifest: A_110 });
      expect(saved).toEqual([{ name: "arcanum-1.1.0.apk", bytes: APK_A }]);
    });

    it("judges a version published meanwhile against the installed one", async () => {
      // Installed 1.1.0, Settings showed 1.2.0, and the release was rolled back to 1.0.0.
      server.latest = C_100;
      server.apk = APK_C;
      const outcome = await runUpdate(B_120, 10100, deps(), { reinstall: true });
      expect(outcome).toEqual({ kind: "dropped", manifest: C_100 });
      expect(server.requests).toEqual(["/api/app/android/latest"]);
    });

    it("never downloads a version older than the installed one", async () => {
      // Installed 1.2.0; the release was rolled back to 1.1.0 before Settings loaded it.
      const outcome = await runUpdate(A_110, 10200, deps(), { reinstall: true });
      expect(outcome).toEqual({ kind: "dropped", manifest: A_110 });
      expect(server.requests).toEqual(["/api/app/android/latest"]);
    });

    it("downloads any version in an ordinary browser, where the installed one is unknown", async () => {
      const outcome = await runUpdate(A_110, null, deps(), { reinstall: true });
      await settle();
      expect(outcome).toEqual({ kind: "saved", manifest: A_110 });
    });

    it("still asks again for a newer version published meanwhile", async () => {
      server.latest = B_120;
      const outcome = await runUpdate(A_110, 10100, deps(), { reinstall: true });
      expect(outcome).toEqual({ kind: "reprompt", manifest: B_120 });
    });
  });

  describe("an APK body longer than announced", () => {
    it("cancels a body without a length once it passes the manifest size, without hashing", async () => {
      let pulled = 0;
      let cancelled = 0;
      const digest = vi.spyOn(crypto.subtle, "digest");
      // No content-length, and more bytes than the manifest announces, forever.
      const endless = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => {
              pulled += 1;
              controller.enqueue(new Uint8Array(3));
            },
            cancel: () => {
              cancelled += 1;
            },
          }),
        );
      server.next.apk = endless;
      server.afterApk = () => {
        server.next.apk = endless;
        server.afterApk = null;
      };
      await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({ kind: "mismatch" });
      await settle();
      // Both attempts (the first and its one retry) were cancelled.
      expect(cancelled).toBe(2);
      // A_110 announces 5 bytes, so the second 3-byte chunk crosses it; the stream may pull one chunk ahead.
      expect(pulled).toBeLessThanOrEqual(6);
      expect(digest).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
    });

    it("refuses a short body without a length", async () => {
      server.next.apk = () => new Response(APK_A.slice(0, 3));
      server.afterApk = () => {
        server.next.apk = () => new Response(APK_A.slice(0, 3));
        server.afterApk = null;
      };
      await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({ kind: "mismatch" });
    });

    it("accepts a complete body without a length", async () => {
      server.next.apk = () => new Response(APK_A.slice());
      const outcome = await runUpdate(A_110, INSTALLED_1_0_0, deps());
      await settle();
      expect(outcome).toEqual({ kind: "saved", manifest: A_110 });
      expect(saved).toEqual([{ name: "arcanum-1.1.0.apk", bytes: APK_A }]);
    });
  });

  describe("an owner denial during the update", () => {
    /** An APK answer whose body arrives only when the test sends it. */
    function pausedApk(bytes: Uint8Array) {
      let send: () => void = () => undefined;
      let requested: () => void = () => undefined;
      const asked = new Promise<void>((resolve) => {
        requested = resolve;
      });
      server.next.apk = () => {
        requested();
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              send = () => {
                try {
                  controller.enqueue(bytes.slice());
                  controller.close();
                } catch {
                  // The stream was cancelled already.
                }
              };
            },
          }),
          { headers: { "content-length": String(bytes.byteLength) } },
        );
      };
      return {
        asked,
        send: () => {
          send();
        },
      };
    }

    it("saves nothing when the denial lands while the APK downloads", async () => {
      const apk = pausedApk(APK_A);
      const running = runUpdate(A_110, INSTALLED_1_0_0, deps());
      await apk.asked;
      await getDenial().reportDenied();
      apk.send();
      await expect(running).rejects.toMatchObject({ kind: "denied" });
      await settle();
      expect(saved).toEqual([]);
      expect(server.requests).toEqual(["/api/app/android/latest", "/api/app/android/apk"]);
    });

    it("doesn't retry a mismatch that completes after the denial", async () => {
      // These bytes mismatch, which would otherwise re-read the manifest and download again.
      const apk = pausedApk(new Uint8Array([9, 9, 9, 9, 9]));
      const running = runUpdate(A_110, INSTALLED_1_0_0, deps());
      await apk.asked;
      await getDenial().reportDenied();
      apk.send();
      await expect(running).rejects.toMatchObject({ kind: "denied" });
      await settle();
      expect(saved).toEqual([]);
      expect(server.requests).toEqual(["/api/app/android/latest", "/api/app/android/apk"]);
    });

    it("saves nothing when the denial lands while the bytes are verified", async () => {
      const running = runUpdate(A_110, INSTALLED_1_0_0, {
        ...deps(),
        onPhase: (phase) => {
          phases.push(phase);
          if (phase === "verifying") void getDenial().reportDenied();
        },
      });
      await expect(running).rejects.toMatchObject({ kind: "denied" });
      await settle();
      expect(saved).toEqual([]);
    });

    it("saves nothing when a denial was recorded and cleared again meanwhile", async () => {
      const apk = pausedApk(APK_A);
      const running = runUpdate(A_110, INSTALLED_1_0_0, deps());
      await apk.asked;
      const denial = getDenial();
      await denial.reportDenied();
      await denial.confirmAuthorised(denial.stamp());
      expect(denial.isDenied()).toBe(false);
      apk.send();
      await expect(running).rejects.toMatchObject({ kind: "denied" });
      await settle();
      expect(saved).toEqual([]);
    });

    it("doesn't start while the account is refused", async () => {
      await getDenial().reportDenied();
      await expect(runUpdate(A_110, INSTALLED_1_0_0, deps())).rejects.toMatchObject({ kind: "denied" });
      expect(server.requests).toEqual([]);
    });

    describe("while the denial's database write is still pending", () => {
      /** A denial state whose observation writes wait until the test releases them. */
      function deferredWrites() {
        const inner = memoryDenialBackend();
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const backend: DenialBackend = {
          ...inner,
          recordDenial: (observation) => gate.then(() => inner.recordDenial(observation)),
        };
        setDenial(new Denial(backend));
        return { inner, release };
      }

      it("saves nothing and doesn't retry when the APK completes after the denial", async () => {
        const db = deferredWrites();
        // These bytes mismatch, which would otherwise re-read the manifest and download again.
        const apk = pausedApk(new Uint8Array([9, 9, 9, 9, 9]));
        const running = runUpdate(A_110, INSTALLED_1_0_0, deps());
        await apk.asked;
        void getDenial().reportDenied();
        apk.send();
        await expect(running).rejects.toMatchObject({ kind: "denied" });
        await settle();
        expect(saved).toEqual([]);
        expect(server.requests).toEqual(["/api/app/android/latest", "/api/app/android/apk"]);
        // The write hadn't settled when the update stopped.
        expect(db.inner.record().generation).toBe(0);
        db.release();
      });

      it("saves nothing when the denial is reported while the bytes are hashed", async () => {
        const db = deferredWrites();
        const running = runUpdate(A_110, INSTALLED_1_0_0, {
          ...deps(),
          onPhase: (phase) => {
            phases.push(phase);
            if (phase === "verifying") void getDenial().reportDenied();
          },
        });
        await expect(running).rejects.toMatchObject({ kind: "denied" });
        await settle();
        expect(saved).toEqual([]);
        expect(server.requests.filter((path) => path.endsWith("/apk"))).toHaveLength(1);
        expect(db.inner.record().generation).toBe(0);
        db.release();
      });

      it("stops for a denial heard from another tab", async () => {
        const db = deferredWrites();
        const apk = pausedApk(APK_A);
        const running = runUpdate(A_110, INSTALLED_1_0_0, deps());
        await apk.asked;
        void getDenial().heard("observation-from-another-tab");
        apk.send();
        await expect(running).rejects.toMatchObject({ kind: "denied" });
        await settle();
        expect(saved).toEqual([]);
        db.release();
      });

      it("keeps a denial observed after an update request was sent, when that request succeeds", async () => {
        const db = deferredWrites();
        let answer: () => void = () => undefined;
        server.next.latest = () =>
          new Promise<Response>((resolve) => {
            answer = () => {
              resolve(Response.json(A_110));
            };
          });
        const reading = fetchLatest();
        await vi.waitFor(() => {
          expect(server.requests).toEqual(["/api/app/android/latest"]);
        });
        void getDenial().reportDenied();
        answer();
        await expect(reading).resolves.toEqual(A_110);
        expect(getDenial().isDenied()).toBe(true);
        db.release();
        await settle();
        expect(getDenial().isDenied()).toBe(true);
        expect(db.inner.record()).toMatchObject({ generation: 1, denied: true });
      });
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
