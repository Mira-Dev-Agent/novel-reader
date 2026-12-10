import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { teamOrigin, withFrameSrc } from "@/scripts/frame-src.ts";

const committed = readFileSync(path.resolve(import.meta.dirname, "..", "public", "_headers"), "utf8");
const policy = (headers: string) => /Content-Security-Policy: (.*)/.exec(headers)?.[1] ?? "";

describe("teamOrigin", () => {
  it("is null when the setting is unset or blank", () => {
    expect(teamOrigin(undefined)).toBeNull();
    expect(teamOrigin("")).toBeNull();
    expect(teamOrigin("  ")).toBeNull();
  });

  it("accepts a bare https origin, with or without a trailing slash, trimming surrounding whitespace", () => {
    expect(teamOrigin("https://team.example.test")).toBe("https://team.example.test");
    expect(teamOrigin("https://team.example.test/")).toBe("https://team.example.test");
    expect(teamOrigin(" https://team.example.test ")).toBe("https://team.example.test");
    // A stored secret may end in a newline.
    expect(teamOrigin("https://team.example.test\n")).toBe("https://team.example.test");
    expect(teamOrigin("\t https://team.example.test/\r\n")).toBe("https://team.example.test");
    expect(teamOrigin("https://TEAM.example.test")).toBe("https://team.example.test");
  });

  it("fails the build on anything else", () => {
    for (const bad of [
      "team.example.test",
      "http://team.example.test",
      "https://team.example.test/path",
      "https://team.example.test?x=1",
      "https://team.example.test#x",
      "https://user@team.example.test",
      "https://team.example.test; script-src *",
      "https://team.example.test 'unsafe-inline'",
      "https://*.example.test",
      "https://team.example.test;",
      "https://team.example.test.",
      "https://team.example.test:8443",
      "https://-team.example.test",
      "https://team..example.test",
      "https://[::1]",
      "https://127.0.0.1",
      "https://10.0.0.1/",
      "https://team.example.123",
      "https://xn--tm-ida.example.test%2F",
    ])
      expect(() => teamOrigin(bad), bad).toThrow();
  });
});

describe("withFrameSrc", () => {
  it("keeps the committed policy at frame-src 'self' without a team origin", () => {
    expect(withFrameSrc(committed, null)).toBe(committed);
    expect(policy(committed)).toContain("frame-src 'self';");
    expect(policy(committed)).toContain("frame-ancestors 'none'");
  });

  it("adds the team origin to frame-src only", () => {
    const built = withFrameSrc(committed, "https://team.example.test");
    expect(policy(built)).toContain("frame-src 'self' https://team.example.test;");
    expect(policy(built)).toContain("default-src 'self';");
    expect(policy(built)).toContain("frame-ancestors 'none'");
    expect(built.match(/team\.example\.test/g)).toHaveLength(1);
    expect(built.replace(" https://team.example.test", "")).toBe(committed);
  });

  it("fails when the committed directive is missing or repeated", () => {
    expect(() => withFrameSrc("/*\n  Content-Security-Policy: default-src 'self'\n", null)).toThrow();
    expect(() =>
      withFrameSrc("/*\n  Content-Security-Policy: frame-src 'self'; frame-src 'self'\n", "https://a.test"),
    ).toThrow();
  });
});
