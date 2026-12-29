/**
 * Floating tip that shows a translator's note next to the words it explains, or an author's footnote next to
 * its marker.
 *
 * Translator's notes:
 * - Mouse: shown while the pointer is over the annotated words or the tip itself, hidden shortly after it
 *   leaves both (the delay lets the pointer cross the gap into the tip to follow a link).
 * - Keyboard: shown while the annotated words have focus.
 * - Touch: a tap focuses the words, which shows the tip as keyboard focus does; it is also shown after a
 *   450 ms long press on the words (a finger that moves more than 10 px first is scrolling and cancels it).
 *   A touch anywhere else hides the tip.
 * - A click or tap on words whose tip isn't showing shows it. The words keep focus when scrolling or Escape
 *   hides the tip, so pressing them again gives no new focus event; the click shows it instead.
 *
 * Footnotes: the marker is a button, so a click, tap, Enter or Space opens the footnote (pressing it again
 * closes it). The tip shows the footnote's text and a link to it in the footnote list. Opened from the keyboard,
 * focus moves to that link, so screen readers announce the footnote and Tab reaches the link; Escape closes
 * the tip and returns focus to the marker. A press outside the tip, or focus moving to another element
 * outside it, closes it.
 *
 * In-page links in the text and the tip (note numbers, back links, the link to a footnote) first open any
 * collapsed foreword or afterword around their target.
 *
 * Scrolling or Escape hides it in every case.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Lang, Rich, TlNote } from "@/shared/schema.ts";
import { RichText } from "@/src/components/blocks/RichText.tsx";
import tl from "@/src/components/blocks/tl.module.css";
import { cx } from "@/src/lib/cx.ts";
import { fragmentOf, openDetailsAround } from "@/src/lib/details.ts";
import { strings } from "@/src/lib/i18n.ts";
import { isContentScroll } from "@/src/lib/scroll.ts";

const HIDE_DELAY = 220;
const PRESS_DELAY = 450;
const PRESS_SLOP = 10;
const MARGIN = 16;
const NO_FOOTNOTES: ReadonlyMap<number, Rich> = new Map();

type Kind = "tl" | "fn";

export function TlTip({
  root,
  notes,
  footnotes = NO_FOOTNOTES,
  lang = "en",
  textLang,
}: {
  root: RefObject<HTMLElement | null>;
  notes: readonly TlNote[];
  /** Author footnote texts by number, for markers rendered as buttons with `data-fn`. */
  footnotes?: ReadonlyMap<number, Rich>;
  /** The interface language, for the tip's name and jump link. */
  lang?: Lang;
  /** The language tag of the chapter text the notes are written in. */
  textLang: string;
}) {
  const [shown, setShown] = useState<{ el: HTMLElement; kind: Kind; n: number } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const tipId = useId();
  /** Set when a footnote is opened from the keyboard, so the next render moves focus into the tip. */
  const focusTip = useRef(false);

  useEffect(() => {
    const article = root.current;
    const tip = tipRef.current;
    if (!article || !tip) return;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let pressTimer: ReturnType<typeof setTimeout> | undefined;
    let pressStart: { x: number; y: number } | null = null;
    let shownBy: HTMLElement | null = null;
    let shownKind: Kind | null = null;

    const anchorOf = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element ? target.closest<HTMLElement>("[data-tl]") : null;
    const markerOf = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element ? target.closest<HTMLElement>("[data-fn]") : null;
    // A footnote marker reports whether its tip is open; the attribute is set here because the tip's state
    // lives in this component, not in the text that renders the marker.
    const setExpanded = (el: HTMLElement | null, expanded: boolean) => {
      if (shownKind !== "fn" || !el) return;
      el.setAttribute("aria-expanded", String(expanded));
      if (expanded) el.setAttribute("aria-controls", tip.id);
      else el.removeAttribute("aria-controls");
    };
    const show = (el: HTMLElement, kind: Kind = "tl") => {
      const n = Number(kind === "tl" ? el.dataset.tl : el.dataset.fn);
      if (!Number.isInteger(n)) return;
      clearTimeout(hideTimer);
      setExpanded(shownBy, false);
      shownBy = el;
      shownKind = kind;
      setExpanded(el, true);
      setShown({ el, kind, n });
    };
    const hide = () => {
      clearTimeout(hideTimer);
      setExpanded(shownBy, false);
      shownBy = null;
      shownKind = null;
      setShown(null);
    };
    const hideSoon = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hide, HIDE_DELAY);
    };
    const cancelPress = () => {
      clearTimeout(pressTimer);
      pressTimer = undefined;
    };

    const onOver = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const el = anchorOf(e.target);
      if (el) show(el);
    };
    const onOut = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const el = anchorOf(e.target);
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      if (el && !el.contains(next) && !tip.contains(next)) hideSoon();
    };
    const onTipEnter = () => {
      clearTimeout(hideTimer);
    };
    // A footnote stays open until closed; only a translator's note follows the pointer.
    const onTipLeave = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && shownKind === "tl") hideSoon();
    };
    const onClick = (e: MouseEvent) => {
      const fragment = fragmentOf(e.target);
      if (fragment) openDetailsAround(fragment);
      // Words that still have focus after their tip was hidden (by scrolling or Escape) get no new focusin
      // when pressed again, so the click shows the tip. The note number inside is a link to the compiled
      // note and is left to it, as in the long-press handling.
      const anchor = anchorOf(e.target);
      if (anchor && shownBy !== anchor && !(e.target instanceof Element && e.target.closest("sup"))) {
        show(anchor);
        return;
      }
      const marker = markerOf(e.target);
      if (!marker) return;
      if (shownBy === marker) hide();
      else {
        // Enter and Space on a button give a click with no pointer presses (detail 0).
        focusTip.current = e.detail === 0;
        show(marker, "fn");
      }
    };
    // Following the tip's link to the footnote list closes the tip.
    const onTipClick = (e: MouseEvent) => {
      const fragment = fragmentOf(e.target);
      if (fragment) openDetailsAround(fragment);
      if (e.target instanceof Element && e.target.closest("a")) hide();
    };
    // Focus leaving the open footnote's tip for anything but its marker closes it.
    const onTipFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      if (shownKind === "fn" && next && !tip.contains(next) && next !== shownBy) hide();
    };
    const onFocusIn = (e: FocusEvent) => {
      const el = anchorOf(e.target);
      if (el) show(el);
    };
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      if (anchorOf(e.target) && !tip.contains(next)) hide();
      // A footnote closes when focus moves to another element; a blur with no new target (Safari blurs a
      // pressed button) is left to the press handling.
      else if (shownKind === "fn" && markerOf(e.target) === shownBy && next && !tip.contains(next)) hide();
    };
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && tip.contains(e.target)) return;
      const inArticle = e.target instanceof Node && article.contains(e.target);
      const el = inArticle ? anchorOf(e.target) : null;
      const marker = inArticle ? markerOf(e.target) : null;
      // A press on the open footnote's own marker is left to its click, which closes it. A mouse press
      // elsewhere closes a footnote; a translator's note shown by the mouse follows the pointer instead.
      if (
        shownBy &&
        shownBy !== el &&
        shownBy !== marker &&
        (e.pointerType !== "mouse" || shownKind === "fn")
      )
        hide();
      if (e.pointerType === "mouse") return;
      // A tap on the note number follows its link instead of starting a long press.
      if (!el || (e.target instanceof Element && e.target.closest("sup"))) return;
      pressStart = { x: e.clientX, y: e.clientY };
      cancelPress();
      pressTimer = setTimeout(() => {
        pressTimer = undefined;
        show(el);
      }, PRESS_DELAY);
    };
    const onMove = (e: PointerEvent) => {
      if (
        pressTimer &&
        pressStart &&
        Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) > PRESS_SLOP
      )
        cancelPress();
    };
    // Stops the browser's own long-press menu from opening over the tip.
    const onContextMenu = (e: MouseEvent) => {
      if (anchorOf(e.target)) e.preventDefault();
    };
    const onScroll = (e: Event) => {
      if (shownBy && isContentScroll(e)) hide();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !shownBy) return;
      const marker = shownKind === "fn" ? shownBy : null;
      const focusInTip = document.activeElement instanceof Node && tip.contains(document.activeElement);
      hide();
      // Returns focus to the marker that opened the footnote when it was inside the tip.
      if (marker && focusInTip) marker.focus();
    };

    article.addEventListener("pointerover", onOver);
    article.addEventListener("pointerout", onOut);
    article.addEventListener("focusin", onFocusIn);
    article.addEventListener("focusout", onFocusOut);
    article.addEventListener("contextmenu", onContextMenu);
    article.addEventListener("click", onClick);
    tip.addEventListener("click", onTipClick);
    tip.addEventListener("focusout", onTipFocusOut);
    tip.addEventListener("pointerenter", onTipEnter);
    tip.addEventListener("pointerleave", onTipLeave);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", cancelPress);
    document.addEventListener("pointercancel", cancelPress);
    document.addEventListener("keydown", onKey);
    // Capture phase: scroll events don't bubble, and the content scrolls in the page shell's area.
    addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      clearTimeout(hideTimer);
      cancelPress();
      setExpanded(shownBy, false);
      article.removeEventListener("pointerover", onOver);
      article.removeEventListener("pointerout", onOut);
      article.removeEventListener("focusin", onFocusIn);
      article.removeEventListener("focusout", onFocusOut);
      article.removeEventListener("contextmenu", onContextMenu);
      article.removeEventListener("click", onClick);
      tip.removeEventListener("click", onTipClick);
      tip.removeEventListener("focusout", onTipFocusOut);
      tip.removeEventListener("pointerenter", onTipEnter);
      tip.removeEventListener("pointerleave", onTipLeave);
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", cancelPress);
      document.removeEventListener("pointercancel", cancelPress);
      document.removeEventListener("keydown", onKey);
      removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [root]);

  // Places the tip above the words when there's room, otherwise below, kept inside the viewport.
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!tip || !shown) return;
    const anchor = shown.el.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    const left = Math.min(
      Math.max(MARGIN, anchor.left + anchor.width / 2 - box.width / 2),
      innerWidth - MARGIN - box.width,
    );
    const top = anchor.top - box.height - 8 >= 8 ? anchor.top - box.height - 8 : anchor.bottom + 8;
    tip.style.left = `${String(left)}px`;
    tip.style.top = `${String(top)}px`;
    if (focusTip.current && shown.kind === "fn") tip.querySelector<HTMLElement>("a")?.focus();
    focusTip.current = false;
  }, [shown]);

  const t = strings(lang);
  const note = shown?.kind === "tl" ? notes.find((n) => n.n === shown.n) : undefined;
  const footnote = shown?.kind === "fn" ? footnotes.get(shown.n) : undefined;
  const open = note !== undefined || footnote !== undefined;
  return (
    <div
      ref={tipRef}
      id={tipId}
      className={cx(tl.tlTip, open && tl.on)}
      // A footnote opened by its button is a small non-modal popup; a translator's note is a tooltip.
      role={footnote ? "dialog" : "tooltip"}
      aria-label={footnote && shown ? t.footnote(shown.n) : undefined}
      aria-hidden={!open}
      // The tip's name and jump link are interface text; the note itself gets the chapter's language back.
      lang={lang}
    >
      {note && (
        <>
          <b className={tl.k}>{note.n}</b>
          <span lang={textLang}>
            <RichText runs={note.note} />
          </span>
        </>
      )}
      {footnote && shown && (
        <>
          <b className={tl.k}>{shown.n}</b>
          <span lang={textLang}>
            <RichText runs={footnote} />
          </span>
          <a className={tl.tipLink} href={`#fn-${String(shown.n)}`}>
            {t.goToFootnote}
          </a>
        </>
      )}
    </div>
  );
}
