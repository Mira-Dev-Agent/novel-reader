/**
 * Parsing and checking of content files, plus the bucket keys they live under. The `parse*` functions are the
 * full check the upload tool runs before publishing; the app reads files with the lighter `read*` functions.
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
  NEWEST_CHAPTER_VERSION,
  NovelManifest,
  SCHEMA_VERSION,
  SLUG_PATTERN,
  type Block,
  type ChapterEntry,
  type DiscordChat,
  type Part,
  type Rich,
  type SocialPost,
} from "@/shared/schema.ts";
import { SECTIONS, ownsIds, unitIds, unitsOf } from "@/shared/units.ts";

export type ParseResult<T> = { ok: true; value: T } | { ok: false; newer: boolean; errors: string[] };

// ---------------------------------------------------------------------------------------------------------
// Bucket keys. Segments are checked against the same patterns as the schema, so a key built here can
// never contain "..", slashes or other characters that would reach outside the novel's folder.

export const LIBRARY_KEY = "library.json";

function segment(value: string, pattern: RegExp, what: string): string {
  // The type check matters at run time: content is read as published, and `test` would accept a number.
  if (typeof value !== "string" || value.length > 64 || !pattern.test(value))
    throw new Error(`invalid ${what}`);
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

/**
 * True when `key` is one of the four content key shapes with valid segments. The content API serves only
 * these keys, so a request can never name another object in the bucket or a path outside it.
 */
