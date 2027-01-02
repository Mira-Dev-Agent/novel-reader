import { describe, expect, it } from "vitest";
import { entryKey, hostOf, isChapterId, isSlug, safeColor, safeHref } from "@/src/lib/safe.ts";

describe("point-of-use checks", () => {
  it("keeps only absolute https links", () => {
    expect(safeHref("https://example.com/a")).toBe("https://example.com/a");
    for (const bad of [
      "javascript:alert(1)",
      "http://example.com",
      "https:example.com",
      "//example.com",
      5,
      null,
    ])
      expect(safeHref(bad)).toBeUndefined();
    expect(hostOf("https://www.example.com/x")).toBe("example.com");
    expect(hostOf("javascript:alert(1)")).toBeUndefined();
  });

  it("keeps only #rrggbb colours", () => {
    expect(safeColor("#a1B2c3")).toBe("#a1B2c3");
    for (const bad of ["red", "#fff", "#000000; background: url(x)", "url(x)", 0])
      expect(safeColor(bad)).toBeUndefined();
  });

  it("accepts only key segments that can't leave their folder", () => {
    expect(isSlug("my-novel")).toBe(true);
    for (const bad of ["../x", "a/b", "", "A", "x".repeat(65), 3]) expect(isSlug(bad)).toBe(false);
    expect(isChapterId("001.5")).toBe(true);
    for (const bad of ["../001", "a b", "", null]) expect(isChapterId(bad)).toBe(false);
  });

  it("gives entries without a string slug a key from their position", () => {
    expect(entryKey({ slug: "a" }, 0)).toBe("a");
    expect(entryKey({ slug: 1 }, 2)).toBe("#2");
    expect(entryKey(null, 3)).toBe("#3");
  });
});
