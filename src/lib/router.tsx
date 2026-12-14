/**
 * A small history-based router for the page kinds:
 *   /                       library
 *   /downloads              downloaded novels and storage use
 *   /<slug>                 a novel's contents page
 *   /<slug>/chapters/<id>   a chapter
 * Anything else resolves to the library. `downloads` is reserved: a novel with that slug couldn't be reached.
 * In-app links change the address without reloading the page, and Back/Forward re-render from the new address.
 */
import { useSyncExternalStore, type ComponentProps, type MouseEvent } from "react";
import { CHAPTER_ID_PATTERN, SLUG_PATTERN } from "@/shared/schema.ts";
import { endRestore, saveScroll, markAppScroll, scrollRoot } from "@/src/lib/scroll.ts";

export type Route =
  | { page: "library" }
  | { page: "downloads" }
  | { page: "novel"; slug: string }
  | { page: "chapter"; slug: string; id: string };

export const DOWNLOADS_PATH = "/downloads";

export function parseRoute(pathname: string): Route {
  const parts = pathname.split("/").filter(Boolean).map(safeDecode);
  const [slug, kind, id, ...rest] = parts;
  if (!slug || !SLUG_PATTERN.test(slug) || slug.length > 64) return { page: "library" };
  if (slug === "downloads" && kind === undefined) return { page: "downloads" };
  if (kind === undefined) return { page: "novel", slug };
  if (
    kind === "chapters" &&
    id !== undefined &&
    rest.length === 0 &&
    CHAPTER_ID_PATTERN.test(id) &&
    id.length <= 64
  )
    return { page: "chapter", slug, id };
  return { page: "novel", slug };
}

function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return "";
  }
}

export function routePath(route: Route): string {
  switch (route.page) {
    case "library":
      return "/";
    case "downloads":
      return DOWNLOADS_PATH;
    case "novel":
      return `/${route.slug}`;
    case "chapter":
      return `/${route.slug}/chapters/${route.id}`;
  }
}

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
addEventListener("popstate", notify);

export function navigate(path: string, replace = false): void {
  if (path === location.pathname) return;
  // A position restore still running belongs to the page being left (saveScroll keeps its target).
  if (replace) {
    endRestore();
    history.replaceState(null, "", path);
  } else {
    // Keeps the position of the page being left, for Back to return to.
    saveScroll();
    endRestore();
    history.pushState(null, "", path);
  }
  notify();
}

/** The current path, re-rendering on navigation. */
export function usePath(): string {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => location.pathname,
  );
}

/** An anchor that navigates in-app on a plain click; modified clicks keep the browser's behaviour. */
export function Link({ href, onClick, ...rest }: ComponentProps<"a"> & { href: string }) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    navigate(href);
    markAppScroll();
    scrollRoot().scrollTop = 0;
  };
  return <a href={href} onClick={handle} {...rest} />;
}
