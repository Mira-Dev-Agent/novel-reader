/**
 * Release checks for the deploy workflow, as functions with an injected `fetch` so they can be tested.
 *
 * `preflight` runs before anything is deployed. It refuses a run whose commit isn't the current head of
 * `main` (a re-run of an older run would otherwise put older code live), whose `package.json` version is lower
 * than the highest published release, or whose CHANGELOG has no non-empty section for that version.
 *
 * `publish` runs after a successful deploy and creates the GitHub release `v<version>` on the deployed
 * commit, with the version's CHANGELOG section as notes. It is idempotent: an existing tag on the same commit
 * with a release means there is nothing to do, and an existing tag on another commit is an error. It marks the
 * release Latest only when no higher version is published. Every GitHub lookup distinguishes "not found"
 * (404) from a failed lookup, which fails the step instead of being read as "missing".
 */

/** A `MAJOR.MINOR.PATCH` version; anything else (prefixes, pre-release or build suffixes) is null. */
export type Version = readonly [number, number, number];

export function parseVersion(text: string): Version | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Negative, zero or positive as `a` is lower than, equal to or higher than `b`. */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export const formatVersion = (v: Version): string => v.join(".");

/**
 * The body of the CHANGELOG section headed `## <version> — <date>` (or `## <version>` alone), trimmed; null
 * when the heading is missing. The section ends at the next `## ` heading or the end of the file.
 */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `## ${version}` || line.startsWith(`## ${version} `));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
}

export interface GitHubContext {
  /** `owner/name`. */
  repo: string;
  token: string;
  /** The commit this run deploys (`GITHUB_SHA`). */
  sha: string;
  fetch: typeof fetch;
  apiUrl?: string;
}

/** Thrown for any check that must stop the workflow; the message is printed as the error. */
export class ReleaseError extends Error {}

type Lookup<T> = { found: true; value: T } | { found: false };

