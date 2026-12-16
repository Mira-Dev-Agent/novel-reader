import { useEffect, useRef } from "react";
import { isContentScroll, scrollFraction } from "@/src/lib/scroll.ts";
import styles from "@/src/pages/ChapterPage/Progress.module.css";

/** Reading progress along the top edge of the window. */
export function Progress() {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let frame: number | undefined;
    const update = (event?: Event) => {
      if (event?.type === "scroll" && !isContentScroll(event)) return;
      // The position finder reads synchronously on scroll. Paint the latest fraction once
      // after those reads without changing the layout width of the bar.
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const fraction = Math.max(0, Math.min(1, scrollFraction()));
        if (bar.current) bar.current.style.transform = "scaleX(" + String(fraction) + ")";
      });
    };
    update();
    // Scroll events don't bubble; listening in the capture phase on the window catches the page shell's
    // scroll area as well as the document.
    addEventListener("scroll", update, { passive: true, capture: true });
    addEventListener("resize", update);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      removeEventListener("scroll", update, { capture: true });
      removeEventListener("resize", update);
    };
  }, []);
  return (
    <div className={styles.progress} aria-hidden="true">
      <span ref={bar} />
    </div>
  );
}
