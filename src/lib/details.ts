/**
 * Opens every closed `<details>` around the element with the given id, so an in-page link into a collapsed
 * section (such as the author's foreword) lands on visible content. Chromium expands them when navigating to
 * a fragment; Firefox and Safari may not, and their scroll would stop at the closed summary.
 */
export function openDetailsAround(id: string): void {
  for (let el = document.getElementById(id)?.parentElement; el; el = el.parentElement)
    if (el instanceof HTMLDetailsElement) el.open = true;
}

/** The element id an in-page link (`#id`) points to, or null for any other link. */
export function fragmentOf(target: EventTarget | null): string | null {
  const link = target instanceof Element ? target.closest("a") : null;
  const href = link?.getAttribute("href");
  return href?.startsWith("#") && href.length > 1 ? decodeURIComponent(href.slice(1)) : null;
}
