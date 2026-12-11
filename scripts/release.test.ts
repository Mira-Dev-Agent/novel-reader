import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ReleaseError,
  changelogSection,
  compareVersions,
  parseVersion,
  preflight,
  publish,
  type GitHubContext,
} from "@/scripts/release.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const pkg = (version: string) => JSON.stringify({ name: "x", version });
const CHANGELOG = [
  "# Changelog",
  "",
  "## 1.8.0 — 2026-12-11",
  "",
  "- **New:** a thing.",
  "",
  "## 1.7.0 — 2026-12-10",
  "",
  "- Older.",
  "",
  "## 1.6.0 — 2026-12-09",
  "",
  "## 1.5.0",
  "- Last.",
].join("\n");

describe("versions", () => {
  it("accepts only MAJOR.MINOR.PATCH", () => {
    expect(parseVersion("1.8.0")).toEqual([1, 8, 0]);
    for (const bad of ["v1.8.0", "1.8", "1.8.0-rc.1", "01.2.3", "1.8.0 ", ""])
      expect(parseVersion(bad)).toBeNull();
  });

  it("orders numerically", () => {
    expect(compareVersions([1, 10, 0], [1, 9, 9])).toBeGreaterThan(0);
    expect(compareVersions([1, 7, 1], [1, 7, 1])).toBe(0);
    expect(compareVersions([0, 9, 0], [1, 0, 0])).toBeLessThan(0);
  });
});

