/**
 * Scrolling of the page content. Pages render their content inside the page shell's scroll area (see
 * PageShell), so the top bar stays outside the scrolling region; these helpers read and set the position
 * of that area, falling back to the document when no shell is mounted.
 */

/** Id of the page shell's scroll area. Only one page is mounted at a time, so the id is unique. */
export const SCROLL_ROOT_ID = "scroll-root";

/** The element the page content scrolls in. */
export function scrollRoot(): HTMLElement {
  return document.getElementById(SCROLL_ROOT_ID) ?? document.documentElement;
}

/** True for a scroll event from the page content (not from a menu, drawer or table that scrolls itself). */
export function isContentScroll(event: Event): boolean {
  return event.target === document || event.target === scrollRoot();
}

/** How far the content is scrolled, from 0 (top) to 1 (bottom); 0 when it doesn't scroll. */
export function scrollFraction(): number {
  const el = scrollRoot();
  const max = el.scrollHeight - el.clientHeight;
  return max > 0 ? el.scrollTop / max : 0;
}

/** The last scroll position the app set itself; see setAppScroll. */
export interface AppScroll {
  /** Counts up with each set, so a reader can tell a new set from one it has already seen. */
  readonly id: number;
  /** performance.now() time of the set. */
  readonly at: number;
  /** The position the element took (after the browser clamped it to its range). */
  readonly top: number;
}

let appScroll: AppScroll = { id: 0, at: Number.NEGATIVE_INFINITY, top: Number.NaN };

/**
 * Sets an element's scroll position on the app's behalf (a restore, a kept reading fraction, the top of a new
 * page) and records it, so the scroll event that follows can be told apart from the reader's scrolling.
 *
 * The record is made after the position is set: setting it, and reading the size it is computed from, can force
 * a layout of newly rendered content that takes hundreds of milliseconds, and the scroll event only arrives after
 * that. The recorded position identifies that event however long the layout took.
 */
export function setAppScroll(el: HTMLElement, top: number): void {
  el.scrollTop = top;
  appScroll = { id: appScroll.id + 1, at: performance.now(), top: el.scrollTop };
}

/** The last position the app set with setAppScroll. */
export function lastAppScroll(): AppScroll {
  return appScroll;
}

/** Scrolls the content to a fraction of its scrollable height. */
export function scrollToFraction(fraction: number): void {
  const el = scrollRoot();
  setAppScroll(el, fraction * Math.max(0, el.scrollHeight - el.clientHeight));
}

/**
 * Saves the content's scroll position on the current history entry, so Back/Forward (and a reload) can
 * return to it. Browsers only restore the document's own scroll position, not an inner scroll area's.
 */
export function saveScroll(key?: string): void {
  const state: unknown = history.state;
  const base = state !== null && typeof state === "object" ? state : {};
  // While a restore is still bringing the page to its saved position, the saved target is the position
  // to keep, not the partly restored one.
  const scroll = pendingTarget ?? scrollRoot().scrollTop;
  try {
    history.replaceState({ ...base, scroll, scrollKey: key }, "");
  } catch {
    // Safari limits replaceState calls (SecurityError past ~100 in 30 s); a missed save only loses the
    // position on this entry.
  }
}

let pendingTarget: number | null = null;
let pendingStop: (() => void) | null = null;

/**
 * Marks a restore of the given position as in progress, with the function that ends it, or clears the mark
 * (null) when it ends; see saveScroll and endRestore.
 */
export function setPendingRestore(target: number | null, stop: (() => void) | null = null): void {
  pendingTarget = target;
  pendingStop = target === null ? null : stop;
}

/** True while a restore is still bringing the content to a saved position, so its scrolling is not the reader's. */
export function isRestoring(): boolean {
  return pendingTarget !== null;
}

/** Ends a restore still in progress, so it doesn't carry over to the page navigated to. */
export function endRestore(): void {
  pendingStop?.();
}

/**
 * The scroll position saved on the current history entry, or null when there is none. With `key`, only a position
 * saved with the same key counts (a page whose layout depends on more than its path, such as a chapter in one
 * language).
 */
export function savedScroll(key?: string): number | null {
  const state: unknown = history.state;
  if (state === null || typeof state !== "object" || !("scroll" in state)) return null;
  if (key !== undefined && (!("scrollKey" in state) || state.scrollKey !== key)) return null;
  return typeof state.scroll === "number" ? state.scroll : null;
}

let readerScrollAt = Number.NEGATIVE_INFINITY;

/**
 * Records that the reader just asked to scroll (wheel, touch, scroll keys, the scrollbar, the back-to-top button), so
 * the scrolling that follows counts as the reader's own movement (src/pages/ChapterPage/useReadingPosition.ts).
 */
export function noteReaderScroll(): void {
  readerScrollAt = performance.now();
}

/** performance.now() time of the reader's last scroll request; see noteReaderScroll. */
export function lastReaderScroll(): number {
  return readerScrollAt;
}
