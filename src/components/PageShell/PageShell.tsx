import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { usePath } from "@/src/lib/router.tsx";
import { SCROLL_ROOT_ID, savedScroll } from "@/src/lib/scroll.ts";
import styles from "@/src/components/PageShell/PageShell.module.css";

/** How long a restored position keeps being re-applied while content (such as chapter text) loads. */
const RESTORE_WINDOW_MS = 3000;

/**
 * Layout of every page: the top bar fills the top of the window and the page content scrolls in its own area
 * below it, so the bar is never part of the scrolled region and the scrollbar starts under it.
 *
 * - The scroll area takes focus when the page mounts (unless something else already has it), so keyboard
 *   scrolling (arrows, Page Up/Down, Space) works without clicking into the content first.
 * - On arriving at an address whose history entry has a saved position (Back/Forward, or a reload), that
 *   position is restored. Content that loads afterwards grows the page, so the position is re-applied as the
 *   content resizes, until it is reached, the reader scrolls themselves, or a few seconds pass.
 */
export function PageShell({ bar, children }: { bar: ReactNode; children: ReactNode }) {
  const area = useRef<HTMLDivElement>(null);
  const path = usePath();

  useEffect(() => {
    if (document.activeElement === document.body || document.activeElement === null)
      area.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const el = area.current;
    const target = savedScroll();
    if (!el || target === null) return;
    el.scrollTop = target;
    if (el.scrollTop >= target || typeof ResizeObserver === "undefined") return;

    // Re-applies the position as content loads in; any input from the reader ends it.
    const observer = new ResizeObserver(() => {
      el.scrollTop = target;
      if (el.scrollTop >= target) stop();
    });
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const type of INPUT_EVENTS) el.removeEventListener(type, stop);
    };
    const timer = setTimeout(stop, RESTORE_WINDOW_MS);
    for (const child of el.children) observer.observe(child);
    for (const type of INPUT_EVENTS) el.addEventListener(type, stop, { passive: true });
    return stop;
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

/** Reader input that means they are scrolling themselves, so a pending restore should stop. */
const INPUT_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
