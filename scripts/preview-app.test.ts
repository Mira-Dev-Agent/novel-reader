import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleAppRoute } from "../shared/appRoutes.ts";
import { folderReader, sendResponse, webHeaders } from "./preview-app.ts";

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "preview-app-"));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  await mkdir(path.join(root, "app", "android"), { recursive: true });
  await mkdir(path.join(outside, "android"), { recursive: true });
  await writeFile(path.join(root, "app", "android", "latest.json"), '{"inside":true}');
  await writeFile(path.join(outside, "android", "latest.json"), '{"outside":true}');
  await writeFile(path.join(outside, "secret.apk"), "outside bytes");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function text(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  return stream ? new Response(stream).text() : "";
}

describe("preview folder reader", () => {
  it("reads a file inside the folder with its size, and HEAD without a body", async () => {
    const read = folderReader(root);
    const got = await read("app/android/latest.json", "GET");
    expect(got.kind).toBe("found");
    if (got.kind !== "found") return;
    expect(got.size).toBe(15);
    expect(await text(got.body)).toBe('{"inside":true}');
    expect(await read("app/android/latest.json", "HEAD")).toEqual({ kind: "found", body: null, size: 15 });
  });

  it("answers missing without a folder, for a missing file and for a folder", async () => {
    expect(await folderReader(undefined)("app/android/latest.json", "GET")).toEqual({ kind: "missing" });
    expect(await folderReader(root)("app/android/Arcanum.apk", "GET")).toEqual({ kind: "missing" });
    expect(await folderReader(root)("app/android", "GET")).toEqual({ kind: "missing" });
  });

  it("refuses a directory link that leads out of the folder", async () => {
    await rm(path.join(root, "app"), { recursive: true });
    // A junction on Windows (no special rights needed), a directory link elsewhere.
    await symlink(outside, path.join(root, "app"), "junction");
    expect(await folderReader(root)("app/android/latest.json", "GET")).toEqual({ kind: "missing" });
    expect(await folderReader(root)("app/android/latest.json", "HEAD")).toEqual({ kind: "missing" });
  });

  it("follows a root that is itself a link, and links that stay inside it", async () => {
    const linkedRoot = path.join(base, "linked-root");
    await symlink(root, linkedRoot, "junction");
    await mkdir(path.join(root, "real"), { recursive: true });
    await writeFile(path.join(root, "real", "latest.json"), "{}");
    await rm(path.join(root, "app", "android"), { recursive: true });
    await symlink(path.join(root, "real"), path.join(root, "app", "android"), "junction");
    const got = await folderReader(linkedRoot)("app/android/latest.json", "GET");
    expect(got.kind).toBe("found");
    if (got.kind === "found") expect(await text(got.body)).toBe("{}");
  });
});

describe("preview response writer", () => {
  let server: Server | null = null;
  afterEach(async () => {
    const running = server;
    server = null;
    if (running)
      await new Promise<void>((resolve) => {
        running.close(() => {
          resolve();
        });
      });
  });

  /** Starts a server that answers every request with `make()` through sendResponse. */
  async function serve(make: () => Response, done: (result: unknown) => void): Promise<number> {
    server = createServer((_req, res) => {
      sendResponse(res, make()).then(
        () => {
          done("resolved");
        },
        (error: unknown) => {
          done(error);
        },
      );
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  it("cancels the body's source when the client goes away mid-download", async () => {
    let cancelled: (reason: unknown) => void = () => undefined;
    const cancelledP = new Promise((resolve) => {
      cancelled = resolve;
    });
    let ended: (result: unknown) => void = () => undefined;
    const endedP = new Promise((resolve) => {
      ended = resolve;
    });
    // A source that never ends on its own, like a large file read slower than the client gave up.
    const make = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            controller.enqueue(new Uint8Array(16 * 1024));
            return new Promise((resolve) => setTimeout(resolve, 5));
          },
          cancel: (reason) => {
            cancelled(reason);
          },
        }),
      );
    const port = await serve(make, ended);
    await new Promise<void>((resolve) => {
      const req = request({ port, host: "127.0.0.1", path: "/" }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => undefined);
      req.end();
    });
    await cancelledP;
    expect(await endedP).toBe("resolved");
  });

  it("streams a whole body with its status and headers", async () => {
    const port = await serve(
      () => new Response("hello", { status: 201, headers: { "x-test": "1" } }),
      () => undefined,
    );
    const got = await fetch(`http://127.0.0.1:${String(port)}/`);
    expect(got.status).toBe(201);
    expect(got.headers.get("x-test")).toBe("1");
    expect(await got.text()).toBe("hello");
  });

  it("converts request headers, keeping repeated values", () => {
    const headers = webHeaders({ "sec-fetch-mode": "navigate", "x-many": ["a", "b"], "x-none": undefined });
    expect(headers.get("sec-fetch-mode")).toBe("navigate");
    expect(headers.get("x-many")).toBe("a, b");
    expect(headers.has("x-none")).toBe(false);
  });

  it("passes the updater header through to the APK route, as the preview middleware does", async () => {
    await writeFile(path.join(root, "app", "android", "Arcanum.apk"), "apk bytes");
    // The same calls the local-content plugin makes for /api/app paths.
    server = createServer((req, res) => {
      void handleAppRoute(req.method ?? "GET", req.url ?? "", webHeaders(req.headers), folderReader(root))
        .then((response) => (response ? sendResponse(res, response) : undefined))
        .catch(() => {
          res.destroy();
        });
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/app/android/apk`;
    const withHeader = await fetch(url, { headers: { "x-library-updater": "1" } });
    expect(withHeader.status).toBe(200);
    expect(await withHeader.text()).toBe("apk bytes");
    const without = await fetch(url);
    expect(without.status).toBe(403);
    expect(await without.json()).toEqual({ error: "fetch_only" });
  });
});
