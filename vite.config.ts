import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineConfig, type Plugin } from "vitest/config";
import react from "@vitejs/plugin-react";
import type * as Content from "@/shared/content.ts";

const here = (p: string) => path.resolve(import.meta.dirname, p);

/**
 * Development only: serves `/api/content/<key>` from a local folder laid out like the bucket, so the app can
 * be run against built content without the Worker. The folder comes from `NOVEL_READER_CONTENT_DIR`; without
 * it the content API answers 404 as it would for missing files. Only valid content keys are served, so a
 * request can't read files outside the folder.
 *
 * The key check is loaded through the dev server (`ssrLoadModule`) rather than imported here: the config file
 * is bundled before any alias exists, so a static import of `shared/` code, which uses `@/` paths,
 * wouldn't resolve. Vite caches the loaded module, so this costs one load per server start.
 */
function devContent(): Plugin {
  const prefix = "/api/content/";
  return {
    name: "dev-content",
    apply: "serve",
    configureServer(server) {
      const root = process.env.NOVEL_READER_CONTENT_DIR;
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? "";
        if (!url.startsWith("/api/")) {
          next();
          return;
        }
        const reply = (status: number, type: string, body: string | Buffer) => {
          res.statusCode = status;
          res.setHeader("content-type", type);
          res.setHeader("cache-control", "no-store");
          res.end(body);
        };
        let key = "";
        try {
          if (url.startsWith(prefix)) key = decodeURIComponent(url.slice(prefix.length).split("?")[0] ?? "");
        } catch {
          // Malformed percent-encoding names no file.
        }
        void (server.ssrLoadModule("@/shared/content.ts") as Promise<typeof Content>).then(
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
            server.config.logger.error(`dev-content: ${String(error)}`);
            reply(500, "application/json", '{"error":"internal"}');
          },
        );
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), devContent()],
  // Project imports use `@/` (the repository root) instead of relative paths; mirrors `paths` in tsconfig.base.json.
  resolve: {
    alias: [{ find: /^@\//, replacement: here(".") + "/" }],
  },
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
