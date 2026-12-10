// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, type Library } from "@/shared/schema.ts";
import { navigate } from "@/src/lib/router.tsx";
import { LibraryContext } from "@/src/state/library.ts";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { setAppHint } from "@/src/appUpdate/hint.ts";

// Unless a test says otherwise, the page runs inside the Android app, where downloads and stored copies are
// available (offline/enabled.ts).
const IN_APP = { version: "1.1.0", code: 10100 };
beforeEach(() => {
  setAppHint(IN_APP);
});
afterEach(() => {
  setAppHint(null);
});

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
const menu = () => screen.getByRole("dialog", { name: "Menu", hidden: true });

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  history.replaceState(null, "", "/second/chapters/1");
  // jsdom has no layout, so it lacks scrollIntoView.
  Element.prototype.scrollIntoView = () => undefined;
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

  it("closes when a link to the page already shown is chosen, returning focus to the menu button", () => {
    renderBar();
    const button = screen.getByRole("button", { name: "Menu" });
    history.replaceState(null, "", "/second");
    fireEvent.click(button);
    fireEvent.click(within(menu()).getByRole("link", { name: "Novel second" }));
    expect(location.pathname).toBe("/second");
    expect(menu().hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("keeps Tab inside the open menu", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    const close = within(menu()).getByRole("button", { name: "Close menu" });
    // The Downloads link is the drawer's last control.
    const last = within(menu()).getByRole("link", { name: "Downloads" });
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("has no Downloads link outside the Android app", () => {
    setAppHint(null);
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(within(menu()).getByRole("link", { name: "Home" })).toBeTruthy();
    expect(within(menu()).queryByRole("link", { name: "Downloads" })).toBeNull();
  });

  for (const [where, hint, current] of [
    ["outside the Android app, where that address shows the library", null, "Home"],
    ["inside the Android app", IN_APP, "Downloads"],
  ] as const) {
    for (const address of ["/downloads", "/downloads/"]) {
      it(`marks only ${current} current at ${address} ${where}`, () => {
        setAppHint(hint);
        history.replaceState(null, "", address);
        renderBar();
        fireEvent.click(screen.getByRole("button", { name: "Menu" }));
        const marked = within(menu())
          .getAllByRole("link")
          .filter((link) => link.getAttribute("aria-current") === "page");
        expect(marked.map((link) => link.textContent)).toEqual([current]);
      });
    }
  }

  it("says when the library couldn't load", () => {
    render(
      <LibraryContext value="error">
        <TopBar title="Title" />
      </LibraryContext>,
    );
    expect(within(menu()).getByText("Couldn't load the library.")).toBeTruthy();
  });
});

describe("top bar app name", () => {
  it("links to the library from other pages", () => {
    renderBar();
    const banner = screen.getByRole("banner");
    expect(within(banner).getByRole("link", { name: "Arc's Library" }).getAttribute("href")).toBe("/");
  });

  it("isn't repeated where the page title is the app name", () => {
    render(
      <LibraryContext value={library}>
        <TopBar title="Arc's Library" />
      </LibraryContext>,
    );
    expect(within(screen.getByRole("banner")).queryByRole("link", { name: "Arc's Library" })).toBeNull();
  });
});
