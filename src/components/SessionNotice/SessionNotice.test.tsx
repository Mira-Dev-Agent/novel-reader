// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppHint } from "@/src/appUpdate/hint.ts";
import { strings } from "@/src/lib/i18n.ts";
import { reportConnection } from "@/src/state/connection.ts";
import { EPISODE_KEY } from "@/src/state/session.ts";
import { store } from "@/src/state/store.ts";
import { SessionAnnouncer } from "@/src/components/SessionNotice/SessionNotice.tsx";
import { useDocumentLang } from "@/src/app/useApplySettings.ts";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";

const t = strings("en");

beforeEach(() => {
  setAppHint({ version: "1.1.0", code: 10100 });
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  store.setSettings({ lang: "en" });
  // jsdom has no layout, so it lacks scrollIntoView (the site menu scrolls its current entry into view).
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setAppHint(null);
  reportConnection("online");
});

const expire = () => {
  act(() => {
    reportConnection("session");
  });
};
const menu = () => screen.getByRole("dialog", { name: t.menu, hidden: true });
const openMenu = () => {
  fireEvent.click(screen.getByRole("button", { name: t.menuSignedOut }));
};

describe("expired sign-in in the top bar", () => {
  it("leaves the menu button plain while the connection is fine or only offline", () => {
    render(<TopBar title="Title" />);
    act(() => {
      reportConnection("offline");
    });
    expect(screen.getByRole("button", { name: t.menu })).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.menuSignedOut })).toBeNull();
    expect(within(menu()).queryByRole("button", { name: t.signInAgain, hidden: true })).toBeNull();
  });

  it("marks the menu button, and the menu opens with the message and Sign in again", () => {
    render(<TopBar title="Title" />);
    const button = screen.getByRole("button", { name: t.menu });
    expect(button.className).not.toMatch(/marked/);
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    expire();
    expect(button.className).toMatch(/marked/);
    openMenu();
    expect(within(menu()).getByText(t.sessionNotice)).toBeTruthy();
    expect(within(menu()).getByRole("button", { name: t.signInAgain })).toBeTruthy();
  });

  it("leaves downloads out of the menu's message outside the Android app", () => {
    setAppHint(null);
    render(<TopBar title="Title" />);
    expire();
    openMenu();
    expect(within(menu()).getByText(t.sessionNoticeWeb)).toBeTruthy();
  });

  it("Sign in again ends the renewal cooldown before reloading through the sign-in", () => {
    localStorage.setItem(EPISODE_KEY, "1");
    render(<TopBar title="Title" />);
    expire();
    openMenu();
    // jsdom doesn't navigate; the reload itself is the browser's.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fireEvent.click(within(menu()).getByRole("button", { name: t.signInAgain }));
    expect(localStorage.getItem(EPISODE_KEY)).toBeNull();
  });

  it("opens at the top while expired instead of scrolling to the current entry", () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(
      <TopBar
        title="Title"
        menu={
          <a href="/x" aria-current="page">
            Current
          </a>
        }
      />,
    );
    expire();
    const drawer = menu();
    drawer.scrollTop = 500;
    openMenu();
    expect(drawer.scrollTop).toBe(0);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("moves focus to the close button when a renewal removes the focused Sign in again", () => {
    render(<TopBar title="Title" />);
    expire();
    openMenu();
    const signIn = within(menu()).getByRole("button", { name: t.signInAgain });
    signIn.focus();
    act(() => {
      reportConnection("online");
    });
    expect(signIn.isConnected).toBe(false);
    expect(document.activeElement).toBe(within(menu()).getByRole("button", { name: t.closeMenu }));
    expect(screen.getByRole("button", { name: t.menu })).toBeTruthy();
  });
});

describe("expiry announcement", () => {
  afterEach(() => {
    document.documentElement.lang = "";
  });

  it("keeps one status region, filled when the session expires and emptied when it recovers", () => {
    document.documentElement.lang = "en";
    render(<SessionAnnouncer />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    expire();
    expect(screen.getByRole("status")).toBe(region);
    expect(region.textContent).toBe(t.sessionNotice);
    expect(region.getAttribute("lang")).toBe("en");
    act(() => {
      reportConnection("online");
    });
    expect(region.textContent).toBe("");
  });

  it("speaks the page's interface language, taken from the document, and keeps it during one expiry", () => {
    document.documentElement.lang = "ja";
    render(<SessionAnnouncer />);
    expire();
    const region = screen.getByRole("status");
    expect(region.textContent).toBe(strings("ja").sessionNotice);
    expect(region.getAttribute("lang")).toBe("ja");
    document.documentElement.lang = "en";
    act(() => {
      store.setSettings({ lang: "ja" });
    });
    expect(region.textContent).toBe(strings("ja").sessionNotice);
  });

  it("reads the new page's language when the page and the expiry change in one commit", () => {
    document.documentElement.lang = "ja";
    const Page = ({ lang }: { lang: string }) => {
      useDocumentLang(lang);
      return null;
    };
    const view = (lang: string) => (
      <>
        <SessionAnnouncer />
        <Page lang={lang} />
      </>
    );
    const { rerender } = render(view("ja"));
    act(() => {
      reportConnection("session");
      rerender(view("en"));
    });
    const region = screen.getByRole("status");
    expect(region.getAttribute("lang")).toBe("en");
    expect(region.textContent).toBe(t.sessionNotice);
  });

  it("starts empty and fills the region when mounted while already expired", () => {
    document.documentElement.lang = "en";
    expire();
    render(<SessionAnnouncer />);
    expect(screen.getByRole("status").textContent).toBe(t.sessionNotice);
  });
});
