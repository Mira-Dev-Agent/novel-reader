/** Command-line entry for `npm run signer:build`: bundles the signer into signer/dist/index.mjs. */
import path from "node:path";
import { buildSigner } from "./build-signer.ts";

const out = await buildSigner();
console.log(`Built ${path.relative(process.cwd(), out)}`);