export function isContentKey(key: string): boolean {
  if (key === LIBRARY_KEY) return true;
  const parts = key.split("/");
  const [root, slug, kind, file, ...rest] = parts;
  if (root !== "novels" || slug === undefined || rest.length) return false;
  if (slug.length > 64 || !SLUG_PATTERN.test(slug)) return false;
  if (kind === "novel.json") return file === undefined;
  if (file === undefined) return false;
  if (kind === "chapters") {
    const match = /^(.+)\.(en|ja)\.json$/.exec(file);
    const id = match?.[1];
    return id !== undefined && id.length <= 64 && CHAPTER_ID_PATTERN.test(id);
  }
  if (kind === "covers") {
    const name = file.endsWith(".webp") ? file.slice(0, -5) : "";
    return name.length > 0 && name.length <= 64 && SLUG_PATTERN.test(name);
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------
// Parsing

/**
 * A "newer format" error when a file's `schemaVersion` is above `newest`, the newest version of that kind of
 * file this build reads (chapters have their own, see `NEWEST_CHAPTER_VERSION`).
 */
function versionError(data: unknown, newest: number): ParseResult<never> | null {
  if (typeof data !== "object" || data === null)
    return { ok: false, newer: false, errors: ["not an object"] };
  const version = (data as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version === "number" && Number.isInteger(version) && version > newest) {
    return {
      ok: false,
      newer: true,
      errors: [`content format ${String(version)} is newer than this reader (${String(newest)})`],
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

function parseWith<T>(
  schema: z.ZodType<T>,
  newest: number,
  data: unknown,
  extra: (value: T) => string[],
): ParseResult<T> {
  const version = versionError(data, newest);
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

/**
 * Every line of inline text in a list of blocks. The author's footnote texts are returned separately so
 * footnote markers can be matched against them.
 */
export function richOf(blocks: readonly Block[]): {
  text: Rich[];
  footnotes: { n?: number | undefined; c: Rich }[];
} {
  const out: Rich[] = [];
  const footnotes: { n?: number | undefined; c: Rich }[] = [];
  const scan = (rich: Rich) => {
    out.push(rich);
  };
  const scanChat = (chat: DiscordChat) => {
    for (const item of chat.items) {
      if (item.k === "msg") item.lines.forEach(scan);
      else scan(item.c);
    }
  };
  const scanSocial = (post: SocialPost) => {
    post.lines.forEach(scan);
    post.quote?.lines.forEach(scan);
    post.card?.lines.forEach(scan);
    if (post.chat) scanChat(post.chat);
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
        for (const line of block.lines) scan(Array.isArray(line) ? line : line.c);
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
            switch (part.k) {
              case "text":
                part.lines.forEach(scan);
                break;
              case "social":
                part.posts.forEach(scanSocial);
                break;
              case "discord":
                scanChat(part);
                break;
              case "aa":
                // ASCII art is plain strings: it holds no runs, notes or footnote markers.
                break;
            }
          }
        break;
      case "social":
        block.posts.forEach(scanSocial);
        break;
      case "discord":
        scanChat(block);
        break;
      case "line":
        for (const item of block.items) item.lines.forEach(scan);
        break;
      case "notes":
        footnotes.push(...block.items);
        break;
      case "poll":
        scan(block.title);
        block.options.forEach(scan);
        break;
      case "break":
        break;
    }
  }
  return { text: out, footnotes };
}

const runsOf = (lines: readonly Rich[], kind: "tl" | "fn") =>
  lines.flatMap((rich) => rich.flatMap((run) => (run.k === kind ? [run.n] : [])));

/**
 * Checks a chapter file. Beyond the shape:
 * - translator's notes are numbered 1..N in order, and the note numbers used by `tl` runs are exactly
 *   1..N, so every anchor has a note and every note is reachable from the text;
 * - every footnote marker has exactly one numbered footnote to point at;
 * - paragraph ids, when present, have one entry per reading unit of each section (see `idErrors`).
 */
export function parseChapter(data: unknown): ParseResult<ChapterFile> {
  return parseWith(ChapterFile, NEWEST_CHAPTER_VERSION, data, (chapter) => {
    const errors: string[] = [];
    chapter.tlNotes.forEach((note, index) => {
      if (note.n !== index + 1) errors.push(`tlNotes.${String(index)}: expected n=${String(index + 1)}`);
    });
    const { text, footnotes } = richOf([
      ...(chapter.foreword ?? []),
      ...chapter.body,
      ...(chapter.afterword ?? []),
    ]);
    // Footnote texts are scanned too: they may carry translator's notes and markers of their own.
    const refs = new Set(runsOf([...text, ...footnotes.map((f) => f.c)], "tl"));
    for (const n of refs)
      if (n > chapter.tlNotes.length) errors.push(`translator's note ${String(n)} is used but missing`);
    for (const note of chapter.tlNotes)
      if (!refs.has(note.n)) errors.push(`translator's note ${String(note.n)} is never used`);
    const targets = footnotes.flatMap((f) => (f.n === undefined ? [] : [f.n]));
    for (const n of duplicates(targets.map(String))) errors.push(`footnote ${n} is defined twice`);
    for (const n of new Set(runsOf([...text, ...footnotes.map((f) => f.c)], "fn")))
      if (!targets.includes(n)) errors.push(`footnote marker ${String(n)} has no footnote`);
    for (const error of idErrors(chapter)) errors.push(error);
    return errors;
  });
}

/**
 * Checks a chapter's paragraph ids against its text. Each section has an `ids` list exactly when the chapter
 * has that section, with one entry per reading unit, so entry `i` describes unit `i`. A Japanese file's own ids
 * are unique across the chapter, since a reading position found by id must name one place; an English unit
 * lists each Japanese id at most once. Whether the English lists name ids of the Japanese file can only be
 * checked by the upload tool, which builds both. At most `MAX_ID_ERRORS` messages are returned: the lists may
 * hold tens of thousands of entries, and a file this broken needs no more detail.
 */
const MAX_ID_ERRORS = 20;

function idErrors(chapter: ChapterFile): string[] {
  const { ids } = chapter;
  if (ids === undefined) return [];
  const errors: string[] = [];
  for (const section of SECTIONS) {
    const blocks = chapter[section];
    const list = unitIds(ids, section);
    if (blocks === undefined) {
      if (list !== undefined) errors.push(`ids.${section}: the chapter has no ${section}`);
      continue;
    }
    if (list === undefined) {
      errors.push(`ids.${section}: missing`);
      continue;
    }
    const units = unitsOf(blocks).length;
    if (list.length !== units)
      errors.push(`ids.${section}: ${String(list.length)} entries for ${String(units)} reading units`);
    if (!ownsIds(ids))
      list.forEach((entry, index) => {
        if (errors.length < MAX_ID_ERRORS && duplicates(entry).length)
          errors.push(`ids.${section}.${String(index)}: lists an id twice`);
      });
  }
  if (ownsIds(ids)) {
    const all = SECTIONS.flatMap((section) => unitIds(ids, section) ?? []).flat();
    for (const id of duplicates(all)) errors.push(`paragraph id ${id} is used twice`);
  }
  return errors.slice(0, MAX_ID_ERRORS);
}

/**
 * Checks a novel manifest: unique chapter ids and volume keys, aliases distinct from the slug, a valid
 * default cover, and parts that each start at a listed chapter, in reading order.
 */
export function parseManifest(data: unknown): ParseResult<NovelManifest> {
  return parseWith(NovelManifest, SCHEMA_VERSION, data, (novel) => {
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
    const position = new Map(novel.chapters.map((c, index) => [c.id, index]));
    let previous = -1;
    (novel.parts ?? []).forEach((part, index) => {
      const at = position.get(part.first);
      if (at === undefined) errors.push(`parts.${String(index)}: chapter ${part.first} is not listed`);
      else if (at <= previous) errors.push(`parts.${String(index)}: starts before or at the previous part`);
      else previous = at;
    });
    return errors;
  });
}

/** Checks the library: no slug or alias may name two novels, and counts must be consistent. */
export function parseLibrary(data: unknown): ParseResult<Library> {
  return parseWith(Library, SCHEMA_VERSION, data, (library) => {
    const names = library.novels.flatMap((novel) => [novel.slug, ...novel.aliases]);
    const errors = duplicates(names).map((name) => `slug or alias ${name} names more than one novel`);
    for (const novel of library.novels)
      if (novel.translatedCount > novel.chapterCount)
        errors.push(`${novel.slug}: more translated chapters than chapters`);
    return errors;
  });
}

// ---------------------------------------------------------------------------------------------------------
// Reading
//
// The reader's side of the format. It refuses a file only when the file says it is in a newer format than this
// build knows, or when its top level isn't an object with the lists every page walks; otherwise it takes the
// file as it is. Whether each field meets the format is the upload tool's check (`parse*` above), made before it
// publishes. A published file that breaks the format anyway is contained where it is shown (the app's error
// boundaries), and values are checked again where they would reach a link, a style, a bucket key or a request
// (src/lib/safe.ts).

function readAs<T>(data: unknown, newest: number, lists: readonly string[]): ParseResult<T> {
  const version = versionError(data, newest);
  if (version) return version;
  if (Array.isArray(data)) return { ok: false, newer: false, errors: ["not an object"] };
  const record = data as Record<string, unknown>;
  const missing = lists.filter((key) => !Array.isArray(record[key]));
  if (missing.length) return { ok: false, newer: false, errors: missing.map((key) => `${key}: not a list`) };
  return { ok: true, value: data as T };
}

/** Reads the library for the app: a newer format is refused, everything else is taken as published. */
export const readLibrary = (data: unknown): ParseResult<Library> =>
  readAs<Library>(data, SCHEMA_VERSION, ["novels"]);

/** Reads a novel manifest for the app; see `readLibrary`. */
export const readManifest = (data: unknown): ParseResult<NovelManifest> =>
  readAs<NovelManifest>(data, SCHEMA_VERSION, ["chapters", "volumes"]);

/** Reads a chapter file for the app; see `readLibrary`. Formats 1 to `NEWEST_CHAPTER_VERSION` are read. */
export const readChapter = (data: unknown): ParseResult<ChapterFile> =>
  readAs<ChapterFile>(data, NEWEST_CHAPTER_VERSION, ["body"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isSlugValue = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && SLUG_PATTERN.test(value);
const isLabel = (value: unknown): value is string => typeof value === "string";
/** A title object with its original-language text, and an English text that is a string when present. */
const hasTitle = (value: unknown): boolean =>
  isRecord(value) && isLabel(value.ja) && (value.en === undefined || isLabel(value.en));

/**
 * The library with only the entries the app can list and link to: objects with a valid slug and a title with
 * its original-language text. Each entry's aliases keep only valid slugs, and a tagline that isn't two strings is
 * dropped. Other entries are left out, so one
 * broken entry hides only itself.
 */
export function usableLibrary(library: Library): Library {
  const novels = (library.novels as readonly unknown[]).flatMap((entry) => {
    if (!isRecord(entry) || !isSlugValue(entry.slug) || !hasTitle(entry.title)) return [];
    const aliases = Array.isArray(entry.aliases) ? entry.aliases.filter(isSlugValue) : [];
    // The tagline is shown outside the entry's own card (a novel's page when its manifest has none), so one
    // that isn't two strings is dropped.
    const tagline =
      isRecord(entry.tagline) && isLabel(entry.tagline.en) && isLabel(entry.tagline.ja)
        ? entry.tagline
        : undefined;
    return [{ ...entry, aliases, tagline } as unknown as Library["novels"][number]];
  });
  return { ...library, novels };
}

/**
 * The manifest with only the chapter entries and volumes the app can show and act on. A chapter needs a valid id,
 * a number string, a list of known languages and a title with its original-language text; a volume needs a valid key and a title
 * object. A chapter's version tags keep only non-empty string tags, and parts are kept only when they are objects with a
 * title. Other entries are left out, so a broken entry never hides the chapters around it, and downloads, saved
 * places and bucket keys only ever see valid ids.
 */
export function usableManifest(novel: NovelManifest): NovelManifest {
  const chapters = (novel.chapters as readonly unknown[])
    .filter(
      (entry): entry is ChapterEntry =>
        isRecord(entry) &&
        typeof entry.no === "string" &&
        typeof entry.id === "string" &&
        entry.id.length <= 64 &&
        CHAPTER_ID_PATTERN.test(entry.id) &&
        Array.isArray(entry.langs) &&
        entry.langs.every((lang) => (LANGS as readonly unknown[]).includes(lang)) &&
        hasTitle(entry.title),
    )
    // Version tags become cache and queue keys, and an empty one would be saved as a tag without a hash check:
    // only non-empty string tags are kept.
    .map((entry) => {
      const rev: unknown = entry.rev;
      if (rev === undefined) return entry;
      const tags = isRecord(rev)
        ? Object.fromEntries(
            Object.entries(rev).filter(
              ([lang, tag]) =>
                (LANGS as readonly string[]).includes(lang) && typeof tag === "string" && tag !== "",
            ),
          )
        : {};
      return { ...entry, rev: tags };
    });
  const volumes = (novel.volumes as readonly unknown[]).filter(
    (entry): entry is NovelManifest["volumes"][number] =>
      isRecord(entry) && isSlugValue(entry.key) && isRecord(entry.title),
  );
  const parts = Array.isArray(novel.parts)
    ? (novel.parts as readonly unknown[]).filter(
        (part): part is Part => isRecord(part) && hasTitle(part.title) && typeof part.first === "string",
      )
    : undefined;
  // `parts` is set either way, so a value that isn't a list never reaches the chapter grouping.
  return { ...novel, chapters, volumes, parts };
}

// ---------------------------------------------------------------------------------------------------------
// Navigation helpers used by the app

/**
 * Finds a novel by slug or alias; `canonical` is false when an alias matched, so the app can redirect. An exact
 * slug always wins over an alias, whatever their order, so an entry's alias can never take over another novel's
 * address. Entries that aren't objects are passed over, and an alias only counts for an entry with a valid slug
 * to redirect to, since the app reads the library as published (see "Reading" above).
 */
export function findNovel(
  library: Library,
  slug: string,
): { entry: Library["novels"][number]; canonical: boolean } | null {
  const entries = (library.novels as readonly unknown[]).filter(isRecord);
  const exact = entries.find((entry) => entry.slug === slug);
  if (exact) return { entry: exact as unknown as Library["novels"][number], canonical: true };
  const aliased = entries.find(
    (entry) => isSlugValue(entry.slug) && Array.isArray(entry.aliases) && entry.aliases.includes(slug),
  );
  return aliased ? { entry: aliased as unknown as Library["novels"][number], canonical: false } : null;
}

/** A run of chapters under one part heading; `part` is null for chapters before the first part. */
export interface ChapterGroup {
  part: Part | null;
  /** The group's chapters with their positions in the whole list. */
  chapters: { chapter: ChapterEntry; index: number }[];
}

/**
 * The chapter list split at each part's first chapter. A novel without parts is one untitled group. An
 * untitled leading group is left out when it would be empty.
 */
export function chapterGroups(novel: NovelManifest): ChapterGroup[] {
  const starts = new Map((novel.parts ?? []).map((part) => [part.first, part]));
  const groups: ChapterGroup[] = [{ part: null, chapters: [] }];
  novel.chapters.forEach((chapter, index) => {
    const part = starts.get(chapter.id);
    if (part) groups.push({ part, chapters: [] });
    groups[groups.length - 1]?.chapters.push({ chapter, index });
  });
  return groups.filter((group, index) => index > 0 || group.chapters.length > 0);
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
