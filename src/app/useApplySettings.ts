import { useLayoutEffect } from "react";
import type { Settings } from "@/shared/sync.ts";

/**
 * Mirrors the reading settings onto the document: theme and font as `data-` attributes on `<html>` (the
 * theme tokens in the global stylesheets key off them), text size and line spacing as custom properties,
 * the reading language as the page language, and the theme's background as the browser's theme colour.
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

  // The browser's own chrome (and an installed app's status bar) takes the background of the theme in effect.
  // Both theme-color tags get it, so whichever one's media query matches shows it. With the "system" theme
  // the background follows the device's dark mode, so a change there updates the colour too.
  useLayoutEffect(() => {
    const apply = () => {
      const background = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
      if (!background) return;
      for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
        meta.content = background;
    };
    apply();
    if (typeof matchMedia === "undefined") return;
    const dark = matchMedia("(prefers-color-scheme: dark)");
    dark.addEventListener("change", apply);
    return () => {
      dark.removeEventListener("change", apply);
    };
  }, [settings.theme]);
}
