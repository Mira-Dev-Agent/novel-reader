import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { lastPopChangedPath, usePath } from "@/src/lib/router.tsx";
import { Notices } from "@/src/components/Notices/Notices.tsx";
import { BackToTop } from "@/src/components/BackToTop/BackToTop.tsx";
import {
  SCROLL_ROOT_ID,
  setAppScroll,
  saveScroll,
  savedScroll,
  setPendingRestore,
} from "@/src/lib/scroll.ts";
import styles from "@/src/components/PageShell/PageShell.module.css";

/** How long a restored position keeps being re-applied while content (such as chapter text) loads. */
const RESTORE_WINDOW_MS = 3000;
/** Most often the position is written to the history entry while the reader scrolls. */
const SAVE_INTERVAL_MS = 200;
/** Reader input that means they are acting themselves, so a pending restore should stop. */
const INPUT_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * Layout of every page: the top bar fills the top of the window and the page content scrolls in its own area
 * below it, so the bar is never part of the scrolled region and the scrollbar starts under it. App-wide notices
 * (offline, sign-in expired, update ready) sit between the two. A back-to-top button floats at the top centre of
 * the content area (BackToTop).
 *
 * Browsers only remember the document's own scroll position for Back/Forward and reload, so this area keeps
 * its position itself:
 * - while the reader scrolls (at most every SAVE_INTERVAL_MS, plus once when scrolling stops) and when the page
 *   is hidden or unloaded, the position is written to the current history entry's state;
 * - on mount and on every Back/Forward, the entry's saved position is restored; an entry with none (a page
 *   never scrolled) opens at the top. Content that loads afterwards grows the page, so the position is
 *   re-applied as the content resizes, until it is reached, the reader acts anywhere on the page, or a few
 *   seconds pass. Meanwhile saves keep the target, so a partly restored position doesn't overwrite it.
 *
 * Pages that place the reader themselves (`ownsScroll`: chapters, which restore the reading position) skip the
 * restore on mount and on a Back/Forward to another path; a Back/Forward between hashes of the same page (out of a
 * note link's entry) still restores the entry's position, only when it was saved with the page's current
 * `scrollKey` (a position saved in one language means nothing in the other) and otherwise leaves the view alone.
 *
 * Keyboard scrolling (arrows, Page Up/Down, Space) only scrolls the focused scroller, so the area takes focus
 * whenever focus would otherwise rest on the page body: on mount, after navigation, and after the focused
 * element goes away, except while a modal (the site menu drawer) is open.
 */
export function PageShell({
  bar,
  children,
  ownsScroll = false,
  scrollKey,
}: {
  bar: ReactNode;
  children: ReactNode;
  ownsScroll?: boolean;
  /** What the saved position belongs to beyond the path; see savedScroll. */
  scrollKey?: string;
}) {
  const scrollKeyRef = useRef(scrollKey);
  useLayoutEffect(() => {
    scrollKeyRef.current = scrollKey;
  }, [scrollKey]);
  const area = useRef<HTMLDivElement>(null);
  const restoring = useRef<(() => void) | null>(null);
  const path = usePath();

  // On mount: restore (Back/Forward into a newly mounted page, or a reload), and keep the position saved.
  useLayoutEffect(() => {
    const scroller = area.current;
    if (!scroller) return;
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";

    // Restores the saved position of the current history entry.
    // `fromHistory`: a Back/Forward, where an entry without a saved position (never scrolled) means the top.
    const restore = (fromHistory: boolean) => {
      restoring.current?.();
      const el = area.current;
      const keyed = scrollKeyRef.current;
      const target = savedScroll(keyed) ?? (fromHistory && keyed === undefined ? 0 : null);
      if (!el || target === null) return;
      setAppScroll(el, target);
      if (el.scrollTop >= target || typeof ResizeObserver === "undefined") return;

      const observer = new ResizeObserver(() => {
        setAppScroll(el, target);
        if (el.scrollTop >= target) stop();
      });
      const stop = () => {
        observer.disconnect();
        clearTimeout(timer);
        for (const type of INPUT_EVENTS) removeEventListener(type, stop, { capture: true });
        if (restoring.current === stop) {
          restoring.current = null;
          setPendingRestore(null);
        }
      };
      const timer = setTimeout(stop, RESTORE_WINDOW_MS);
      for (const child of el.children) observer.observe(child);
      // Window capture: input anywhere, including the top bar's language switch, ends the restore.
      for (const type of INPUT_EVENTS) addEventListener(type, stop, { passive: true, capture: true });
      restoring.current = stop;
      setPendingRestore(target, stop);
    };

    if (!ownsScroll) restore(false);

    // Throttled save: a write at most every SAVE_INTERVAL_MS while scrolling and a final one when it stops,
    // so a Back/Forward in the middle of a long scroll still leaves a recent position on the entry.
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    let lastSave = 0;
    const save = () => {
      clearTimeout(saveTimer);
      saveTimer = undefined;
      lastSave = Date.now();
      saveScroll(scrollKeyRef.current);
    };
    const onScroll = () => {
      if (restoring.current) return;
      const wait = SAVE_INTERVAL_MS - (Date.now() - lastSave);
      if (wait <= 0) save();
      else {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(save, wait);
      }
    };
    const onHide = () => {
      save();
    };
    // Mobile browsers may discard a hidden page without pagehide, so leaving the tab saves too.
    const onVisibility = () => {
      if (document.visibilityState === "hidden") save();
    };
    // An in-page link (a note) is about to push a hash entry: the entry being left keeps the position now, even if
    // the reader never scrolled, so Back returns to it.
    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('a[href^="#"]')) save();
    };
    // Back/Forward within the same page (another chapter, or out of a note link's #hash entry).
    const onPop = () => {
      // history.state already belongs to the entry arrived at, so a pending save can't go to the one left.
      clearTimeout(saveTimer);
      if (!ownsScroll || !lastPopChangedPath()) restore(true);
      // Another chapter places itself; a restore still running belongs to the page left.
      else restoring.current?.();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("click", onClick, { capture: true });
    addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    addEventListener("popstate", onPop);
    return () => {
      clearTimeout(saveTimer);
      restoring.current?.();
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("click", onClick, { capture: true });
      removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
      removeEventListener("popstate", onPop);
    };
    // A page keeps its kind for its whole life, so this runs once per mount.
  }, [ownsScroll]);

  // Gives the area focus when nothing else holds it: on mount, after navigation, and after focus is lost.
  useEffect(() => {
    const focusIfIdle = () => {
      const idle = document.activeElement === document.body || document.activeElement === null;
      // A click on a modal's background leaves focus on the body; keys should stay with the modal.
      if (idle && !document.querySelector('[aria-modal="true"]:not([inert])'))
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
      <Notices />
      {/* The scroll area's box, so the back-to-top button can sit over the top of the content without scrolling. */}
      <div className={styles.area}>
        {/* tabIndex -1: focusable by script and by clicking inside, so it receives keyboard scrolling. */}
        <div id={SCROLL_ROOT_ID} ref={area} className={styles.scroll} tabIndex={-1}>
          {children}
        </div>
        <BackToTop scroller={area} />
      </div>
    </div>
  );
}
