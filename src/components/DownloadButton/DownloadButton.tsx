import type { Ref } from "react";
import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/components/DownloadButton/DownloadButton.module.css";

/**
 * What a download control shows:
 * - `none`: a circled down arrow (nothing stored);
 * - `queued`: a faint ring (waiting its turn);
 * - `active`: a progress ring, filled to `progress` (0–1), or spinning when there is no measure;
 * - `complete`: a filled circle with a check.
 */
export type DownloadGlyphState =
  { kind: "none" } | { kind: "queued" } | { kind: "active"; progress?: number } | { kind: "complete" };

const R = 9.25;
const CIRCUMFERENCE = 2 * Math.PI * R;

export function DownloadGlyph({ state }: { state: DownloadGlyphState }) {
  if (state.kind === "complete")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" className={styles.glyph}>
        <circle cx="12" cy="12" r={R + 0.9} className={styles.filled} />
        <path d="M7.8 12.3l2.8 2.8 5.6-5.8" className={styles.check} />
      </svg>
    );
  if (state.kind === "none")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" className={styles.glyph}>
        <circle cx="12" cy="12" r={R} className={styles.line} />
        <path d="M12 7.5v8.5M8.3 12.6 12 16.3l3.7-3.7" className={styles.line} />
      </svg>
    );
  const progress = state.kind === "active" ? state.progress : undefined;
  const spinning = state.kind === "active" && progress === undefined;
  // The arc starts at 12 o'clock and runs clockwise; the dash covers the done fraction of the circumference.
  const dash = spinning ? CIRCUMFERENCE * 0.25 : CIRCUMFERENCE * Math.min(1, Math.max(0, progress ?? 0));
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cx(styles.glyph, spinning && styles.spin)}>
      <circle cx="12" cy="12" r={R} className={styles.track} />
      {state.kind === "active" && (
        <circle
          cx="12"
          cy="12"
          r={R}
          className={styles.arc}
          strokeDasharray={`${dash.toFixed(2)} ${CIRCUMFERENCE.toFixed(2)}`}
          transform="rotate(-90 12 12)"
        />
      )}
      {/* A stop square, as the control cancels while a download runs. */}
      <rect x="9.5" y="9.5" width="5" height="5" rx="1" className={styles.stop} />
    </svg>
  );
}

/** A round icon button showing a download state; `label` names the state and what pressing does. */
export function DownloadButton({
  state,
  label,
  onClick,
  ref,
  expanded,
  controls,
  className,
}: {
  state: DownloadGlyphState;
  label: string;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
  expanded?: boolean;
  /** Id of the menu the button opens, while it is open. */
  controls?: string | undefined;
  className?: string;
}) {
  return (
    <button
      type="button"
      ref={ref}
      className={cx(styles.button, className)}
      aria-label={label}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onClick}
    >
      <DownloadGlyph state={state} />
    </button>
  );
}
