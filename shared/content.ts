/**
 * Parsing and checking of content files, plus the bucket keys they live under.
 *
 * Each `parse*` function first checks `schemaVersion` (so a file from a newer upload tool gets a clear
 * "newer format" error instead of a list of shape errors), then the zod shape, then rules that span
 * several fields, such as translator's-note numbers matching their anchors.
 */
import type { z } from "zod";
import {
  CHAPTER_ID_PATTERN,
  LANGS,
  ChapterFile,
  Library,
  NovelManifest,
  SCHEMA_VERSION,
  SLUG_PATTERN,
  type Block,
  type Rich,
} from "./schema.ts";

export type ParseResult<T> = { ok: true; value: T } | { ok: false; newer: boolean; errors: string[] };

// ---------------------------------------------------------------------------------------------------------
// Bucket keys. Segments are checked against the same patterns as the schema, so a key built here can
// never contain "..", slashes or other characters that would reach outside the novel's folder.

export const LIBRARY_KEY = "library.json";

function segment(value: string, pattern: RegExp, what: string): string {
  if (value.length > 64 || !pattern.test(value)) throw new Error(`invalid ${what}`);
  return value;
}

export function manifestKey(slug: string): string {
  return `novels/${segment(slug, SLUG_PATTERN, "slug")}/novel.json`;
}

// `lang` is a plain string because callers pass route parameters; it is checked here.
export function chapterKey(slug: string, id: string, lang: string): string {
  if (!(LANGS as readonly string[]).includes(lang)) throw new Error("invalid language");
  return `novels/${segment(slug, SLUG_PATTERN, "slug")}/chapters/${segment(id, CHAPTER_ID_PATTERN, "chapter id")}.${lang}.json`;
}

export function coverKey(slug: string, key: string): string {
  return `novels/${segment(slug, SLUG_PATTERN, "slug")}/covers/${segment(key, SLUG_PATTERN, "cover key")}.webp`;
}

// ---------------------------------------------------------------------------------------------------------
// Parsing

function versionError(data: unknown): ParseResult<never> | null {
  if (typeof data !== "object" || data === null)
    return { ok: false, newer: false, errors: ["not an object"] };
  const version = (data as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version === "number" && Number.isInteger(version) && version > SCHEMA_VERSION) {
    return {
      ok: false,
      newer: true,
      errors: [`content format ${String(version)} is newer than this reader (${String(SCHEMA_VERSION)})`],
    };
  }
  return null;
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 20).map((issue) => {
    const path = issue.path.map(String).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}

function parseWith<T>(schema: z.ZodType<T>, data: unknown, extra: (value: T) => string[]): ParseResult<T> {
  const version = versionError(data);
  if (version) return version;
  const result = schema.safeParse(data);
  if (!result.success) return { ok: false, newer: false, errors: formatIssues(result.error) };
  const errors = extra(result.data);
  return errors.length ? { ok: false, newer: false, errors } : { ok: true, value: result.data };
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) (seen.has(value) ? repeated : seen).add(value);
  return [...repeated];
}

/** Every `tl` run number used anywhere in a list of blocks. */
function tlRefs(blocks: readonly Block[]): number[] {
  const out: number[] = [];
  const scan = (rich: Rich) => {
    for (const run of rich) if (run.k === "tl") out.push(run.n);
  };
  for (const block of blocks) {
    switch (block.t) {
      case "p":
      case "date":
        scan(block.c);
        break;
      case "chat":
        for (const msg of block.msgs) {
          if (Array.isArray(msg)) scan(msg);
          else msg.text?.forEach(scan);
        }
        break;
      case "panel":
        if (block.title) scan(block.title);
        block.lines.forEach(scan);
        break;
      case "stream":
        scan(block.title);
        break;
      case "stats":
        block.lines.forEach(scan);
        break;
      case "thread":
        scan(block.title);
        for (const post of block.posts)
          for (const part of post.parts) {
            if (part.k === "text") part.lines.forEach(scan);
            else for (const social of part.posts) social.lines.forEach(scan);
          }
        break;
      case "social":
        for (const social of block.posts) social.lines.forEach(scan);
        break;
      case "notes":
        for (const item of block.items) scan(item.c);
        break;
      case "poll":
        scan(block.title);
        block.options.forEach(scan);
        break;
      case "break":
        break;
    }
  }
  return out;
}

