// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { navigate } from "@/src/lib/router.tsx";
import { SCROLL_ROOT_ID, saveScroll, savedScroll, scrollRoot } from "@/src/lib/scroll.ts";

afterEach(() => {
  document.body.innerHTML = "";
  history.replaceState(null, "", "/");
});

describe("scroll", () => {
  it("uses the page shell's scroll area when one is mounted", () => {
    expect(scrollRoot()).toBe(document.documentElement);
    const area = document.createElement("div");
    area.id = SCROLL_ROOT_ID;
    document.body.append(area);
    expect(scrollRoot()).toBe(area);
  });

  it("saves the position on the history entry being left", () => {
    const area = document.createElement("div");
    area.id = SCROLL_ROOT_ID;
    document.body.append(area);
    area.scrollTop = 120;
    saveScroll();
    expect(savedScroll()).toBe(area.scrollTop);
    navigate("/novel");
    expect(savedScroll()).toBeNull();
    history.back();
  });

  it("returns a keyed position only for the same key", () => {
    const area = document.createElement("div");
    area.id = SCROLL_ROOT_ID;
    document.body.append(area);
    area.scrollTop = 80;
    saveScroll("001/en");
    expect(savedScroll("001/en")).toBe(area.scrollTop);
    expect(savedScroll("001/ja")).toBeNull();
    saveScroll();
    expect(savedScroll("001/en")).toBeNull();
  });
});
