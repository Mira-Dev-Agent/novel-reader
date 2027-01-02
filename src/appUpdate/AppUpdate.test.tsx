// @vitest-environment jsdom
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppHint } from "@/src/appUpdate/hint.ts";
import { CHECK_INTERVAL_MS, LAST_CHECK_KEY, checkDaily, resetAppUpdate } from "@/src/appUpdate/state.ts";
import {
  fakeAppServer,
  manifestFor,
  opaqueRedirect,
  type FakeAppServer,
} from "@/src/appUpdate/testServer.ts";
import { Notices } from "@/src/components/Notices/Notices.tsx";
import { SiteMenu } from "@/src/components/SiteMenu/SiteMenu.tsx";
import { SettingsSheet } from "@/src/components/SettingsSheet/SettingsSheet.tsx";
import { strings } from "@/src/lib/i18n.ts";
import { reportConnection } from "@/src/state/connection.ts";
import { Denial, memoryDenialBackend, setDenial } from "@/src/state/denial.ts";
import { store } from "@/src/state/store.ts";

const t = strings("en");
// Text queries match the visible notices; the Settings row's screen-reader announcer repeats their text.
configure({ defaultIgnore: "script, style, [data-announcer]" });
const APK_A = new Uint8Array([1, 2, 3, 4]);
const APK_B = new Uint8Array([5, 6, 7, 8, 9]);
const APK_C = new Uint8Array([3, 3, 3]);
const A_110 = await manifestFor("1.1.0", APK_A);
const B_120 = await manifestFor("1.2.0", APK_B);
const C_100 = await manifestFor("1.0.0", APK_C);

let server: FakeAppServer;
let saved: string[];

function renderApp() {
  return render(
    <>
      <Notices />
      <SiteMenu id="site-menu" open onClose={() => undefined} />
      <SettingsSheet open toggle={{ current: null }} onClose={() => undefined} />
    </>,
  );
}

/** Requests to the app routes (the store's sync requests reach the same stand-in). */
const appRequests = () => server.requests.filter((path) => path.startsWith("/api/app/"));

