// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseRoute, routePath } from "./router.tsx";

describe("parseRoute", () => {
  it.each([
    ["/", { page: "library" }],
    ["/arasa-vtuber", { page: "novel", slug: "arasa-vtuber" }],
    ["/arasa-vtuber/", { page: "novel", slug: "arasa-vtuber" }],
    ["/arasa-vtuber/chapters/017-13.5", { page: "chapter", slug: "arasa-vtuber", id: "017-13.5" }],
    ["/arasa-vtuber/chapters", { page: "novel", slug: "arasa-vtuber" }],
    ["/arasa-vtuber/chapters/../x", { page: "novel", slug: "arasa-vtuber" }],
    ["/arasa-vtuber/chapters/a/b", { page: "novel", slug: "arasa-vtuber" }],
    ["/Bad_Slug", { page: "library" }],
    ["/%E0%A4%A", { page: "library" }],
  ])("%s", (path, route) => {
    expect(parseRoute(path)).toEqual(route);
  });

  it("round-trips through routePath", () => {
    for (const path of ["/", "/a-b", "/a-b/chapters/001-prologue"])
      expect(routePath(parseRoute(path))).toBe(path);
  });
});
