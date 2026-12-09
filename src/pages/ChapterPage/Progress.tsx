import { useEffect, useRef } from "react";
import { isContentScroll, scrollFraction } from "@/src/lib/scroll.ts";
import styles from "@/src/pages/ChapterPage/Progress.module.css";

/** Reading progress along the top edge of the window. */
export function Progress() {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const update = (event?: Event) => {
      if (event?.type === "scroll" && !isContentScroll(event)) return;
      if (bar.current) bar.current.style.width = `${String(100 * scrollFraction())}%`;
    };
    update();
    // Scroll events don't bubble; listening in the capture phase on the window catches the page shell's
    // scroll area as well as the document.
    addEventListener("scroll", update, { passive: true, capture: true });
    addEventListener("resize", update);
    return () => {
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
