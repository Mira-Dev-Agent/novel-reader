import type { ReactNode } from "react";
import styles from "@/src/pages/ChapterPage/Missing.module.css";

/** Centred notice for a chapter or translation that doesn't exist, with its follow-up link or button. */
export function Missing({ children, lang }: { children: ReactNode; lang?: string }) {
  return (
    <div className={styles.missing} lang={lang}>
      {children}
    </div>
  );
}