describe("changelogSection", () => {
  it("returns the section up to the next heading", () => {
    expect(changelogSection(CHANGELOG, "1.8.0")).toBe("- **New:** a thing.");
    expect(changelogSection(CHANGELOG, "1.7.0")).toBe("- Older.");
  });

  it("handles the last section, an empty one and a missing one", () => {
    expect(changelogSection(CHANGELOG, "1.5.0")).toBe("- Last.");
    expect(changelogSection(CHANGELOG, "1.6.0")).toBe("");
    expect(changelogSection(CHANGELOG, "1.4.0")).toBeNull();
  });

  it("doesn't take 1.8.0's heading for 1.8.0x-style prefixes", () => {
    expect(changelogSection("## 1.8.01 — x\n- no", "1.8.0")).toBeNull();
  });

  it("finds the current version in the real CHANGELOG", () => {
    const real = readFileSync(path.resolve(import.meta.dirname, "..", "CHANGELOG.md"), "utf8");
    const version = (
      JSON.parse(readFileSync(path.resolve(import.meta.dirname, "..", "package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    expect(changelogSection(real, version)).toBeTruthy();
  });
});

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** A fake GitHub API: `routes` maps a path (without the API origin) to its answer; anything else is 404. */
function github(routes: Record<string, Route>, posts: unknown[] = []): GitHubContext {
  const fetchFake = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = href.replace("https://api.github.com", "");
    if (init?.method === "POST") {
      posts.push(JSON.parse(init.body as string));
      return Promise.resolve(new Response("{}", { status: 201 }));
    }
    const route = routes[url];
    return Promise.resolve(route ? route(url, init) : new Response("{}", { status: 404 }));
  });
  return { repo: "o/r", token: "t", sha: SHA, fetch: fetchFake };
}

const json = (body: unknown) => () => Response.json(body);
const releases = (...tags: string[]) =>
  json(tags.map((tag_name) => ({ tag_name, draft: false, prerelease: false })));
const LIST = "/repos/o/r/releases?per_page=100&page=1";
const HEAD = "/repos/o/r/git/ref/heads/main";

describe("preflight", () => {
  it("passes for the head of main at or above the highest release", async () => {
    const ctx = github({ [HEAD]: json({ object: { sha: SHA } }), [LIST]: releases("v1.7.0", "v1.5.0") });
    await expect(preflight(ctx, pkg("1.8.0"), CHANGELOG)).resolves.toContain("1.8.0");
    const same = github({ [HEAD]: json({ object: { sha: SHA } }), [LIST]: releases("v1.8.0") });
    await expect(preflight(same, pkg("1.8.0"), CHANGELOG)).resolves.toContain("1.8.0");
  });

  it("refuses an older run once main has moved on", async () => {
    const ctx = github({ [HEAD]: json({ object: { sha: OTHER } }), [LIST]: releases() });
    await expect(preflight(ctx, pkg("1.8.0"), CHANGELOG)).rejects.toThrow(/older run is not redeployed/);
  });

  it("refuses a version below the highest published, ignoring drafts and pre-releases", async () => {
    const ctx = github({
      [HEAD]: json({ object: { sha: SHA } }),
      [LIST]: json([
        { tag_name: "v1.9.0", draft: false, prerelease: false },
        { tag_name: "v2.0.0", draft: true, prerelease: false },
        { tag_name: "v3.0.0", draft: false, prerelease: true },
      ]),
    });
    await expect(preflight(ctx, pkg("1.8.0"), CHANGELOG)).rejects.toThrow(/lower than the published 1.9.0/);
  });

  it("refuses a bad version or missing or empty notes", async () => {
    const ctx = github({ [HEAD]: json({ object: { sha: SHA } }), [LIST]: releases() });
    await expect(preflight(ctx, pkg("1.8"), CHANGELOG)).rejects.toThrow(/isn't MAJOR.MINOR.PATCH/);
    await expect(preflight(ctx, pkg("1.4.0"), CHANGELOG)).rejects.toThrow(/no section/);
    await expect(preflight(ctx, pkg("1.6.0"), CHANGELOG)).rejects.toThrow(/is empty/);
  });

  it("refuses new code at a version already tagged on another commit, but passes a re-run of that commit", async () => {
    const TAG = "/repos/o/r/git/ref/tags/v1.8.0";
    const second = github({
      [HEAD]: json({ object: { sha: SHA } }),
      [LIST]: releases("v1.8.0"),
      [TAG]: json({ object: { sha: OTHER, type: "commit" } }),
    });
    await expect(preflight(second, pkg("1.8.0"), CHANGELOG)).rejects.toThrow(/bump the version/);
    const rerun = github({
      [HEAD]: json({ object: { sha: SHA } }),
      [LIST]: releases("v1.8.0"),
      [TAG]: json({ object: { sha: SHA, type: "commit" } }),
    });
    await expect(preflight(rerun, pkg("1.8.0"), CHANGELOG)).resolves.toContain("1.8.0");
  });

  it("fails on a lookup error instead of reading it as missing", async () => {
    const ctx = github({
      [HEAD]: json({ object: { sha: SHA } }),
      [LIST]: () => new Response("", { status: 502 }),
    });
    await expect(preflight(ctx, pkg("1.8.0"), CHANGELOG)).rejects.toBeInstanceOf(ReleaseError);
  });
});

describe("publish", () => {
  const TAG = "/repos/o/r/git/ref/tags/v1.8.0";
  const RELEASE = "/repos/o/r/releases/tags/v1.8.0";

  it("creates the release on the deployed commit, as Latest, with the section as notes", async () => {
    const posts: unknown[] = [];
    const ctx = github({ [LIST]: releases("v1.7.0") }, posts);
    await expect(publish(ctx, pkg("1.8.0"), CHANGELOG)).resolves.toContain("(Latest)");
    expect(posts).toEqual([
      {
        tag_name: "v1.8.0",
        target_commitish: SHA,
        name: "1.8.0",
        body: "- **New:** a thing.",
        make_latest: "true",
      },
    ]);
  });

  it("doesn't mark a lower version Latest", async () => {
    const posts: unknown[] = [];
    const ctx = github({ [LIST]: releases("v1.9.0") }, posts);
    await publish(ctx, pkg("1.8.0"), CHANGELOG);
    expect(posts).toEqual([expect.objectContaining({ make_latest: "false" })]);
  });

  it("does nothing on a re-run for the same commit", async () => {
    const posts: unknown[] = [];
    const ctx = github(
      { [TAG]: json({ object: { sha: SHA, type: "commit" } }), [RELEASE]: json({ id: 1 }) },
      posts,
    );
    await expect(publish(ctx, pkg("1.8.0"), CHANGELOG)).resolves.toMatch(/nothing to do/);
    expect(posts).toEqual([]);
  });

  it("refuses a tag on another commit, also through an annotated tag", async () => {
    const lightweight = github({ [TAG]: json({ object: { sha: OTHER, type: "commit" } }) });
    await expect(publish(lightweight, pkg("1.8.0"), CHANGELOG)).rejects.toThrow(/already points at/);
    const annotated = github({
      [TAG]: json({ object: { sha: "c".repeat(40), type: "tag" } }),
      [`/repos/o/r/git/tags/${"c".repeat(40)}`]: json({ object: { sha: OTHER, type: "commit" } }),
    });
    await expect(publish(annotated, pkg("1.8.0"), CHANGELOG)).rejects.toThrow(/already points at/);
  });

  it("follows nested annotated tags to the commit, and refuses a tag on something else", async () => {
    const outer = "c".repeat(40);
    const inner = "d".repeat(40);
    const nested = github({
      [TAG]: json({ object: { sha: outer, type: "tag" } }),
      [`/repos/o/r/git/tags/${outer}`]: json({ object: { sha: inner, type: "tag" } }),
      [`/repos/o/r/git/tags/${inner}`]: json({ object: { sha: SHA, type: "commit" } }),
      [RELEASE]: json({ id: 1 }),
    });
    await expect(publish(nested, pkg("1.8.0"), CHANGELOG)).resolves.toMatch(/nothing to do/);
    const blob = github({
      [TAG]: json({ object: { sha: outer, type: "tag" } }),
      [`/repos/o/r/git/tags/${outer}`]: json({ object: { sha: SHA, type: "blob" } }),
    });
    await expect(publish(blob, pkg("1.8.0"), CHANGELOG)).rejects.toThrow(/not a commit/);
  });

  it("creates the release for an existing tag on the deployed commit", async () => {
    const posts: unknown[] = [];
    const ctx = github({ [TAG]: json({ object: { sha: SHA, type: "commit" } }), [LIST]: releases() }, posts);
    await publish(ctx, pkg("1.8.0"), CHANGELOG);
    expect(posts).toHaveLength(1);
  });

  it("fails on a lookup error instead of reading it as missing", async () => {
    const ctx = github({ [TAG]: () => new Response("", { status: 500 }) });
    await expect(publish(ctx, pkg("1.8.0"), CHANGELOG)).rejects.toThrow(/HTTP 500/);
  });
});
