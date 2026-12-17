// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strings } from "@/src/lib/i18n.ts";
import { navigate } from "@/src/lib/router.tsx";
import { SCROLL_ROOT_ID, scrollToFraction, setPendingRestore } from "@/src/lib/scroll.ts";
import { store } from "@/src/state/store.ts";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { BackToTop, QUIET_MS, TOGGLE_DISTANCE } from "@/src/components/BackToTop/BackToTop.tsx";

const SCREEN = 800;
const CONTENT = 10_000;
const BOTTOM = CONTENT - SCREEN;
const t = strings("en");

// A controllable clock for the quiet period after navigation; it only moves forward.
let now = 0;
let top = 0;
let scroller: HTMLDivElement;
let button: HTMLButtonElement;
let scrollTo: ReturnType<typeof vi.fn>;

function Harness() {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={ref} id={SCROLL_ROOT_ID} data-testid="scroller" tabIndex={-1} />
      <BackToTop scroller={ref} />
    </>
  );
}

/** Gives a scroller fixed dimensions and a scrollTop the tests set (jsdom has no layout). */
function fake(el: HTMLElement) {
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => SCREEN });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => CONTENT });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = v;
    },
  });
}

/** Mounts the button over a scroller one SCREEN tall holding CONTENT pixels, scrolled to the top. */
function mount() {
  const view = render(<Harness />);
  scroller = view.getByTestId("scroller") as HTMLDivElement;
  fake(scroller);
  scrollTo = vi.fn();
  scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo;
  button = view.container.querySelector("button") as HTMLButtonElement;
  // Past the quiet period that mounting starts.
  now += QUIET_MS * 2;
}

/** Scrolls to `y` and delivers the scroll event. */
function to(y: number) {
  top = y;
  act(() => {
    fireEvent.scroll(scroller);
  });
}

/** Scrolls from the current position to `y` in steps of `step` pixels, one scroll event each. */
function glide(y: number, step: number) {
  const dir = Math.sign(y - top);
  while (top !== y) to(dir > 0 ? Math.min(y, top + step) : Math.max(y, top - step));
}

const shown = () => !button.hasAttribute("inert");

/** Reads down to `y` in screen-sized steps, then scrolls back up slowly until the button shows. */
function reveal(y = 3000) {
  glide(y, 400);
  glide(y - TOGGLE_DISTANCE - 1, 3);
}

beforeEach(() => {
  // Moves on between tests, so the quiet period after an earlier test's app-set position has long expired. The
  // position record itself persists; the first scroll event of the next test retires it.
  now += 100_000;
  top = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  store.setSettings({ lang: "en" });
  history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setPendingRestore(null);
  document.querySelectorAll("[aria-modal]").forEach((el) => {
    el.remove();
  });
});

describe("showing and hiding", () => {
  it("starts hidden and inert, labelled Back to top", () => {
    mount();
    expect(shown()).toBe(false);
    expect(button.style.top).toBe("");
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 56, 360, 800));
    reveal();
    expect(button.style.top).toBe("68px");
    expect(button.getAttribute("aria-label")).toBe(t.backToTop);
  });

  it("stays hidden while reading down, shows after a slow scroll back up, hides on scrolling down again", () => {
    mount();
    glide(3000, 400);
    expect(shown()).toBe(false);
    // 1-3 px steps (a trackpad) add up from the lowest point reached.
    glide(3000 - TOGGLE_DISTANCE + 2, 2);
    expect(shown()).toBe(false);
    glide(3000 - TOGGLE_DISTANCE - 1, 3);
    expect(shown()).toBe(true);
    // Small movements back and forth below the threshold leave it shown.
    glide(top + 10, 2);
    glide(top - 10, 2);
    expect(shown()).toBe(true);
    glide(top + TOGGLE_DISTANCE + 10, 4);
    expect(shown()).toBe(false);
  });

  it("never shows within the first screen, so short pages never get it", () => {
    mount();
    glide(SCREEN - 50, 100);
    glide(100, 5);
    expect(shown()).toBe(false);
  });

  it("hides when the reader scrolls back into the first screen", () => {
    mount();
    reveal(1200);
    expect(shown()).toBe(true);
    glide(SCREEN - 10, 50);
    expect(shown()).toBe(false);
  });

  it("doesn't count overscroll bounce past the bottom", () => {
    mount();
    glide(BOTTOM, 400);
    to(BOTTOM + 60);
    to(BOTTOM);
    expect(shown()).toBe(false);
  });
});

