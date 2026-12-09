/**
 * Loads content files from the content API (`/api/content/<bucket key>`) and checks them with the shared
 * parsers before any of it reaches the page.
 *
 * Successful loads are kept in memory for the rest of the session, so moving between pages doesn't fetch the
 * same file twice; a failed load is forgotten so "Try again" fetches it afresh.
 */
import {
  LIBRARY_KEY,
  chapterKey,
  coverKey,
  manifestKey,
  parseChapter,
  parseLibrary,
  parseManifest,
  type ParseResult,
} from "../../shared/content.ts";
import type { ChapterFile, Lang, Library, NovelManifest } from "../../shared/schema.ts";

export const CONTENT_PATH = "/api/content/";

/**
 * Why a load failed:
 * - `missing`: the file doesn't exist (404);
 * - `newer`: the file uses a content format this build doesn't know, so a reload should pick up a newer app;
 * - `invalid`: the file exists but failed the checks;
 * - `failed`: the network or server failed; trying again may work.
 */
export type ContentErrorKind = "missing" | "newer" | "invalid" | "failed";

export class ContentError extends Error {
  constructor(
    readonly kind: ContentErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ContentError";
  }
}

const cache = new Map<string, Promise<unknown>>();

async function fetchParsed<T>(key: string, parse: (data: unknown) => ParseResult<T>): Promise<T> {
  let response: Response;
  try {
    response = await fetch(CONTENT_PATH + key, { headers: { accept: "application/json" } });
  } catch (error) {
    throw new ContentError("failed", "network error", { cause: error });
  }
  if (response.status === 404) throw new ContentError("missing", `${key} not found`);
  if (!response.ok) throw new ContentError("failed", `${key}: HTTP ${String(response.status)}`);
  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    throw new ContentError("invalid", `${key} is not JSON`, { cause: error });
  }
  const result = parse(data);
  if (!result.ok) {
    console.warn(`Content check failed for ${key}`, result.errors);
    throw new ContentError(result.newer ? "newer" : "invalid", result.errors.join("; "));
  }
  return result.value;
}

function cached<T>(key: string, parse: (data: unknown) => ParseResult<T>): Promise<T> {
  const hit = cache.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const promise = fetchParsed(key, parse);
  cache.set(key, promise);
  promise.catch(() => cache.delete(key));
  return promise;
}

export const loadLibrary = (): Promise<Library> => cached(LIBRARY_KEY, parseLibrary);
export const loadManifest = (slug: string): Promise<NovelManifest> =>
  cached(manifestKey(slug), parseManifest);
export const loadChapter = (slug: string, id: string, lang: Lang): Promise<ChapterFile> =>
  cached(chapterKey(slug, id, lang), parseChapter);
export const coverUrl = (slug: string, key: string): string => CONTENT_PATH + coverKey(slug, key);

/** Clears the session cache; used by tests. */
export function clearContentCache(): void {
  cache.clear();
}
