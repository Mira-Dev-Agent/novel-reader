/**
 * The reading position of one chapter visit (a chapter in one language; ChapterText remounts for each): where the
 * chapter opens, and saving the place the reader scrolls to as the novel's one saved place (state/positions.ts).
 *
 * Where it opens, decided once per visit:
 * - a language switch's anchor (the unit that was at the top when the switch began), found in this language by
 *   readingUnits.locate;
 * - else a note link's hash in the address (a reload of a note jump);
 * - else the novel's winning event: an unfinished place in this chapter opens there; a finish, a place in another
 *   chapter, or no event opens at the top.
 * The target is applied once the text is laid out and re-applied as the page resizes (images, fonts, a newer file)
 * while the visit is untouched. Any reader input ends that: a wheel, touch, key or pointer press anywhere, a note
 * jump, or the reader's own scrolling. Until then a newer winner (the account's answer, another tab) replaces a
 * winner target; afterwards other saves change storage only and never move the reader.
 *
 * Saving: only the reader's own scrolling counts (wheel or touch over the page, scroll keys, dragging the scrollbar,
 * the back-to-top button; src/lib/scroll.ts noteReaderScroll), never the app's own scrolls (setAppScroll), layout
 * shifts or note jumps. The unit at the top is read at each of the reader's scroll events, so a later jump or
 * reflow never changes what is saved. A second after the scrolling stops, that unit becomes the novel's held event
 * with the time of the last movement, and is committed. Leaving the page, hiding it, switching language or the
 * visit ending saves an unsaved movement at once and sends it. A movement made under one account is never saved
 * under another: an account change drops it. Placeholder and loading pages save nothing.
 *
 * Finishing: the bottom Next link calls `finish`, which records the chapter as finished (no place), waits briefly for
 * the event to be stored, and lets the link navigate only if the visit and account are still current. From then on
 * the visit saves nothing.
 */
import { useLayoutEffect, useRef, type RefObject } from "react";
import type { Position, PositionEvent, UnitPosition } from "@/shared/positions.ts";
import type { Lang } from "@/shared/schema.ts";
import { log, recordFinder } from "@/src/lib/diagnostics.ts";
import {
  locate,
  positionOf,
  scrollToUnit,
  TopUnitFinder,
  viewTopOf,
  type FileUnits,
  type UnitRef,
} from "@/src/lib/readingUnits.ts";
import { onLeavePage } from "@/src/lib/router.tsx";
import { lastAppScroll, lastReaderScroll, scrollRoot, setAppScroll } from "@/src/lib/scroll.ts";
import { positions } from "@/src/state/readingPositions.ts";
import { store } from "@/src/state/store.ts";

/** How long after the reader's scrolling stops its place is saved. */
export const SETTLE_MS = 1_000;
/** Longest a finish waits for its event to be stored before the Next link navigates anyway. */
export const FINISH_WAIT_MS = 1_000;
/**
 * How long after a scroll request (or the reader's previous scroll event) a scroll event still counts as the reader's,
 * covering smooth scrolling and touch momentum; also how long after a note link click scrolling is the jump's.
 */
const READER_SCROLL_MS = 600;
/** Keys that scroll the page when focus isn't in a text field. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
/** Input that ends the opening placement: the reader is acting themselves. */
const INPUT_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** The place a language switch keeps, for one chapter: the unit at the top when it began, or null for the top. */
export interface SwitchAnchor {
  /** `<slug>/<chapter id>`. */
  chapter: string;
  position: UnitPosition | null;
}

/** What the chapter page asks of the current visit. */
export interface VisitControls {
  /** Saves an unsaved movement now (before a language switch). */
  capture(): void;
  /** The anchor a language switch carries: the visit's own anchor until the reader moves, else the place now. */
  anchor(): SwitchAnchor | null;
  /**
   * Records the chapter as finished, for the bottom Next link (Link onNavigate). Answers whether the link should
   * navigate: false for a repeated click while the first is pending, or once the visit or account changed.
   */
  finish(): Promise<boolean>;
}

