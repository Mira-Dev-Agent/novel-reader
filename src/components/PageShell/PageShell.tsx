import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { usePath } from "@/src/lib/router.tsx";
import { SCROLL_ROOT_ID, saveScroll, savedScroll } from "@/src/lib/scroll.ts";
import styles from "@/src/components/PageShell/PageShell.module.css";

/** How long a restored position keeps being re-applied while content (such as chapter text) loads. */
const RESTORE_WINDOW_MS = 3000;
/** Delay after the last scroll event before the position is written to the history entry. */
const SAVE_DELAY_MS = 150;
/** Reader input that means they are acting themselves, so a pending restore should stop. */
const INPUT_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * Layout of every page: the top bar fills the top of the window and the page content scrolls in its own area
 * below it, so the bar is never part of the scrolled region and the scrollbar starts under it.
 *
 * Browsers only remember the document's own scroll position for Back/Forward and reload, so this area keeps
 * its position itself:
 * - while the reader scrolls (and when the page is hidden or unloaded), the position is written to the current
 *   history entry's state;
 * - on mount and on every Back/Forward, the entry's saved position is restored. Content that loads afterwards
 *   grows the page, so the position is re-applied as the content resizes, until it is reached, the reader
 *   acts anywhere on the page, or a few seconds pass. Saving is paused meanwhile, so a partly restored
 *   position doesn't overwrite the saved one.
 *
 * Keyboard scrolling (arrows, Page Up/Down, Space) only scrolls the focused scroller, so the area takes focus
 * whenever focus would otherwise rest on the page body: on mount, after navigation, and after the focused
 * element goes away.
 */
export function PageShell({ bar, children }: { bar: ReactNode; children: ReactNode }) {
  const area = useRef<HTMLDivElement>(null);
  const restoring = useRef<(() => void) | null>(null);
  const path = usePath();

  // On mount: restore (Back/Forward into a newly mounted page, or a reload), and keep the position saved.
  useLayoutEffect(() => {
    const scroller = area.current;
    if (!scroller) return;
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";

    // Restores the saved position of the current history entry.
    const restore = () => {
      restoring.current?.();
      const el = area.current;
      const target = savedScroll();
      if (!el || target === null) return;
      el.scrollTop = target;
      if (el.scrollTop >= target || typeof ResizeObserver === "undefined") return;

      const observer = new ResizeObserver(() => {
        el.scrollTop = target;
        if (el.scrollTop >= target) stop();
      });
      const stop = () => {
        observer.disconnect();
        clearTimeout(timer);
        for (const type of INPUT_EVENTS) removeEventListener(type, stop, { capture: true });
        if (restoring.current === stop) restoring.current = null;
      };
      const timer = setTimeout(stop, RESTORE_WINDOW_MS);
      for (const child of el.children) observer.observe(child);
      // Window capture: input anywhere, including the top bar's language switch, ends the restore.
      for (const type of INPUT_EVENTS) addEventListener(type, stop, { passive: true, capture: true });
      restoring.current = stop;
    };

    restore();

    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      if (restoring.current) return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveScroll, SAVE_DELAY_MS);
    };
    const onHide = () => {
      clearTimeout(saveTimer);
      if (!restoring.current) saveScroll();
    };
    // Back/Forward within the same page (another chapter, or out of a note link's #hash entry).
    const onPop = () => {
      clearTimeout(saveTimer);
      restore();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    addEventListener("pagehide", onHide);
    addEventListener("popstate", onPop);
    return () => {
      clearTimeout(saveTimer);
      restoring.current?.();
      scroller.removeEventListener("scroll", onScroll);
      removeEventListener("pagehide", onHide);
      removeEventListener("popstate", onPop);
    };
  }, []);

  // Gives the area focus when nothing else holds it: on mount, after navigation, and after focus is lost.
  useEffect(() => {
    const focusIfIdle = () => {
      if (document.activeElement === document.body || document.activeElement === null)
        area.current?.focus({ preventScroll: true });
    };
    focusIfIdle();
    // Checked after the focus change settles, since focusout fires before the next element is focused.
    const onFocusOut = () => {
      setTimeout(focusIfIdle, 0);
    };
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [path]);

  return (
    <div className={styles.shell}>
      {bar}
      {/* tabIndex -1: focusable by script and by clicking inside, so it receives keyboard scrolling. */}
      <div id={SCROLL_ROOT_ID} ref={area} className={styles.scroll} tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
