/**
 * Checks made where a value from a content file is used, not when the file is read (shared/content.ts reads
 * files as published). Each helper returns the value only when it is safe for that one use, so a bad value
 * is dropped at the point where it could do harm: a link that isn't https, a colour that could inject other
 * CSS, or a key segment that could name another object in the bucket.
 */
import { CHAPTER_ID_PATTERN, Hex, HttpsUrl, SLUG_PATTERN } from "@/shared/schema.ts";

/** The value when it is an absolute https URL (the only links content may carry), otherwise undefined. */
export function safeHref(value: unknown): string | undefined {
  return HttpsUrl.safeParse(value).success ? (value as string) : undefined;
}

/** The host name of an https link without a leading "www.", or undefined when the link isn't one. */
export function hostOf(value: unknown): string | undefined {
  const href = safeHref(value);
  return href === undefined ? undefined : new URL(href).hostname.replace(/^www\./, "");
}

/**
 * The value when it is a `#rrggbb` colour, otherwise undefined. Colours go into CSS custom properties, where
 * any other string could carry further declarations or a `url()`.
 */
export function safeColor(value: unknown): string | undefined {
  return Hex.safeParse(value).success ? (value as string) : undefined;
}

/** Whether the value can be used as a novel slug or a cover key in a bucket key, a route or a sync change. */
export function isSlug(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && SLUG_PATTERN.test(value);
}

/** Whether the value can be used as a chapter id in a bucket key, a route or a sync change. */
export function isChapterId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && CHAPTER_ID_PATTERN.test(value);
}

/**
 * A React key for a library or manifest entry: its slug when it has a string one, otherwise its position, so an
 * entry without a usable slug (or one that isn't an object) still gets a key of its own.
 */
export function entryKey(entry: unknown, index: number): string {
  const slug = typeof entry === "object" && entry !== null ? (entry as { slug?: unknown }).slug : undefined;
  return typeof slug === "string" ? slug : `#${String(index)}`;
}
