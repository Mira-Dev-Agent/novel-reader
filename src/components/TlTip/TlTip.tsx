/**
 * Floating tip that shows a translator's note next to the words it explains.
 *
 * - Mouse: shown while the pointer is over the annotated words or the tip itself, hidden shortly after it
 *   leaves both (the delay lets the pointer cross the gap into the tip to follow a link).
 * - Keyboard: shown while the annotated words have focus.
 * - Touch: shown after a 450 ms long press on the words; a finger that moves more than 10 px first is
 *   scrolling and cancels it. A touch anywhere else hides the tip.
 * Scrolling or Escape hides it in every case.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TlNote } from "@/shared/schema.ts";
import { RichText } from "@/src/components/blocks/RichText.tsx";
import tl from "@/src/components/blocks/tl.module.css";
import { cx } from "@/src/lib/cx.ts";
import { isContentScroll } from "@/src/lib/scroll.ts";

const HIDE_DELAY = 220;
const PRESS_DELAY = 450;
const PRESS_SLOP = 10;
const MARGIN = 16;

export function TlTip({ root, notes }: { root: RefObject<HTMLElement | null>; notes: readonly TlNote[] }) {
  const [shown, setShown] = useState<{ el: HTMLElement; n: number } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const article = root.current;
    const tip = tipRef.current;
    if (!article || !tip) return;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let pressTimer: ReturnType<typeof setTimeout> | undefined;
    let pressStart: { x: number; y: number } | null = null;
    let shownBy: HTMLElement | null = null;

    const anchorOf = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element ? target.closest<HTMLElement>("[data-tl]") : null;
    const show = (el: HTMLElement) => {
      const n = Number(el.dataset.tl);
      if (!Number.isInteger(n)) return;
      clearTimeout(hideTimer);
      shownBy = el;
      setShown({ el, n });
    };
    const hide = () => {
      clearTimeout(hideTimer);
      shownBy = null;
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
    const onTipLeave = (e: PointerEvent) => {
      if (e.pointerType === "mouse") hideSoon();
    };
    const onFocusIn = (e: FocusEvent) => {
      const el = anchorOf(e.target);
      if (el) show(el);
    };
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      if (anchorOf(e.target) && !tip.contains(next)) hide();
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse") return;
      if (e.target instanceof Node && tip.contains(e.target)) return;
      const el = article.contains(e.target as Node | null) ? anchorOf(e.target) : null;
      if (shownBy && shownBy !== el) hide();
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
      if (e.key === "Escape") hide();
    };

    article.addEventListener("pointerover", onOver);
    article.addEventListener("pointerout", onOut);
    article.addEventListener("focusin", onFocusIn);
    article.addEventListener("focusout", onFocusOut);
    article.addEventListener("contextmenu", onContextMenu);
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
      article.removeEventListener("pointerover", onOver);
      article.removeEventListener("pointerout", onOut);
      article.removeEventListener("focusin", onFocusIn);
      article.removeEventListener("focusout", onFocusOut);
      article.removeEventListener("contextmenu", onContextMenu);
      tip.removeEventListener("pointerenter", onTipEnter);
      tip.removeEventListener("pointerleave", onTipLeave);
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", cancelPress);
      document.removeEventListener("pointercancel", cancelPress);
      document.removeEventListener("keydown", onKey);
      removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [root, notes]);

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
  }, [shown]);

  const note = shown ? notes.find((n) => n.n === shown.n) : undefined;
  return (
    <div ref={tipRef} className={cx(tl.tlTip, note && tl.on)} role="tooltip" aria-hidden={!note}>
      {note && (
        <>
          <b className={tl.k}>{note.n}</b>
          <RichText runs={note.note} />
        </>
      )}
    </div>
  );
}