/**
 * Checks a chapter file. Beyond the shape, translator's notes must be numbered 1..N in order, and the
 * set of note numbers used by `tl` runs must be exactly 1..N, so every anchor has a note and every note
 * is reachable from the text.
 */
export function parseChapter(data: unknown): ParseResult<ChapterFile> {
  return parseWith(ChapterFile, data, (chapter) => {
    const errors: string[] = [];
    chapter.tlNotes.forEach((note, index) => {
      if (note.n !== index + 1) errors.push(`tlNotes.${String(index)}: expected n=${String(index + 1)}`);
    });
    const refs = new Set(
      tlRefs([...(chapter.foreword ?? []), ...chapter.body, ...(chapter.afterword ?? [])]),
    );
    for (const n of refs)
      if (n > chapter.tlNotes.length) errors.push(`translator's note ${String(n)} is used but missing`);
    for (const note of chapter.tlNotes)
      if (!refs.has(note.n)) errors.push(`translator's note ${String(note.n)} is never used`);
    return errors;
  });
}

/** Checks a novel manifest: unique chapter ids and volume keys, aliases distinct from the slug, a valid default cover. */
export function parseManifest(data: unknown): ParseResult<NovelManifest> {
  return parseWith(NovelManifest, data, (novel) => {
    const errors: string[] = [];
    for (const id of duplicates(novel.chapters.map((c) => c.id))) errors.push(`duplicate chapter id ${id}`);
    for (const key of duplicates(novel.volumes.map((v) => v.key))) errors.push(`duplicate volume ${key}`);
    if (novel.aliases.includes(novel.slug)) errors.push("an alias repeats the slug");
    for (const alias of duplicates(novel.aliases)) errors.push(`duplicate alias ${alias}`);
    novel.chapters.forEach((chapter, index) => {
      if (duplicates(chapter.langs).length) errors.push(`chapters.${String(index)}: duplicate language`);
    });
    if (novel.cover !== undefined && !novel.volumes.some((v) => v.key === novel.cover && v.cover === true))
      errors.push(`default cover ${novel.cover} is not a volume with a cover`);
    return errors;
  });
}

/** Checks the library: no slug or alias may name two novels. */
export function parseLibrary(data: unknown): ParseResult<Library> {
  return parseWith(Library, data, (library) => {
    const names = library.novels.flatMap((novel) => [novel.slug, ...novel.aliases]);
    return duplicates(names).map((name) => `slug or alias ${name} names more than one novel`);
  });
}

// ---------------------------------------------------------------------------------------------------------
// Navigation helpers used by the app

/** Finds a novel by slug or alias; `canonical` is false when an alias matched, so the app can redirect. */
export function findNovel(
  library: Library,
  slug: string,
): { entry: Library["novels"][number]; canonical: boolean } | null {
  for (const entry of library.novels) {
    if (entry.slug === slug) return { entry, canonical: true };
    if (entry.aliases.includes(slug)) return { entry, canonical: false };
  }
  return null;
}

/** Position of a chapter in reading order with its neighbours, or null when the id isn't in the manifest. */
export function chapterNav(novel: NovelManifest, id: string) {
  const index = novel.chapters.findIndex((chapter) => chapter.id === id);
  if (index < 0) return null;
  const chapter = novel.chapters[index];
  if (!chapter) return null;
  return {
    index,
    total: novel.chapters.length,
    chapter,
    prev: novel.chapters[index - 1] ?? null,
    next: novel.chapters[index + 1] ?? null,
  };
}
