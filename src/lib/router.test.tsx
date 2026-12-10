// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseRoute, routePath } from "@/src/lib/router.tsx";

describe("parseRoute", () => {
  it.each([
    ["/", { page: "library" }],
    ["/downloads", { page: "downloads" }],
    ["/downloads/", { page: "downloads" }],
    ["/sample-novel", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/chapters/017-13.5", { page: "chapter", slug: "sample-novel", id: "017-13.5" }],
    ["/sample-novel/chapters", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/chapters/../x", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/chapters/a/b", { page: "novel", slug: "sample-novel" }],
    ["/Bad_Slug", { page: "library" }],
    ["/%E0%A4%A", { page: "library" }],
  ])("%s", (path, route) => {
    expect(parseRoute(path)).toEqual(route);
  });

  it("round-trips through routePath", () => {
    for (const path of ["/", "/downloads", "/a-b", "/a-b/chapters/001-prologue"])
      expect(routePath(parseRoute(path))).toBe(path);
  });
});
