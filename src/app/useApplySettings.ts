import { useLayoutEffect } from "react";
import type { Settings } from "../../shared/sync.ts";

/**
 * Mirrors the reading settings onto the document: theme and font as `data-` attributes on `<html>` (the
 * theme tokens in the global stylesheets key off them), text size and line spacing as custom properties,
 * and the reading language as the page language.
 */
export function useApplySettings(settings: Settings): void {
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (settings.theme === "system") delete root.dataset.theme;
    else root.dataset.theme = settings.theme;
    root.dataset.font = settings.font;
    root.style.setProperty("--size", `${String(settings.size)}px`);
    root.style.setProperty("--leading", settings.leading);
    root.lang = settings.lang;
  }, [settings]);
}
