import { useSyncExternalStore } from "react";

/**
 * Whether a Settings sheet is open. Each open sheet holds a claim (SettingsSheet), and app-wide notices read
 * the result to move content that the open sheet would cover into the sheet itself. Claims are counted, so a
 * sheet closing or unmounting can't clear another sheet's open state.
 */
let claims = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Marks a sheet as open until the returned release is called (once). */
export function claimSettingsSheetOpen(): () => void {
  claims += 1;
  if (claims === 1) notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    claims -= 1;
    if (claims === 0) notify();
  };
}

export function useSettingsSheetOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => claims > 0,
    () => false,
  );
}
