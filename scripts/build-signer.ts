/**
 * Bundles the signer Lambda (signer/src/handler.ts) into one ES module, `signer/dist/index.mjs`, with its
 * dependencies, including the AWS SDK's STS client, inlined at the versions pinned in package-lock.json. The
 * Lambda runs it as `index.handler` on `nodejs24.x`. This bundle is what the contract test calls and what the
 * deploy job checks, zips and uploads.
 *
 * `npm run signer:build` runs it through scripts/build-signer-cli.ts; tests call `buildSigner` with their own
 * output path.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function buildSigner(outfile = path.join(root, "signer", "dist", "index.mjs")): Promise<string> {
  await build({
    entryPoints: [path.join(root, "signer", "src", "handler.ts")],
    outfile,
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    // `@/` imports resolve from the repository root, as in tsconfig.base.json.
    alias: { "@": root },
    // The bundled AWS SDK is CommonJS and loads Node built-ins with `require`, which an ES module lacks;
    // esbuild's stand-in throws unless a real `require` is in scope, so the banner defines one.
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    minify: false,
    sourcemap: false,
    legalComments: "inline",
    logLevel: "warning",
  });
  return outfile;
}
