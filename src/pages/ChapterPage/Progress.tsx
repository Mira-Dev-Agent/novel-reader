import { useEffect, useRef } from "react";
import styles from "@/src/pages/ChapterPage/Progress.module.css";

/** Reading progress along the top edge of the window. */
export function Progress() {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const update = () => {
      const max = document.documentElement.scrollHeight - innerHeight;
      if (bar.current) bar.current.style.width = `${String(max > 0 ? (100 * scrollY) / max : 0)}%`;
    };
    update();
    addEventListener("scroll", update, { passive: true });
    addEventListener("resize", update);
    return () => {
      removeEventListener("scroll", update);
      removeEventListener("resize", update);
    };
  }, []);
  return (
    <div className={styles.progress} aria-hidden="true">
      <span ref={bar} />
    </div>
  );
}
