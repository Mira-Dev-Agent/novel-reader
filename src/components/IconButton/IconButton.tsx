import type { Ref } from "react";
import { cx } from "@/src/lib/cx.ts";
import { Icon } from "@/src/components/IconButton/icons.tsx";
import styles from "@/src/components/IconButton/IconButton.module.css";

export function IconButton({
  icon,
  label,
  onClick,
  className,
  ref,
  expanded,
  controls,
}: {
  icon: string;
  label: string;
  onClick: () => void;
  className?: string;
  ref?: Ref<HTMLButtonElement> | undefined;
  expanded?: boolean;
  controls?: string | undefined;
}) {
  return (
    <button
      type="button"
      ref={ref}
      className={cx(styles.iconBtn, className)}
      aria-label={label}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onClick}
    >
      <Icon d={icon} />
    </button>
  );
}