type Target =
  | { kind: "anchor"; position: UnitPosition | null }
  | { kind: "hash"; id: string }
  /** `event` is undefined until the novel's winner has been read. */
  | { kind: "winner"; event: PositionEvent | null | undefined };

function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

function hashId(): string | null {
  if (location.hash.length <= 1) return null;
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return null;
  }
}

export function useReadingPosition({
  slug,
  chapter,
  lang,
  units,
  settled,
  article,
  heading,
  anchorRef,
  controlsRef,
}: {
  slug: string;
  chapter: string;
  lang: Lang;
  /** The rendered file's units; null while the text isn't on screen (loading, failed or a placeholder). */
  units: FileUnits | null;
  /** True once the text or the placeholder is on screen. */
  settled: boolean;
  /** Contains the heading and the text. */
  article: RefObject<HTMLElement | null>;
  heading: RefObject<HTMLElement | null>;
  anchorRef: { current: SwitchAnchor | null };
  controlsRef: { current: VisitControls | null };
}): void {
  const unitsRef = useRef(units);
  const settledRef = useRef(settled);
  // Set by the mount effect: re-applies the opening target (once the text is laid out).
  const applyRef = useRef<() => void>(() => undefined);

  useLayoutEffect(() => {
    const key = `${slug}/${chapter}`;
    const path = location.pathname;
    const anchor = anchorRef.current?.chapter === key ? anchorRef.current : null;
    const hash = hashId();
    let target: Target = anchor
      ? { kind: "anchor", position: anchor.position }
      : hash !== null
        ? { kind: "hash", id: hash }
        : { kind: "winner", event: undefined };
    /** The opening target is still applied (the visit is untouched). */
    let placing = true;
    /** The reader has scrolled the page themselves this visit. */
    let displaced = false;
    /** The place the reader's last movement left at the top, not saved yet; null when there is none. */
    let unsaved: { position: Position; at: number; scope: string | null } | null = null;
    const visitStart = performance.now();
    /** performance.now() of this visit's last scroll request, of the reader's last scroll event, of a note click. */
    let intentAt = Number.NEGATIVE_INFINITY;
    let lastMoveAt = Number.NEGATIVE_INFINITY;
    let jumpAt = Number.NEGATIVE_INFINITY;
    /** A pointer is held on the scrollbar: scrolling until its release is the reader's, however slow. */
    let dragging = false;
    let seenAppScroll = lastAppScroll().id;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let finishing: Promise<boolean> | null = null;
    let alive = true;
    const scroller = scrollRoot();
    const finder = article.current ? new TopUnitFinder(article.current) : null;

    // The unit the target names in this file, or null for the top.
    const resolve = (): UnitRef | null => {
      const fileUnits = unitsRef.current;
      if (target.kind === "anchor")
        return target.position && fileUnits ? locate(fileUnits, lang, target.position) : null;
      if (target.kind !== "winner") return null;
      const event = target.event;
      if (!event || event.chapter !== chapter || !event.position || !fileUnits) return null;
      return locate(fileUnits, lang, event.position);
    };

    const apply = () => {
      const root = article.current;
      if (!placing || !settledRef.current || !root) return;
      if (target.kind === "hash") {
        const el = document.getElementById(target.id);
        if (el && root.contains(el)) {
          const details = el.closest("details");
          if (details && !details.open) details.open = true;
          const offset = el.getBoundingClientRect().top - viewTopOf(scroller);
          setAppScroll(scroller, scroller.scrollTop + offset);
          return;
        }
      }
      const ref = resolve();
      if (!ref || !scrollToUnit(root, ref, scroller)) setAppScroll(scroller, 0);
    };
    applyRef.current = apply;

    // Content that loads or reflows after the first placement moves the target unit, so it is placed again.
    const resizes =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            apply();
          });
    if (article.current) resizes?.observe(article.current);
    // Web fonts finishing their load reflow the text.
    if ("fonts" in document)
      void document.fonts.ready.then(() => {
        if (alive) apply();
      });

    const stopPlacing = () => {
      if (!placing) return;
      placing = false;
      resizes?.disconnect();
    };

    // Holds and commits the unsaved movement as the novel's newest event, timed at the movement, unless the account
    // changed since (the place belongs to the previous account).
    const save = () => {
      clearTimeout(settleTimer);
      settleTimer = undefined;
      const pending = unsaved;
      unsaved = null;
      if (!pending || finishing || store.scope() !== pending.scope) return;
      positions.hold(slug, { ...positions.newEvent(chapter, pending.position), savedAt: pending.at });
      void positions.commit(slug);
    };

    // The reader moved the page: the visit is theirs from now on, and the place now at the top is the one to save.
    const moved = () => {
      displaced = true;
      stopPlacing();
      // The switch anchor no longer names what is on screen.
      if (anchorRef.current?.chapter === key) anchorRef.current = null;
      const fileUnits = unitsRef.current;
      if (finishing || !fileUnits || !finder) return;
      const start = performance.now();
      const ref = finder.find(heading.current, scroller);
      recordFinder(performance.now() - start);
      unsaved = {
        position: ref ? positionOf(fileUnits, lang, ref) : { top: true },
        at: Date.now(),
        scope: store.scope(),
      };
      clearTimeout(settleTimer);
      settleTimer = setTimeout(save, SETTLE_MS);
    };

    const onScroll = () => {
      const app = lastAppScroll();
      if (app.id !== seenAppScroll) {
        seenAppScroll = app.id;
        // The scroll event that follows the app's own scroll.
        if (scroller.scrollTop === app.top) return;
      }
      const now = performance.now();
      // A note link's jump, however soon after the reader's own scrolling.
      if (!dragging && now - jumpAt <= READER_SCROLL_MS) {
        lastMoveAt = Number.NEGATIVE_INFINITY;
        return;
      }
      // The back-to-top button's request counts only when made during this visit.
      const button = lastReaderScroll() >= visitStart ? lastReaderScroll() : Number.NEGATIVE_INFINITY;
      if (!dragging && now - Math.max(intentAt, button, lastMoveAt) > READER_SCROLL_MS) return;
      lastMoveAt = now;
      moved();
    };

    const within = (target: EventTarget | null) => target instanceof Node && scroller.contains(target);
    // Scroll requests: the scrolling that follows them is the reader's. A wheel or touch over a menu or the top bar
    // scrolls something else.
    // A fresh request also ends a note jump's window: the scrolling after it is the reader's again.
    const intend = () => {
      intentAt = performance.now();
      jumpAt = Number.NEGATIVE_INFINITY;
    };
    const onWheel = (event: Event) => {
      if (within(event.target)) intend();
    };
    const onKey = (event: KeyboardEvent) => {
      if (SCROLL_KEYS.has(event.key) && !isTextField(event.target)) intend();
    };
    // A press on the scroll area itself rather than its content is on its scrollbar.
    const onPointer = (event: PointerEvent) => {
      if (event.target !== scroller) return;
      dragging = true;
      jumpAt = Number.NEGATIVE_INFINITY;
    };
    const onRelease = () => {
      if (!dragging) return;
      dragging = false;
      intend();
    };
    // A click on an in-page link starts a note jump.
    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('a[href^="#"]')) jumpAt = performance.now();
    };

    // A note jump on this page is a new explicit target: the opening placement and the switch anchor give way to
    // it. A hash change arriving with a move to another path belongs to that navigation, not to this visit.
    const onHash = (event: HashChangeEvent) => {
      if (new URL(event.newURL).pathname !== path || new URL(event.oldURL).pathname !== path) return;
      stopPlacing();
      target = { kind: "hash", id: hashId() ?? "" };
      if (anchorRef.current?.chapter === key) anchorRef.current = null;
    };

    const onHide = () => {
      save();
      void positions.flush(slug, true);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") onHide();
    };

    const refreshWinner = async () => {
      const event = await positions.winner(slug);
      if (!alive || !placing || target.kind !== "winner") return;
      target = { kind: "winner", event };
      apply();
    };
    const pull = () => {
      log("positions", "restore", { slug, id: chapter });
      void positions.pull(slug).then(() => refreshWinner());
    };

    // An account change notifies with no slug: every novel's slot may have changed, and the account's own slot is
    // asked for (the first ask may have run before the account was known).
    const unsubscribe = positions.subscribe((changed, change) => {
      if (change === "account") {
        clearTimeout(settleTimer);
        unsaved = null;
        if (placing && target.kind === "winner") pull();
      }
      if ((changed === slug || change === "account") && placing && target.kind === "winner")
        void refreshWinner();
    });
    if (target.kind === "winner") {
      void refreshWinner();
      pull();
    }

    const stopLeave = onLeavePage(() => {
      save();
      void positions.flush(slug);
    });

    for (const type of INPUT_EVENTS) addEventListener(type, stopPlacing, { passive: true, capture: true });
    addEventListener("wheel", onWheel, { passive: true, capture: true });
    addEventListener("touchmove", onWheel, { passive: true, capture: true });
    addEventListener("keydown", onKey, { capture: true });
    addEventListener("pointerdown", onPointer, { capture: true });
    addEventListener("pointerup", onRelease, { capture: true });
    addEventListener("pointercancel", onRelease, { capture: true });
    addEventListener("click", onClick, { capture: true });
    addEventListener("hashchange", onHash);
    addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    scroller.addEventListener("scroll", onScroll, { passive: true });

    const controls: VisitControls = {
      capture: save,
      anchor: () => {
        if (target.kind === "anchor" && !displaced) return { chapter: key, position: target.position };
        const fileUnits = unitsRef.current;
        if (!fileUnits || !finder) return null;
        const start = performance.now();
        const ref = finder.find(heading.current, scroller);
        recordFinder(performance.now() - start);
        return { chapter: key, position: ref ? positionOf(fileUnits, lang, ref) : null };
      },
      finish: () => {
        // A repeated click: the first one navigates.
        if (finishing) return Promise.resolve(false);
        // Nothing to finish before the text is on screen; the link navigates as usual.
        if (!unitsRef.current) return Promise.resolve(true);
        const scope = store.scope();
        stopPlacing();
        clearTimeout(settleTimer);
        unsaved = null;
        log("positions", "finish", { slug, id: chapter });
        positions.hold(slug, positions.newEvent(chapter, null));
        const stored = positions.commit(slug).catch(() => undefined);
        const waited = new Promise<void>((done) => setTimeout(done, FINISH_WAIT_MS));
        finishing = Promise.race([stored, waited]).then(() => alive && store.scope() === scope);
        return finishing;
      },
    };
    controlsRef.current = controls;

    return () => {
      // A movement still waiting for its save is saved from what was read when it happened; anything held is
      // committed and sent.
      save();
      alive = false;
      stopPlacing();
      unsubscribe();
      stopLeave();
      for (const type of INPUT_EVENTS) removeEventListener(type, stopPlacing, { capture: true });
      removeEventListener("wheel", onWheel, { capture: true });
      removeEventListener("touchmove", onWheel, { capture: true });
      removeEventListener("keydown", onKey, { capture: true });
      removeEventListener("pointerdown", onPointer, { capture: true });
      removeEventListener("pointerup", onRelease, { capture: true });
      removeEventListener("pointercancel", onRelease, { capture: true });
      removeEventListener("click", onClick, { capture: true });
      removeEventListener("hashchange", onHash);
      removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
      scroller.removeEventListener("scroll", onScroll);
      if (controlsRef.current === controls) controlsRef.current = null;
      void positions.flush(slug);
    };
  }, [slug, chapter, lang, article, heading, anchorRef, controlsRef]);

  // The text (or placeholder) arriving, or a newer file replacing it, places the visit's target.
  useLayoutEffect(() => {
    unitsRef.current = units;
    settledRef.current = settled;
    applyRef.current();
  }, [units, settled]);
}