/** Waits for pending requests and the state updates after them. */
async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  // jsdom has no layout, so it lacks scrollIntoView (the site menu scrolls its current entry into view).
  Element.prototype.scrollIntoView = () => undefined;
  store.setSettings({ lang: "en" });
  reportConnection("online");
  setDenial(new Denial(memoryDenialBackend()));
  localStorage.clear();
  saved = [];
  resetAppUpdate((_blob, name) => {
    saved.push(name);
  });
  server = fakeAppServer(A_110, APK_A);
  vi.stubGlobal("fetch", server.fetch);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  setAppHint(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("app update notice", () => {
  it("shows an available update inside the app, with Update and Later", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await act(() => checkDaily());
    expect(screen.getByText(t.appUpdateAvailable("1.1.0"))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.later }));
    expect(screen.queryByText(t.appUpdateAvailable("1.1.0"))).toBeNull();
  });

  it("downloads the checked APK on Update", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await act(() => checkDaily());
    fireEvent.click(screen.getByRole("button", { name: t.update }));
    expect(screen.getByText(t.appUpdatePhases.checking)).toBeTruthy();
    await flush();
    expect(saved).toEqual(["arcanum-1.1.0.apk"]);
    expect(screen.getByText(t.appUpdateSaved("1.1.0"))).toBeTruthy();
  });

  it("checks at most once a day", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    const now = 1_800_000_000_000;
    await checkDaily(() => now);
    await checkDaily(() => now + CHECK_INTERVAL_MS - 1);
    expect(appRequests()).toEqual(["/api/app/android/latest"]);
    expect(JSON.parse(localStorage.getItem(LAST_CHECK_KEY) ?? "null")).toEqual({ at: now });
    await checkDaily(() => now + CHECK_INTERVAL_MS);
    expect(appRequests()).toHaveLength(2);
  });

  it("counts a failed check as the day's automatic check", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    const now = 1_800_000_000_000;
    server.next.latest = () => {
      throw new TypeError("Failed to fetch");
    };
    await checkDaily(() => now);
    // The page becoming visible again, soon and much later the same day.
    await checkDaily(() => now + 1000);
    await checkDaily(() => now + CHECK_INTERVAL_MS - 1);
    expect(appRequests()).toEqual(["/api/app/android/latest"]);
    expect(JSON.parse(localStorage.getItem(LAST_CHECK_KEY) ?? "null")).toEqual({ at: now });
    await checkDaily(() => now + CHECK_INTERVAL_MS);
    expect(appRequests()).toHaveLength(2);
  });

  it("keeps the on-demand check available after a failed automatic one", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await flush();
    server.next.latest = () => {
      throw new TypeError("Failed to fetch");
    };
    await act(() => checkDaily());
    fireEvent.click(screen.getByRole("button", { name: t.checkForAppUpdate }));
    await flush();
    expect(screen.getByText(t.appUpdateTitle("1.1.0"))).toBeTruthy();
  });

  it("doesn't check again when storage takes reads but refuses writes", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    const now = 1_800_000_000_000;
    // A record from two days ago, so a check is due; then every write fails (a full quota).
    localStorage.setItem(LAST_CHECK_KEY, JSON.stringify({ at: now - 2 * CHECK_INTERVAL_MS }));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await checkDaily(() => now);
    await checkDaily(() => now + 1000);
    expect(appRequests()).toEqual(["/api/app/android/latest"]);
  });

  it("sends one request when load and visibility ask together", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    await Promise.all([checkDaily(), checkDaily(), checkDaily()]);
    expect(appRequests()).toEqual(["/api/app/android/latest"]);
  });

  it("drops a background result that a check and Later overtook", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await flush();
    let answer: () => void = () => undefined;
    server.next.latest = () =>
      new Promise<Response>((resolve) => {
        answer = () => {
          resolve(Response.json(A_110));
        };
      });
    const before = appRequests().length;
    const daily = checkDaily();
    await flush();
    expect(appRequests()).toHaveLength(before + 1);
    // The on-demand check answers first, and its prompt is put off with Later.
    fireEvent.click(screen.getByRole("button", { name: t.checkForAppUpdate }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: t.later }));
    expect(screen.queryByText(t.appUpdateTitle("1.1.0"))).toBeNull();
    answer();
    await act(() => daily);
    await flush();
    expect(screen.queryByText(t.appUpdateAvailable("1.1.0"))).toBeNull();
    expect(screen.queryByText(t.appUpdateTitle("1.1.0"))).toBeNull();
  });

  it("refreshes an open notice from the next daily check, and clears it after a rollback", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    const now = Date.now() + 2 * CHECK_INTERVAL_MS;
    await act(() => checkDaily(() => now));
    expect(screen.getByText(t.appUpdateAvailable("1.1.0"))).toBeTruthy();
    // A newer release replaced it while the notice stayed open.
    server.latest = B_120;
    await act(() => checkDaily(() => now + CHECK_INTERVAL_MS));
    expect(screen.queryByText(t.appUpdateAvailable("1.1.0"))).toBeNull();
    expect(screen.getByText(t.appUpdateAvailable("1.2.0"))).toBeTruthy();
    // Then the release was rolled back to the installed version.
    server.latest = C_100;
    await act(() => checkDaily(() => now + 2 * CHECK_INTERVAL_MS));
    expect(screen.queryByText(t.appUpdateAvailable("1.2.0"))).toBeNull();
    expect(screen.queryByText(t.appUpdateAvailable("1.0.0"))).toBeNull();
  });

  it("leaves an on-demand prompt as it is when a daily check finds another version", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: t.checkForAppUpdate }));
    await flush();
    expect(screen.getByText(t.appUpdateTitle("1.1.0"))).toBeTruthy();
    server.latest = B_120;
    await act(() => checkDaily(() => Date.now() + 2 * CHECK_INTERVAL_MS));
    expect(screen.getByText(t.appUpdateTitle("1.1.0"))).toBeTruthy();
    expect(screen.queryByText(t.appUpdateAvailable("1.2.0"))).toBeNull();
  });

  it("doesn't check outside the app, or when the installed version is current", async () => {
    render(<Notices />);
    await act(() => checkDaily());
    expect(appRequests()).toEqual([]);
    expect(screen.queryByText(t.appUpdateAvailable("1.1.0"))).toBeNull();

    setAppHint({ version: "1.1.0", code: 10100 });
    await act(() => checkDaily());
    expect(screen.queryByText(t.appUpdateAvailable("1.1.0"))).toBeNull();
  });

  it("fails cleanly and offers Sign in again when the session expires during the download", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await act(() => checkDaily());
    server.next.apk = opaqueRedirect;
    fireEvent.click(screen.getByRole("button", { name: t.update }));
    await flush();
    expect(saved).toEqual([]);
    expect(screen.getByText(t.appUpdateErrors.session)).toBeTruthy();
    // The site menu (whose button the top bar marks) opens with Sign in again.
    const menu = screen.getByRole("dialog", { name: t.menu });
    expect(within(menu).getByRole("button", { name: t.signInAgain })).toBeTruthy();
  });

  it("fails cleanly and offers Sign in again when the session expires during the check", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await flush();
    server.next.latest = opaqueRedirect;
    fireEvent.click(screen.getByRole("button", { name: t.checkForAppUpdate }));
    await flush();
    expect(saved).toEqual([]);
    expect(screen.getByText(t.appUpdateErrors.session)).toBeTruthy();
    // The site menu (whose button the top bar marks) opens with Sign in again.
    const menu = screen.getByRole("dialog", { name: t.menu });
    expect(within(menu).getByRole("button", { name: t.signInAgain })).toBeTruthy();
  });
});

