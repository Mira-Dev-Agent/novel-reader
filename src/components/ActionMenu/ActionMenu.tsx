import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/components/ActionMenu/ActionMenu.module.css";

export interface MenuAction {
  label: string;
  onSelect: () => void;
  /** Shown as a destructive action. */
  danger?: boolean;
}

/**
 * A small popup menu anchored under its trigger. `trigger` renders the button that opens it, given the props
 * it needs (open state, toggle, ref, and the open menu's id for `aria-controls`). The popup shows `info`
 * lines (status text, sizes) above the menu of actions; they sit outside the `role="menu"` element, which
 * may only hold menu items.
 *
 * It closes on Escape (returning focus to the trigger), on a press outside it, when focus moves out of it,
 * and after an action is chosen. Opening moves focus to the first action, and the arrow keys move between
 * actions.
 */
export function ActionMenu({
  label,
  actions,
  info,
  trigger,
  className,
}: {
  label: string;
  actions: readonly MenuAction[];
  info?: ReactNode;
  trigger: (props: {
    open: boolean;
    toggle: () => void;
    ref: RefObject<HTMLButtonElement | null>;
    /** The menu's id while it is open. */
    menuId: string | undefined;
  }) => ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !wrap.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <span
      ref={wrap}
      className={cx(styles.wrap, className)}
      onBlur={(e) => {
        // Focus moving to an element outside closes the menu (tabbing away). A blur with no new focus target
        // is ignored: Safari blurs a button when it is pressed, so closing here would let the trigger's click
        // reopen the menu it should close. Presses outside are handled by the pointerdown listener.
        if (open && e.relatedTarget instanceof Node && !wrap.current?.contains(e.relatedTarget))
          setOpen(false);
      }}
    >
      {trigger({
        open,
        toggle: () => {
          setOpen((o) => !o);
        },
        ref: button,
        menuId: open ? menuId : undefined,
      })}
      {open && (
        <div className={styles.popup}>
          {info && <div className={styles.info}>{info}</div>}
          <div ref={menu} id={menuId} role="menu" aria-label={label}>
            {actions.map((action) => (
              <button
                type="button"
                role="menuitem"
                key={action.label}
                className={cx(styles.item, action.danger && styles.danger)}
                onClick={() => {
                  setOpen(false);
                  button.current?.focus();
                  action.onSelect();
                }}
              >
                {action.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </span>
  );
}