/** GET a GitHub API path: the parsed body, not found on 404, a `ReleaseError` on any other failure. */
async function lookup<T>(ctx: GitHubContext, path: string): Promise<Lookup<T>> {
  let response: Response;
  try {
    response = await ctx.fetch(`${ctx.apiUrl ?? "https://api.github.com"}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${ctx.token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch (error) {
    throw new ReleaseError(`GitHub lookup failed for ${path}: ${String(error)}`);
  }
  if (response.status === 404) return { found: false };
  if (!response.ok)
    throw new ReleaseError(`GitHub lookup failed for ${path}: HTTP ${String(response.status)}`);
  return { found: true, value: (await response.json()) as T };
}

/** The highest published (not draft, not pre-release) `vMAJOR.MINOR.PATCH` release, or null if none. */
export async function highestPublished(ctx: GitHubContext): Promise<Version | null> {
  let highest: Version | null = null;
  for (let page = 1; ; page++) {
    const result = await lookup<{ tag_name: string; draft: boolean; prerelease: boolean }[]>(
      ctx,
      `/repos/${ctx.repo}/releases?per_page=100&page=${String(page)}`,
    );
    if (!result.found) throw new ReleaseError("GitHub lookup failed: the releases list answered 404");
    for (const release of result.value) {
      if (release.draft || release.prerelease || !release.tag_name.startsWith("v")) continue;
      const version = parseVersion(release.tag_name.slice(1));
      if (version && (!highest || compareVersions(version, highest) > 0)) highest = version;
    }
    if (result.value.length < 100) return highest;
  }
}

/** Reads and checks the version and its notes; shared by both steps. */
export function versionAndNotes(packageJson: string, changelog: string): { version: Version; notes: string } {
  const raw = (JSON.parse(packageJson) as { version?: unknown }).version;
  const version = typeof raw === "string" ? parseVersion(raw) : null;
  if (!version) throw new ReleaseError(`package.json version ${JSON.stringify(raw)} isn't MAJOR.MINOR.PATCH`);
  const notes = changelogSection(changelog, formatVersion(version));
  if (notes === null) throw new ReleaseError(`CHANGELOG.md has no section for ${formatVersion(version)}`);
  if (notes === "") throw new ReleaseError(`CHANGELOG.md's section for ${formatVersion(version)} is empty`);
  return { version, notes };
}

/** The commit the tag points at (following an annotated tag to its commit), or null when there is no such tag. */
async function tagCommit(ctx: GitHubContext, tag: string): Promise<string | null> {
  const ref = await lookup<{ object: { sha: string; type: string } }>(
    ctx,
    `/repos/${ctx.repo}/git/ref/tags/${tag}`,
  );
  if (!ref.found) return null;
  // An annotated tag points at a tag object, which points at the commit or at another tag object; a few
  // levels are followed, and anything that isn't a commit in the end fails.
  let target = ref.value.object;
  for (let depth = 0; target.type === "tag"; depth += 1) {
    if (depth >= 5) throw new ReleaseError(`Tag ${tag} nests too many tag objects`);
    const tagObject = await lookup<{ object: { sha: string; type: string } }>(
      ctx,
      `/repos/${ctx.repo}/git/tags/${target.sha}`,
    );
    if (!tagObject.found) throw new ReleaseError(`GitHub lookup failed: tag object for ${tag} answered 404`);
    target = tagObject.value.object;
  }
  if (target.type !== "commit") throw new ReleaseError(`Tag ${tag} points at a ${target.type}, not a commit`);
  return target.sha;
}

/**
 * The pre-deploy check; see the file summary. Returns a line to print on success. Besides the head and version
 * checks, a version whose tag already points at another commit is refused, so every deployed commit can get
 * its own release: shipping new code needs a version bump. The same commit (a re-run) passes.
 */
export async function preflight(ctx: GitHubContext, packageJson: string, changelog: string): Promise<string> {
  const { version } = versionAndNotes(packageJson, changelog);
  const tag = `v${formatVersion(version)}`;
  const head = await lookup<{ object: { sha: string } }>(ctx, `/repos/${ctx.repo}/git/ref/heads/main`);
  if (!head.found) throw new ReleaseError("GitHub lookup failed: refs/heads/main answered 404");
  if (head.value.object.sha !== ctx.sha)
    throw new ReleaseError(
      `This run deploys ${ctx.sha}, but main is now at ${head.value.object.sha}: an older run is not redeployed`,
    );
  const highest = await highestPublished(ctx);
  if (highest && compareVersions(version, highest) < 0)
    throw new ReleaseError(
      `Version ${formatVersion(version)} is lower than the published ${formatVersion(highest)}`,
    );
  const tagged = await tagCommit(ctx, tag);
  if (tagged !== null && tagged !== ctx.sha)
    throw new ReleaseError(`Tag ${tag} already points at ${tagged}: bump the version to deploy ${ctx.sha}`);
  return `Preflight passed for ${formatVersion(version)} at ${ctx.sha}`;
}

/** The post-deploy release; see the file summary. Returns a line to print on success. */
export async function publish(ctx: GitHubContext, packageJson: string, changelog: string): Promise<string> {
  const { version, notes } = versionAndNotes(packageJson, changelog);
  const tag = `v${formatVersion(version)}`;

  const commit = await tagCommit(ctx, tag);
  if (commit !== null && commit !== ctx.sha)
    throw new ReleaseError(`Tag ${tag} already points at ${commit}, not at the deployed ${ctx.sha}`);

  const existing = await lookup<unknown>(ctx, `/repos/${ctx.repo}/releases/tags/${tag}`);
  if (existing.found) return `Release ${tag} already exists for ${ctx.sha}; nothing to do`;

  const highest = await highestPublished(ctx);
  const latest = !highest || compareVersions(version, highest) >= 0;
  let response: Response;
  try {
    response = await ctx.fetch(`${ctx.apiUrl ?? "https://api.github.com"}/repos/${ctx.repo}/releases`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${ctx.token}`,
        "x-github-api-version": "2022-11-28",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: ctx.sha,
        name: formatVersion(version),
        body: notes,
        make_latest: latest ? "true" : "false",
      }),
    });
  } catch (error) {
    throw new ReleaseError(`Creating release ${tag} failed: ${String(error)}`);
  }
  if (!response.ok) throw new ReleaseError(`Creating release ${tag} failed: HTTP ${String(response.status)}`);
  return `Created release ${tag} at ${ctx.sha}${latest ? " (Latest)" : ""}`;
}
