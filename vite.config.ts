import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { build, runnerImport, type Connect } from "vite";
import { defineConfig, type Plugin } from "vitest/config";
import react from "@vitejs/plugin-react";
import type * as AppRoutes from "@/shared/appRoutes.ts";
import type * as Content from "@/shared/content.ts";

const here = (p: string) => path.resolve(import.meta.dirname, p);
/** Project imports use `@/` (the repository root) instead of relative paths; mirrors `paths` in tsconfig.base.json. */
const alias = [{ find: /^@\//, replacement: here(".") + "/" }];

/**
 * Local servers only (`vite` and `vite preview`): serves `/api/content/<key>` from a local folder laid out like
 * the bucket, so the app can be run against built content without the Worker. The folder comes from
 * `NOVEL_READER_CONTENT_DIR`; without it the content API answers 404 as it would for missing files. Only valid
 * content keys are served, so a request can't read files outside the folder. Other `/api` paths answer 404.
 *
 * Under `vite preview` the built app runs with its service worker, so offline behaviour can be tried locally.
 * `NOVEL_READER_SESSION_EXPIRED=1` makes every `/api` request redirect to another origin, as Cloudflare Access
 * does once the sign-in session has expired.
 *
 * `/api/app/...` runs the Worker's own app download handlers (shared/appRoutes.ts) with a reader for a local
 * folder laid out like the bucket (`app/android/latest.json`, `app/android/Library.apk`), named by
 * `NOVEL_READER_APP_DIR`; without it both routes answer 404. The handlers only ever ask for their two fixed
 * keys, so no request can read another file.
 *
 * The key check and the app handlers are loaded through Vite (`ssrLoadModule` on the dev server,
 * `runnerImport` for preview) rather than imported here: the config file is bundled before any alias exists,
 * so a static import of `shared/`
 * code, which uses `@/` paths, wouldn't resolve. The modules are loaded once per server start.
 */
function localContent(): Plugin {
  const prefix = "/api/content/";
  interface Modules {
    isContentKey: (key: string) => boolean;
    handleAppRoute: typeof AppRoutes.handleAppRoute;
  }
  const middleware =
    (loadModules: () => Promise<Modules>, log: (message: string) => void) =>
    (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
      const root = process.env.NOVEL_READER_CONTENT_DIR;
      const url = req.url ?? "";
      if (url !== "/api" && !url.startsWith("/api/")) {
        next();
        return;
      }
      const reply = (status: number, type: string, body: string | Buffer) => {
        res.statusCode = status;
        res.setHeader("content-type", type);
        res.setHeader("cache-control", "no-store");
        res.end(body);
      };
      if (process.env.NOVEL_READER_SESSION_EXPIRED === "1") {
        res.statusCode = 302;
        res.setHeader("location", "https://sign-in.invalid/");
        res.end();
        return;
      }
      const pathname = url.split("?")[0] ?? "";
      if (pathname === "/api/app" || pathname.startsWith("/api/app/")) {
        loadModules()
          .then((modules) =>
            modules.handleAppRoute(
              req.method ?? "GET",
              pathname,
              folderReader(process.env.NOVEL_READER_APP_DIR),
            ),
          )
          .then(async (response) => {
            // handleAppRoute answers every path under /api/app, so a null never happens here.
            if (!response) throw new Error("app route not handled");
            await sendResponse(res, response);
          })
          .catch((error: unknown) => {
            log(`local-app: ${String(error)}`);
            if (!res.headersSent) reply(500, "application/json", '{"error":"internal"}');
            else res.destroy();
          });
        return;
      }
      let key = "";
      try {
        if (url.startsWith(prefix)) key = decodeURIComponent(url.slice(prefix.length).split("?")[0] ?? "");
      } catch {
        // Malformed percent-encoding names no file.
      }
      loadModules().then(
        ({ isContentKey }) => {
          if (!root || !isContentKey(key)) {
            reply(404, "application/json", '{"error":"not_found"}');
            return;
          }
          readFile(path.join(root, ...key.split("/"))).then(
            (data) => {
              reply(200, key.endsWith(".webp") ? "image/webp" : "application/json; charset=utf-8", data);
            },
            () => {
              reply(404, "application/json", '{"error":"not_found"}');
            },
          );
        },
        (error: unknown) => {
          log(`local-content: ${String(error)}`);
          reply(500, "application/json", '{"error":"internal"}');
        },
      );
    };
  return {
    name: "local-content",
    apply: "serve",
    configureServer(server) {
      const load = async (): Promise<Modules> => {
        const content = (await server.ssrLoadModule("@/shared/content.ts")) as typeof Content;
        const app = (await server.ssrLoadModule("@/shared/appRoutes.ts")) as typeof AppRoutes;
        return { isContentKey: content.isContentKey, handleAppRoute: app.handleAppRoute };
      };
      server.middlewares.use(
        middleware(load, (m) => {
          server.config.logger.error(m);
        }),
      );
    },
    configurePreviewServer(server) {
      let loaded: Promise<Modules> | null = null;
      const options = { configFile: false as const, logLevel: "error" as const, resolve: { alias } };
      const load = () =>
        (loaded ??= Promise.all([
          runnerImport<typeof Content>(here("shared/content.ts"), options),
          runnerImport<typeof AppRoutes>(here("shared/appRoutes.ts"), options),
        ]).then(([content, app]) => ({
          isContentKey: content.module.isContentKey,
          handleAppRoute: app.module.handleAppRoute,
        })));
      server.middlewares.use(
        middleware(load, (m) => {
          server.config.logger.error(m);
        }),
      );
    },
  };
}

/**
 * Object reader for the app download routes over a local folder laid out like the bucket: a key's slash
 * separated parts are joined under `root`. Without a folder every object is missing.
 */
function folderReader(root: string | undefined): AppRoutes.ObjectReader {
  return async (key, method) => {
    if (!root) return { kind: "missing" };
    const file = path.join(root, ...key.split("/"));
    try {
      const info = await stat(file);
      if (!info.isFile()) return { kind: "missing" };
      // Node's web stream type is structurally the DOM one the handlers expect; the libraries name them apart.
      const body =
        method === "HEAD"
          ? null
          : (Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>);
      return { kind: "found", body, size: info.size };
    } catch {
      return { kind: "missing" };
    }
  };
}

/** Writes a web `Response` to a Node server response, streaming the body. */
async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>);
  await new Promise<void>((resolve, reject) => {
    body.on("error", reject);
    res.on("finish", resolve);
    res.on("close", resolve);
    body.pipe(res);
  });
}