describe("Settings app row", () => {
  it("offers the newest APK in any browser, without the in-app check", async () => {
    renderApp();
    await flush();
    expect(screen.getByText(t.androidApp)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.checkForAppUpdate })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.downloadApp("1.1.0") }));
    await flush();
    expect(saved).toEqual(["arcanum-1.1.0.apk"]);
  });

  it("asks again before downloading a version published after the row loaded", async () => {
    renderApp();
    await flush();
    server.latest = B_120;
    server.apk = APK_B;
    fireEvent.click(screen.getByRole("button", { name: t.downloadApp("1.1.0") }));
    await flush();
    expect(saved).toEqual([]);
    expect(screen.getByText(t.appUpdateTitle("1.2.0"))).toBeTruthy();
    expect(screen.getByText(t.appUpdateConfirm)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.update }));
    await flush();
    expect(saved).toEqual(["arcanum-1.2.0.apk"]);
  });

  it("reinstalls the installed version from Settings", async () => {
    setAppHint({ version: "1.1.0", code: 10100 });
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: t.downloadApp("1.1.0") }));
    await flush();
    expect(saved).toEqual(["arcanum-1.1.0.apk"]);
  });

  it("doesn't offer a published version older than the installed one", async () => {
    // Installed 1.2.0; the release was rolled back to 1.1.0 before Settings opened.
    setAppHint({ version: "1.2.0", code: 10200 });
    renderApp();
    await flush();
    expect(screen.queryByRole("button", { name: t.downloadApp("1.1.0") })).toBeNull();
    expect(screen.getByText(t.appUpToDate)).toBeTruthy();
    expect(saved).toEqual([]);
  });

  it("doesn't offer an older version that replaced the one Settings showed", async () => {
    // Installed 1.1.0, Settings shows 1.2.0, then the release is rolled back to 1.0.0.
    setAppHint({ version: "1.1.0", code: 10100 });
    server.latest = B_120;
    server.apk = APK_B;
    renderApp();
    await flush();
    server.latest = C_100;
    server.apk = APK_C;
    fireEvent.click(screen.getByRole("button", { name: t.downloadApp("1.2.0") }));
    await flush();
    expect(saved).toEqual([]);
    expect(screen.queryByText(t.appUpdateTitle("1.0.0"))).toBeNull();
    // Both the result notice and the Settings row, which no longer offers the older version.
    expect(screen.getAllByText(t.appUpToDate)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: t.downloadApp("1.0.0") })).toBeNull();
    expect(appRequests().filter((path) => path.endsWith("/apk"))).toEqual([]);
  });

  it("shows the installed version and checks on demand inside the app", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    renderApp();
    await flush();
    expect(screen.getByText(t.appVersion("1.0.0"))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.checkForAppUpdate }));
    expect(screen.getByText(t.appUpdatePhases.checking)).toBeTruthy();
    await flush();
    expect(screen.getByText(t.appUpdateTitle("1.1.0"))).toBeTruthy();
    expect(screen.getByText(t.appUpdateConfirm)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.later }));
    expect(screen.queryByText(t.appUpdateTitle("1.1.0"))).toBeNull();
  });

  /** Notices and a sheet whose open state closes on its own outside-press and Escape handling. */
  function SheetHarness() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <Notices />
        <p>Page</p>
        <SettingsSheet
          open={open}
          toggle={{ current: null }}
          onClose={() => {
            setOpen(false);
          }}
        />
      </>
    );
  }

  /** A full press: pointerdown (which the sheet checks for outside presses), then click. */
  const press = (element: Element) => {
    fireEvent.pointerDown(element);
    fireEvent.click(element);
  };

  const sheetDialog = () => document.querySelector("[role=dialog]");

  it("shows the update prompt inside the open sheet, where Update works without closing it", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    render(<SheetHarness />);
    await flush();
    // The sheet's announcer is mounted and empty before the check, then reads out the prompt.
    // The same element throughout: a live region mounted together with its text may not be announced.
    const announcer = () => document.querySelector("[role=dialog] [role=status]");
    const initial = announcer();
    expect(initial?.textContent).toBe("");
    const check = screen.getByRole("button", { name: t.checkForAppUpdate });
    check.focus();
    press(check);
    // The button stays focusable while the check runs.
    expect(document.activeElement).toBe(check);
    await flush();
    expect(document.activeElement).toBe(check);
    // One prompt, inside the sheet, since the open sheet covers the bar under the top bar.
    expect(screen.getAllByText(t.appUpdateTitle("1.1.0"))).toHaveLength(1);
    expect(sheetDialog()?.contains(screen.getByText(t.appUpdateTitle("1.1.0")))).toBe(true);
    expect(announcer()).toBe(initial);
    expect(initial?.textContent).toBe(`${t.appUpdateTitle("1.1.0")} ${t.appUpdateConfirm}`);
    expect(document.querySelectorAll("[role=dialog] [role=status]")).toHaveLength(1);
    press(screen.getByRole("button", { name: t.update }));
    await flush();
    expect(saved).toEqual(["arcanum-1.1.0.apk"]);
    expect(sheetDialog()?.getAttribute("aria-hidden")).toBe("false");
  });

  it("moves the update prompt under the top bar once the sheet closes", async () => {
    setAppHint({ version: "1.0.0", code: 10000 });
    render(<SheetHarness />);
    await flush();
    press(screen.getByRole("button", { name: t.checkForAppUpdate }));
    await flush();
    press(screen.getByText("Page"));
    expect(sheetDialog()?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getAllByText(t.appUpdateTitle("1.1.0"))).toHaveLength(1);
    expect(sheetDialog()?.contains(screen.getByText(t.appUpdateTitle("1.1.0")))).toBe(false);
    press(screen.getByRole("button", { name: t.update }));
    await flush();
    expect(saved).toEqual(["arcanum-1.1.0.apk"]);
  });

  it("says the app is up to date when nothing newer is published", async () => {
    setAppHint({ version: "1.1.0", code: 10100 });
    renderApp();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: t.checkForAppUpdate }));
    await flush();
    expect(screen.getByText(t.appUpToDate)).toBeTruthy();
  });

  it("offers a retry when the newest version can't be looked up", async () => {
    server.latest = null;
    renderApp();
    await flush();
    expect(screen.getByText(t.appLatestUnavailable)).toBeTruthy();
    server.latest = A_110;
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    await flush();
    expect(screen.getByRole("button", { name: t.downloadApp("1.1.0") })).toBeTruthy();
  });
});
