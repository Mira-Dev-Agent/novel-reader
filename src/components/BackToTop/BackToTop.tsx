import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { cx } from "@/src/lib/cx.ts";
import { strings } from "@/src/lib/i18n.ts";
import { usePath } from "@/src/lib/router.tsx";
import { isRestoring, lastAppScroll, noteReaderScroll } from "@/src/lib/scroll.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import { ICONS, Icon } from "@/src/components/IconButton/icons.tsx";
import styles from "@/src/components/BackToTop/BackToTop.module.css";

/** How far the reader must scroll in one direction, in pixels, before the button shows or hides. */
export const TOGGLE_DISTANCE = 24;
/**
 * How long after a navigation, Back/Forward or hash jump scroll events are treated as the app's own
 * scrolling (a restored position, a jump to a note) rather than the reader's. The browser delivers the scroll
 * event of such a jump on the next frame, after the event that caused it.
 */
export const QUIET_MS = 150;
/** Modal dialogs that keep keyboard focus while open; focus is not moved out of them. */
const OPEN_MODAL = '[aria-modal="true"]:not([inert])';

/**
 * A round button at the top centre of the page content that scrolls it back to the top.
 *
 * It shows once the reader, more than one screen down, scrolls back up by TOGGLE_DISTANCE, and hides when they
 * scroll down by as much, or come within the first screen. Movement is measured from the furthest point reached
 * in the current direction, so slow scrolling in small steps still adds up and a change of direction starts a
 * new count. Positions are clamped to the scrollable range, so overscroll bounce doesn't count.
 *
 * Scrolling the app does itself never shows it. Each of these hides the button and restarts the count from the
 * new position:
 * - a position the app set with `setAppScroll` (restores, a language switch keeping the reading place, a link
 *   to a new page): the first scroll event after the set when it lands on that position, however late it
 *   arrives, and any within QUIET_MS after the set;
 * - the page shell's position restore while it is still running (`isRestoring`);
 * - a jump of more than a screen in one event;
 * - anything within QUIET_MS after a path change, Back/Forward (`popstate`) or a hash jump (`hashchange`,
 *   footnote links).
 *
 * While hidden the button is `inert`: it can't be focused, clicked or reached by screen readers. If it holds
 * focus when it hides, focus first moves to the scroll area, so keyboard scrolling keeps working.
 */
export function BackToTop({ scroller }: { scroller: RefObject<HTMLElement | null> }) {
  const t = strings(useInterfaceLang());
  const path = usePath();
  const [shown, setShown] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // Scroll tracking kept outside React state, so scroll events don't re-render the page.
  // `turn`: the furthest position reached in the direction being watched; `quietUntil`: end of an app jump;
  // `appSeen`: the id of the last app-set position whose scroll event has arrived.
  // `quiet`: set while mounted; starts a quiet period from outside the scroll effect.
  const track = useRef<{
    shown: boolean;
    turn: number;
    last: number;
    quietUntil: number;
    appSeen: number;
    quiet?: (() => void) | undefined;
  }>({
    shown: false,
    turn: 0,
    last: 0,
    quietUntil: 0,
    appSeen: 0,
  });

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const s = track.current;

    const show = () => {
      if (s.shown) return;
      s.shown = true;
      setShown(true);
    };
    const hide = () => {
      if (!s.shown) return;
      s.shown = false;
      // `inert` drops focus to the page body; keep it on the scroll area instead, unless a modal holds focus.
      if (document.activeElement === button.current && !document.querySelector(OPEN_MODAL))
        el.focus({ preventScroll: true });
      setShown(false);
    };
    // The scroll position within the scrollable range (overscroll bounce can briefly go past either end).
    const position = () =>
      Math.min(Math.max(el.scrollTop, 0), Math.max(0, el.scrollHeight - el.clientHeight));
    const restart = () => {
      const y = position();
      s.turn = y;
      s.last = y;
      hide();
    };
    const quiet = () => {
      s.quietUntil = performance.now() + QUIET_MS;
      restart();
    };

    const onScroll = () => {
      const y = position();
      const jumped = Math.abs(y - s.last) > el.clientHeight;
      // The first scroll event after the app sets a position retires that record: it is the set's own event,
      // however late it arrives, when it lands on the recorded position. A set that didn't move the content fires
      // no event, so the reader's next scroll retires it without being mistaken for it.
      const app = lastAppScroll();
      const fresh = app.id !== s.appSeen;
      s.appSeen = app.id;
      const appEvent = fresh && Math.abs(el.scrollTop - app.top) < 1;
      const quietUntil = Math.max(s.quietUntil, app.at + QUIET_MS);
      if (appEvent || jumped || isRestoring() || performance.now() < quietUntil) {
        restart();
        return;
      }
      s.last = y;
      if (y < el.clientHeight) {
        s.turn = y;
        hide();
      } else if (s.shown) {
        // Watching for the reader to go back down: count from the highest point since it showed.
        s.turn = Math.min(s.turn, y);
        if (y - s.turn >= TOGGLE_DISTANCE) {
          s.turn = y;
          hide();
        }
      } else {
        // Watching for the reader to come back up: count from the lowest point reached.
        s.turn = Math.max(s.turn, y);
        if (s.turn - y >= TOGGLE_DISTANCE) {
          s.turn = y;
          show();
        }
      }
    };
    // A taller window can bring the position back within the first screen without any scrolling.
    const resize =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (position() < el.clientHeight) hide();
          });
    resize?.observe(el);

    restart();
    el.addEventListener("scroll", onScroll, { passive: true });
    addEventListener("popstate", quiet);
    addEventListener("hashchange", quiet);
    s.quiet = quiet;
    return () => {
      el.removeEventListener("scroll", onScroll);
      removeEventListener("popstate", quiet);
      removeEventListener("hashchange", quiet);
      resize?.disconnect();
      s.quiet = undefined;
    };
  }, [scroller]);

  // A new path within the same shell (the next chapter) starts hidden, ignoring the scroll that comes with it.
  useEffect(() => {
    track.current.quiet?.();
  }, [path]);

  // Follow the content edge as notices or the bar resize. Only measure while visible.
  useLayoutEffect(() => {
    const el = scroller.current;
    const control = button.current;
    if (!shown || !el || !control) return;
    const place = () => {
      control.style.top = String(el.getBoundingClientRect().top + 12) + "px";
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [shown, scroller]);

  const toTop = () => {
    const el = scroller.current;
    if (!el) return;
    const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    // The reader's own movement: a chapter's reading position follows it (useReadingPosition.ts).
    noteReaderScroll();
    el.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
    // The button hides once the top is near; the scroll area keeps keyboard scrolling working meanwhile.
    el.focus({ preventScroll: true });
  };

  return (
    <button
      ref={button}
      type="button"
      className={cx(styles.toTop, shown && styles.shown)}
      aria-label={t.backToTop}
      title={t.backToTop}
      inert={!shown}
      onClick={toTop}
    >
      <Icon d={ICONS.toTop} />
    </button>
  );
}