/** Every file under `dir`, as paths relative to it with forward slashes. */
async function listFiles(dir: string, base = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(dir, rel)));
    else out.push(rel);
  }
  return out;
}

/** Built files the service worker doesn't precache: maps, the worker itself, Workers config and index.html (cached as `/`). */
const notPrecached = (file: string) =>
  file.endsWith(".map") ||
  file === "sw.js" ||
  file === "index.html" ||
  file === "_headers" ||
  file === "_redirects" ||
  file.startsWith(".well-known/");

/**
 * Production builds only: once the app is written to the output folder, builds `src/sw/sw.ts` as a classic
 * script at `<outDir>/sw.js`, with `__PRECACHE__` set to the list of built files to precache and a revision
 * that hashes index.html and each of those files with its path. Any change to the app, its assets or the public
 * files therefore gives a new revision, a new worker script and a fresh shell cache.
 *
 * The revision is then written into index.html as a build marker, `<meta name="app-build" content="…">`, so
 * a worker can tell whether an index.html belongs to its own build (`readBuildMarker` in src/sw/routing.ts
 * reads this exact format). The revision is hashed over index.html before the marker is added, so the
 * marker doesn't depend on itself.
 */
function serviceWorker(): Plugin {
  let outDir = "";
  return {
    name: "service-worker",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const files = (await listFiles(outDir)).filter((file) => !notPrecached(file)).sort();
      const hash = createHash("sha256");
      for (const file of ["index.html", ...files]) {
        hash.update(file);
        hash.update(
          createHash("sha256")
            .update(await readFile(path.join(outDir, file)))
            .digest(),
        );
      }
      const precache = { revision: hash.digest("hex").slice(0, 16), urls: files.map((file) => `/${file}`) };
      const indexPath = path.join(outDir, "index.html");
      const html = await readFile(indexPath, "utf8");
      if (!html.includes("</head>")) throw new Error("index.html has no </head> for the build marker");
      await writeFile(
        indexPath,
        html.replace(
          "</head>",
          `  <meta name="app-build" content="${precache.revision}">
  </head>`,
        ),
      );
      await build({
        configFile: false,
        logLevel: "warn",
        publicDir: false,
        resolve: { alias },
        define: { __PRECACHE__: JSON.stringify(precache) },
        build: {
          outDir,
          emptyOutDir: false,
          copyPublicDir: false,
          sourcemap: false,
          lib: {
            entry: here("src/sw/sw.ts"),
            formats: ["iife"],
            name: "serviceWorker",
            fileName: () => "sw.js",
          },
        },
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), localContent(), serviceWorker()],
  resolve: { alias },
  build: {
    outDir: "dist",
    sourcemap: true,
    // Fonts stay separate files, never inlined as data: URLs: the Content Security Policy allows fonts only from
    // the app's own origin, and the service worker precaches them as files.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
  },
  // Class names are used from TypeScript as `styles.camelCase`; this must match the `--camelCase` option of the
  // `css:types` script that generates the typings.
  css: { modules: { localsConvention: "camelCaseOnly" } },
  test: {
    // Worker tests run in Node; app tests opt into jsdom per file with a `@vitest-environment jsdom` comment.
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}", "worker/**/*.test.ts", "shared/**/*.test.ts"],
    // The Workers runtime module doesn't exist in Node; tests use a stand-in base class.
    alias: { "cloudflare:workers": here("worker/test-runtime.ts") },
  },
});
