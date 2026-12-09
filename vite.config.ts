import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineConfig, type Plugin } from "vitest/config";
import react from "@vitejs/plugin-react";
import { isContentKey } from "./shared/content.ts";

/**
 * Development only: serves `/api/content/<key>` from a local folder laid out like the bucket, so the app can
 * be run against built content without the Worker. The folder comes from `NOVEL_READER_CONTENT_DIR`; without
 * it the content API answers 404 as it would for missing files. Only valid content keys are served, so a
 * request can't read files outside the folder.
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
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), devContent()],
  build: { outDir: "dist", sourcemap: true },
  // Class names are used from TypeScript as `styles.camelCase`; this must match the `--camelCase` option of the
  // `css:types` script that generates the typings.
  css: { modules: { localsConvention: "camelCaseOnly" } },
  test: {
    // Worker tests run in Node; app tests opt into jsdom per file with a `@vitest-environment jsdom` comment.
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}", "worker/**/*.test.ts", "shared/**/*.test.ts"],
    // The Workers runtime module doesn't exist in Node; tests use a stand-in base class.
    alias: { "cloudflare:workers": path.resolve(import.meta.dirname, "worker/test-runtime.ts") },
  },
});
