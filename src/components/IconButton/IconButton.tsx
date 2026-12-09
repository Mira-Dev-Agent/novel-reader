import type { Ref } from "react";
import { cx } from "@/lib/cx.ts";
import { Icon } from "@/components/IconButton/icons.tsx";
import styles from "@/components/IconButton/IconButton.module.css";

export function IconButton({
  icon,
  label,
  onClick,
  className,
  ref,
  expanded,
}: {
  icon: string;
  label: string;
  onClick: () => void;
  className?: string;
  ref?: Ref<HTMLButtonElement> | undefined;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      ref={ref}
      className={cx(styles.iconBtn, className)}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onClick}
    >
      <Icon d={icon} />
    </button>
  );
}
