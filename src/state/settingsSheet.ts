import { useSyncExternalStore } from "react";

/**
 * Whether the Settings sheet is open. The sheet reports it (SettingsSheet), and app-wide notices read it to
 * move content that the open sheet would cover into the sheet itself. A page has at most one sheet.
 */
let open = false;
const listeners = new Set<() => void>();

export function setSettingsSheetOpen(next: boolean): void {
  if (next === open) return;
  open = next;
  for (const listener of listeners) listener();
}

export function useSettingsSheetOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
    () => false,
  );
}
