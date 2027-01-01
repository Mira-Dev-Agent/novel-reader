import { log, errorName } from "@/src/lib/diagnostics.ts";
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
import { endRestore, saveScroll, scrollRoot, setAppScroll } from "@/src/lib/scroll.ts";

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
    log("router", "invalid path", {}, "warn");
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
const leaveListeners = new Set<() => void>();
/** The path the app last rendered, so a Back/Forward can tell a new page from a hash change on the same one. */
let shownPath = location.pathname;
const notify = () => {
  shownPath = location.pathname;
  log("router", "navigate", { path: routePath(parseRoute(shownPath)) });
  for (const listener of listeners) listener();
};
const leave = () => {
  for (const listener of leaveListeners) listener();
};
let popChangedPath = false;
// Registered when the module loads, so it runs before any component's popstate listener.
addEventListener("popstate", () => {
  popChangedPath = location.pathname !== shownPath;
  // The page left is still rendered and scrolled where the reader left it until the listeners re-render.
  try {
    if (popChangedPath) leave();
    notify();
  } catch (error) {
    log("router", "navigation failed", { error: errorName(error) }, "error");
    throw error;
  }
});

/** Whether the latest Back/Forward moved to another path, rather than to another hash on the same page. */
export function lastPopChangedPath(): boolean {
  return popChangedPath;
}

/**
 * Runs `listener` just before the app moves to another path, while the page being left is still rendered and
 * scrolled where the reader left it: before an in-app navigation changes the address, and before a Back/Forward to
 * another path re-renders. Hash changes within a page don't count. Returns the unsubscribe.
 */
export function onLeavePage(listener: () => void): () => void {
  leaveListeners.add(listener);
  return () => leaveListeners.delete(listener);
}

export function navigate(path: string, replace = false): void {
  if (path === location.pathname) return;
  try {
    leave();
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
  } catch (error) {
    log("router", "navigation failed", { error: errorName(error) }, "error");
    throw error;
  }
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

/**
 * An in-app path rebuilt from its route, so a path made from content values (a slug or chapter id from a file)
 * can only name one of the app's own pages: anything else, such as `//host` or an id with other characters,
 * becomes the library's path.
 */
export const appPath = (path: string): string => routePath(parseRoute(path));

/**
 * An anchor that navigates in-app on a plain click; modified clicks keep the browser's behaviour. `href` is an
 * in-app path and is passed through `appPath`.
 *
 * `onNavigate` runs on a plain click the link handles itself (after `onClick`, the modifier checks and
 * cancellation). The link navigates once it answers true, and only if the app is still on the path the click was
 * made on; false cancels the navigation.
 */
export function Link({
  href: target,
  onClick,
  onNavigate,
  ...rest
}: ComponentProps<"a"> & { href: string; onNavigate?: () => boolean | Promise<boolean> }) {
  const href = appPath(target);
  // A link to the page already shown does nothing.
  const go = () => {
    if (href === location.pathname) return;
    navigate(href);
    setAppScroll(scrollRoot(), 0);
  };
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
    if (!onNavigate) {
      go();
      return;
    }
    const from = location.pathname;
    void Promise.resolve(onNavigate()).then((proceed) => {
      if (proceed && location.pathname === from) go();
    });
  };
  return <a href={href} onClick={handle} {...rest} />;
}
