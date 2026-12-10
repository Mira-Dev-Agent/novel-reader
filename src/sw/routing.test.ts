import { describe, expect, it } from "vitest";
import { RENEW_PATH } from "@/shared/renew.ts";
import {
  SHELL_CACHE_PREFIX,
  COVERS_CACHE,
  coverSlug,
  readBuildMarker,
  installProblem,
  isImmutable,
  routeRequest,
  runLimited,
  shellCacheName,
  staleCaches,
  withTimeout,
} from "@/src/sw/routing.ts";

const ORIGIN = "https://reader.example.test";
const precached = new Set(["/assets/index-abc.js", "/icons/icon.svg", "/manifest.webmanifest"]);
const req = (path: string, mode = "cors", method = "GET") => ({ url: ORIGIN + path, method, mode });

describe("readBuildMarker", () => {
  it("reads the revision from the marker the build writes, and nothing from a page without one", () => {
    expect(readBuildMarker('<head><meta name="app-build" content="0a1b2c3d4e5f6789"></head>')).toBe(
      "0a1b2c3d4e5f6789",
    );
    expect(readBuildMarker("<head><title>Reader</title></head>")).toBeNull();
  });
});

describe("coverSlug", () => {
  it("reads the novel slug from a cover path only", () => {
    expect(coverSlug("/api/content/novels/some-novel/covers/vol-1.webp")).toBe("some-novel");
    expect(coverSlug("/api/content/novels/some-novel/novel.json")).toBeNull();
    expect(coverSlug("/api/content/novels/a/b/covers/vol1.webp")).toBeNull();
  });
});

describe("routeRequest", () => {
  it("serves navigations from the network with the shell as fallback", () => {
    expect(routeRequest(req("/", "navigate"), ORIGIN, precached)).toBe("navigate");
    expect(routeRequest(req("/some-novel/chapters/001", "navigate"), ORIGIN, precached)).toBe("navigate");
  });

  it("serves precached build files from the cache, but not with a query", () => {
    expect(routeRequest(req("/assets/index-abc.js", "no-cors"), ORIGIN, precached)).toBe("precached");
    expect(routeRequest(req("/manifest.webmanifest"), ORIGIN, precached)).toBe("precached");
    expect(routeRequest(req("/assets/index-abc.js?v=1"), ORIGIN, precached)).toBe("pass");
    expect(routeRequest(req("/assets/other.js"), ORIGIN, precached)).toBe("pass");
  });

  it("never answers API, Access, denied-page or .well-known requests, even as navigations", () => {
    for (const path of [
      "/api",
      "/api/sync",
      "/api/content/library.json",
      "/api/content/novels/a/novel.json",
      "/api/app/android/latest",
      "/api/app/android/apk",
      "/cdn-cgi/access/login",
      "/access-denied",
      "/access-denied/x",
      "/.well-known/assetlinks.json",
    ]) {
      expect(routeRequest(req(path), ORIGIN, precached)).toBe("pass");
      expect(routeRequest(req(path, "navigate"), ORIGIN, precached)).toBe("pass");
    }
  });

  it("passes the sign-in renewal page through, including the iframe navigation that loads it", () => {
    for (const path of [RENEW_PATH, `${RENEW_PATH}?attempt=attempt-0123456789`]) {
      expect(routeRequest(req(path, "navigate"), ORIGIN, precached)).toBe("pass");
      expect(routeRequest(req(path), ORIGIN, precached)).toBe("pass");
    }
    // Precaching the path would still not let the worker answer it.
    expect(routeRequest(req(RENEW_PATH, "navigate"), ORIGIN, new Set([RENEW_PATH]))).toBe("pass");
  });

  it("makes covers the one API exception", () => {
    expect(routeRequest(req("/api/content/novels/a-b/covers/vol1.webp", "no-cors"), ORIGIN, precached)).toBe(
      "cover",
    );
    expect(routeRequest(req("/api/content/novels/a/covers/../x.webp"), ORIGIN, precached)).toBe("pass");
    expect(routeRequest(req("/api/content/novels/a/covers/vol1.png"), ORIGIN, precached)).toBe("pass");
  });

  it("leaves other origins and other methods alone", () => {
    expect(
      routeRequest({ url: "https://other.test/", method: "GET", mode: "navigate" }, ORIGIN, precached),
    ).toBe("pass");
    expect(routeRequest(req("/", "navigate", "POST"), ORIGIN, precached)).toBe("pass");
    expect(routeRequest(req("/assets/index-abc.js", "cors", "HEAD"), ORIGIN, precached)).toBe("pass");
  });
});

const response = (init: { status?: number; type?: string; contentType?: string }) => ({
  ok: (init.status ?? 200) >= 200 && (init.status ?? 200) < 300,
  status: init.status ?? 200,
  type: init.type ?? "basic",
  headers: { get: (name: string) => (name === "content-type" ? (init.contentType ?? null) : null) },
});

describe("installProblem", () => {
  it("accepts files with their own types and the shell as HTML", () => {
    expect(installProblem("/", response({ contentType: "text/html; charset=utf-8" }))).toBeNull();
    expect(installProblem("/assets/a.js", response({ contentType: "text/javascript" }))).toBeNull();
    expect(installProblem("/assets/a.woff2", response({ contentType: "font/woff2" }))).toBeNull();
  });

  it("rejects redirects, error statuses and HTML in place of a file", () => {
    expect(installProblem("/", response({ type: "opaqueredirect", status: 0 }))).toMatch(/redirected/);
    expect(installProblem("/assets/a.js", response({ status: 404 }))).toMatch(/HTTP 404/);
    expect(installProblem("/assets/a.js", response({ contentType: "text/html" }))).toMatch(/HTML instead/);
    expect(installProblem("/", response({ contentType: "application/json" }))).toMatch(/not HTML/);
  });
});

describe("caches", () => {
  it("deletes only other builds' shell caches", () => {
    const current = shellCacheName("rev2");
    expect(
      staleCaches([shellCacheName("rev1"), current, COVERS_CACHE, "another-app-cache"], current),
    ).toEqual([`${SHELL_CACHE_PREFIX}rev1`]);
  });

  it("treats only hashed build assets as immutable", () => {
    expect(isImmutable("/assets/index-abc.js")).toBe(true);
    expect(isImmutable("/icons/icon.svg")).toBe(false);
    expect(isImmutable("/")).toBe(false);
  });
});

describe("runLimited", () => {
  it("runs every item with at most the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    await runLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      done.push(n);
    });
    expect(peak).toBe(3);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("rejects with a failure and starts nothing new after it", async () => {
    const started: number[] = [];
    await expect(
      runLimited([1, 2, 3, 4], 1, (n) => {
        started.push(n);
        return n === 2 ? Promise.reject(new Error("boom")) : Promise.resolve();
      }),
    ).rejects.toThrow("boom");
    expect(started).toEqual([1, 2]);
  });
});

describe("withTimeout", () => {
  it("returns the value in time, or the timeout marker", async () => {
    await expect(withTimeout(Promise.resolve(1), 50)).resolves.toBe(1);
    await expect(withTimeout(new Promise(() => undefined), 5)).resolves.toBe("timeout");
  });
});
