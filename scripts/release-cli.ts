/**
 * Command line for scripts/release.ts, run by the deploy workflow:
 *   node scripts/release-cli.ts preflight
 *   node scripts/release-cli.ts publish
 * Reads GITHUB_REPOSITORY, GITHUB_SHA and GH_TOKEN from the environment and package.json and CHANGELOG.md from
 * the working directory. A failed check prints a workflow error annotation and exits with status 1.
 */
import { readFileSync } from "node:fs";
import { ReleaseError, preflight, publish, type GitHubContext } from "./release.ts";

const command = process.argv[2];
const repo = process.env.GITHUB_REPOSITORY ?? "";
const sha = process.env.GITHUB_SHA ?? "";
const token = process.env.GH_TOKEN ?? "";

async function main(): Promise<string> {
  if (command !== "preflight" && command !== "publish")
    throw new ReleaseError("usage: release-cli.ts preflight|publish");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(sha) || !token)
    throw new ReleaseError("GITHUB_REPOSITORY, GITHUB_SHA and GH_TOKEN must be set");
  const ctx: GitHubContext = { repo, sha, token, fetch: (input, init) => fetch(input, init) };
  const packageJson = readFileSync("package.json", "utf8");
  const changelog = readFileSync("CHANGELOG.md", "utf8");
  return command === "preflight"
    ? preflight(ctx, packageJson, changelog)
    : publish(ctx, packageJson, changelog);
}

main().then(
  (line) => {
    console.log(line);
  },
  (error: unknown) => {
    const message = error instanceof ReleaseError ? error.message : `Unexpected failure: ${String(error)}`;
    console.log(`::error::${message}`);
    process.exit(1);
  },
);
