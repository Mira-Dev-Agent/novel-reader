import { useLayoutEffect } from "react";
import type { Original } from "@/shared/schema.ts";
import type { Settings } from "@/shared/sync.ts";

/**
 * Mirrors the reading settings onto the document: theme and font as `data-` attributes on `<html>` (the
 * theme tokens in the global stylesheets key off them), text size and line spacing as custom properties,
 * and the theme's background as the browser's theme colour. The page language is set by the page shown
 * (`useDocumentLang`), since it depends on the novel as well as the reading language.
 */
export function useApplySettings(settings: Settings): void {
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (settings.theme === "system") delete root.dataset.theme;
    else root.dataset.theme = settings.theme;
    root.dataset.font = settings.font;
    root.style.setProperty("--size", `${String(settings.size)}px`);
    root.style.setProperty("--leading", settings.leading);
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

/**
 * Sets the page language on `<html>` to the interface language of the page shown, and `data-original` to the
 * original language of the novel shown when it isn't Japanese, which the font tokens key off. With `enabled` false
 * it leaves both to another component (a novel's route sets them itself).
 */
export function useDocumentLang(lang: string, original: Original = "ja", enabled = true): void {
  useLayoutEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    root.lang = lang;
    if (original === "ja") delete root.dataset.original;
    else root.dataset.original = original;
  }, [lang, original, enabled]);
}