describe("scrolling the app does itself", () => {
  it("ignores a jump of more than a screen in one event", () => {
    mount();
    glide(4000, 400);
    to(4000 - SCREEN - 100);
    expect(shown()).toBe(false);
    // The reader's own scrolling from the new position still counts.
    glide(top - TOGGLE_DISTANCE - 1, 5);
    expect(shown()).toBe(true);
  });

  it("hides and ignores the restore after Back/Forward", () => {
    mount();
    reveal();
    act(() => {
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(shown()).toBe(false);
    // A restored position a little higher up arrives as a scroll event on the next frame.
    to(top - 400);
    expect(shown()).toBe(false);
    now += QUIET_MS * 2;
    glide(top - TOGGLE_DISTANCE - 1, 5);
    expect(shown()).toBe(true);
  });

  it("ignores a footnote jump back up the page", () => {
    mount();
    glide(3000, 400);
    act(() => {
      dispatchEvent(new HashChangeEvent("hashchange"));
    });
    to(2500);
    expect(shown()).toBe(false);
  });

  it("ignores scrolling while the page shell is restoring a position", () => {
    mount();
    glide(3000, 400);
    setPendingRestore(5000, () => undefined);
    to(2600);
    expect(shown()).toBe(false);
  });

  it("ignores a kept reading fraction after a language switch", () => {
    mount();
    glide(3000, 400);
    // The new language's text is laid out and the same fraction lands a little higher up.
    scrollToFraction(2700 / BOTTOM);
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(top).toBeCloseTo(2700);
    expect(shown()).toBe(false);
  });

  it("ignores a kept reading fraction whose scroll event arrives long after a slow layout", () => {
    mount();
    glide(3000, 400);
    scrollToFraction(2700 / BOTTOM);
    // Laying out the new language's text took longer than the quiet period.
    now += QUIET_MS * 4;
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(shown()).toBe(false);
    // Only that one event counts as the app's: the reader's scrolling afterwards still shows it.
    glide(top - TOGGLE_DISTANCE - 1, 5);
    expect(shown()).toBe(true);
  });

  it("doesn't mistake the reader's return to a position the app set without moving", () => {
    mount();
    glide(2700, 300);
    // The app sets the position it is already at: no scroll event follows.
    scrollToFraction(2700 / BOTTOM);
    now += QUIET_MS * 2;
    glide(2800, 4);
    // Coming back up to the very same position is the reader's own scrolling.
    glide(2700, 4);
    expect(shown()).toBe(true);
  });

  it("hides on a new path in the same shell (the next chapter)", () => {
    mount();
    reveal();
    act(() => {
      navigate("/next-chapter");
    });
    expect(shown()).toBe(false);
    to(top - 300);
    expect(shown()).toBe(false);
  });
});

describe("clicking", () => {
  it("scrolls the content smoothly to the top and focuses the scroll area", () => {
    mount();
    reveal();
    fireEvent.click(button);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    expect(document.activeElement).toBe(scroller);
  });

  it("jumps without animation when reduced motion is requested", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }));
    mount();
    reveal();
    fireEvent.click(button);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "auto" });
  });
});

describe("focus when hiding", () => {
  it("moves focus from the button to the scroll area before it hides", () => {
    mount();
    reveal();
    button.focus();
    expect(document.activeElement).toBe(button);
    glide(top + TOGGLE_DISTANCE + 10, 5);
    expect(shown()).toBe(false);
    expect(document.activeElement).toBe(scroller);
  });

  it("leaves focus alone while a modal is open", () => {
    mount();
    reveal();
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    button.focus();
    glide(top + TOGGLE_DISTANCE + 10, 5);
    expect(shown()).toBe(false);
    expect(document.activeElement).not.toBe(scroller);
  });
});

describe("in the page shell", () => {
  function shell() {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    const view = render(
      <PageShell bar={<div data-testid="bar" />}>
        <p>content</p>
      </PageShell>,
    );
    const root = view.container.querySelector(`#${SCROLL_ROOT_ID}`) as HTMLElement;
    const btn = view.getByLabelText(t.backToTop) as HTMLButtonElement;
    return { root, btn, bar: view.getByTestId("bar") };
  }

  it("sits beside the scroll area, not inside the scrolled content", () => {
    const { root, btn, bar } = shell();
    expect(root.parentElement).toBe(bar.parentElement);
    expect(root.contains(btn)).toBe(false);
    expect(btn.parentElement).toBe(root.parentElement);
  });

  it("stays hidden when Back restores a position higher up on the same shell", () => {
    const { root, btn } = shell();
    fake(root);
    now += QUIET_MS * 2;
    scroller = root as HTMLDivElement;
    button = btn;
    glide(3000, 400);
    // The entry arrived at was left 400 px higher up; the shell restores it and the scroll event follows.
    history.replaceState({ scroll: 2600 }, "");
    act(() => {
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(top).toBe(2600);
    to(2600);
    expect(shown()).toBe(false);
    // Afterwards the reader's own scrolling up still shows it.
    now += QUIET_MS * 2;
    glide(top - TOGGLE_DISTANCE - 1, 5);
    expect(shown()).toBe(true);
  });
});
