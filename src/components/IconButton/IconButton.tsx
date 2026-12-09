import type { Ref } from "react";
import { Icon } from "./icons.tsx";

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
      className={className ? `icon-btn ${className}` : "icon-btn"}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onClick}
    >
      <Icon d={icon} />
    </button>
  );
}
