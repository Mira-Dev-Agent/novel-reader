import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/components/Spinner/Spinner.module.css";

/**
 * A spinning ring shown while something loads, with `label` (the localized "Loading") as text that screen
 * readers read but isn't drawn. It has no live-region role of its own: the element around it (a status
 * message, a live region) announces it, so the label is announced once. The ring is drawn in `currentColor`,
 * the accent colour unless `className` sets another, and stops turning under reduced motion.
 */
export function Spinner({
  label,
  size = "page",
  className,
}: {
  label: string;
  /** `page` for a page or panel waiting on its content, `inline` beside or within a line of text. */
  size?: "page" | "inline";
  className?: string;
}) {
  return (
    <span className={cx(styles.spinner, styles[size], className)}>
      <svg className={styles.ring} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle className={styles.track} cx="12" cy="12" r="9" />
        <circle className={styles.arc} cx="12" cy="12" r="9" />
      </svg>
      <span className={styles.label}>{label}</span>
    </span>
  );
}
