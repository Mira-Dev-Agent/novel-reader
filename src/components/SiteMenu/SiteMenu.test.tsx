// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type Library } from "@/shared/schema.ts";
import { navigate } from "@/src/lib/router.tsx";
import { LibraryContext } from "@/src/state/library.ts";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";

const library: Library = {
  schemaVersion: SCHEMA_VERSION,
  novels: ["first", "second"].map((slug) => ({
    slug,
    aliases: [],
    title: { en: `Novel ${slug}`, ja: `小説 ${slug}` },
    colors: undefined,
    chapterCount: 1,
    translatedCount: 1,
  })),
};

const renderBar = (extra?: string) =>
  render(
    <LibraryContext value={library}>
      <TopBar title="Title" menu={extra === undefined ? undefined : <p>{extra}</p>} />
    </LibraryContext>,
  );
const menu = () => screen.getByRole("navigation", { name: "Menu", hidden: true });

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  history.replaceState(null, "", "/second/chapters/1");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("site menu", () => {
  it("opens from the bar with Home and the library's novels, marking the current novel", () => {
    renderBar();
    expect(menu().hasAttribute("inert")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(menu().hasAttribute("inert")).toBe(false);
    const nav = within(menu());
    expect(nav.getByRole("link", { name: "Home" }).getAttribute("href")).toBe("/");
    expect(nav.getByRole("link", { name: "Novel first" }).getAttribute("aria-current")).toBeNull();
    expect(nav.getByRole("link", { name: "Novel second" }).getAttribute("aria-current")).toBe("page");
  });

  it("collapses the Library submenu", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    const toggle = within(menu()).getByRole("button", { name: "Library" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(menu()).queryByRole("link", { name: "Novel first" })).toBeNull();
  });

  it("shows page content below the navigation with the Library submenu collapsed", () => {
    renderBar("Chapter list");
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(within(menu()).getByText("Chapter list")).toBeTruthy();
    expect(within(menu()).getByRole("button", { name: "Library" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("closes on Escape, returning focus to the menu button, and on navigation", () => {
    renderBar();
    const button = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(button);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(menu().hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    expect(menu().hasAttribute("inert")).toBe(false);
    act(() => {
      navigate("/first");
    });
    expect(menu().hasAttribute("inert")).toBe(true);
  });
});
