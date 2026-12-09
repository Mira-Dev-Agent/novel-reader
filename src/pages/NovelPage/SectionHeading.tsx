import type { ReactNode } from "react";
import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/pages/NovelPage/SectionHeading.module.css";

/** Small uppercase heading for a section of the contents page; `className` adjusts its spacing in context. */
export function SectionHeading({ className, children }: { className?: string; children: ReactNode }) {
  return <h2 className={cx(styles.heading, className)}>{children}</h2>;
}
