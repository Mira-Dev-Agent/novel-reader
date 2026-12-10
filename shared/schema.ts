/**
 * Content format shared by the reader app, the Worker and the local upload tool.
 *
 * Three kinds of JSON file live in the content bucket:
 * - `library.json`: the list of novels shown on the library page.
 * - `novels/<slug>/novel.json`: one novel's manifest. It owns all navigation: chapter order, numbers,
 *   titles and which languages exist, so previous/next links and page titles never come from chapter files.
 * - `novels/<slug>/chapters/<id>.<lang>.json`: one chapter's text in one language, as typed blocks.
 *
 * Text is stored as flat runs rather than HTML, so the app renders it with React elements and never
 * injects markup. The zod schemas here are the single source of truth; the TypeScript types are inferred.
 */
import { z } from "zod";

/** Major version of the content format. Readers refuse files with a newer version. */
export const SCHEMA_VERSION = 1;

export const LANGS = ["en", "ja"] as const;
export const Lang = z.enum(LANGS);
export type Lang = z.infer<typeof Lang>;

/** Lower-case words joined by single hyphens, e.g. `sample-novel`. Used for novel slugs and cover keys. */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Like a slug, but dots are allowed between parts, e.g. `004-3` or `006-4.5-a`. */
export const CHAPTER_ID_PATTERN = /^[a-z0-9]+(?:[-.][a-z0-9]+)*$/;

export const Slug = z.string().max(64).regex(SLUG_PATTERN);
export const CoverKey = z.string().max(64).regex(SLUG_PATTERN);
export const ChapterId = z.string().max(64).regex(CHAPTER_ID_PATTERN);

/**
 * Only absolute https links are allowed anywhere in content. The literal `https://` prefix is required
 * because the stored string is what ends up in `href`: forms like `https:example.com` parse as https but
 * a browser resolves them relative to the current page.
 */
export const HttpsUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!value.startsWith("https://")) return false;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.hostname !== "";
    } catch {
      return false;
    }
  }, "must be an absolute https URL");

const Text = z.string().min(1).max(20_000);
const Label = z.string().min(1).max(500);
/** A paragraph of plain text, such as one paragraph of a synopsis. */
const Paragraph = z.string().min(1).max(5_000);
const Localized = z.object({ en: Label, ja: Label }).strict();
/** A colour as `#rrggbb`. */
export const Hex = z.string().regex(/^#[0-9a-f]{6}$/i);

// ---------------------------------------------------------------------------------------------------------
// Inline text

/**
 * One piece of inline text.
 * - `t`: plain text, optionally bold, italic, underlined (`u`) and/or struck through (`s`).
 * - `fn`: an author's footnote marker; its text is in the chapter's `notes` block.
 * - `tl`: text carrying a translator's note; `n` is the note's number in the chapter's `tlNotes`.
 * - `a`: an external link.
 */
const TextRun = z
  .object({
    k: z.literal("t"),
    text: Text,
    b: z.literal(true).optional(),
    i: z.literal(true).optional(),
    u: z.literal(true).optional(),
    s: z.literal(true).optional(),
  })
  .strict();
const FootnoteRun = z.object({ k: z.literal("fn"), n: z.int().min(1).max(999) }).strict();
const NoteRun = z
  .object({
    k: z.literal("tl"),
    n: z.int().min(1).max(999),
    text: Text,
    b: z.literal(true).optional(),
    i: z.literal(true).optional(),
    u: z.literal(true).optional(),
    s: z.literal(true).optional(),
  })
  .strict();
const LinkRun = z
  .object({ k: z.literal("a"), href: HttpsUrl, text: Text, i: z.literal(true).optional() })
  .strict();

export const Run = z.discriminatedUnion("k", [TextRun, FootnoteRun, NoteRun, LinkRun]);
export type Run = z.infer<typeof Run>;

/** A line or paragraph of inline text. */
export const Rich = z.array(Run).min(1).max(2_000);
export type Rich = z.infer<typeof Rich>;

// ---------------------------------------------------------------------------------------------------------
// Blocks

/** A social-media post card; several in one block form a reply chain. */
export const SocialPost = z
  .object({
    name: z.string().max(200),
    handle: z.string().max(200).optional(),
    /** "Replying to @x" line: the label in the chapter's language, the handle, and any text after it. */
    replyTo: z
      .object({ label: Label, handle: Label, rest: z.string().max(500) })
      .strict()
      .optional(),
    lines: z.array(Rich).max(200),
  })
  .strict();
export type SocialPost = z.infer<typeof SocialPost>;

/** Part of a forum post: its own text lines, or a social post quoted inside it. */
export const ThreadPart = z.discriminatedUnion("k", [
  z.object({ k: z.literal("text"), lines: z.array(Rich).min(1).max(500) }).strict(),
  z.object({ k: z.literal("social"), posts: z.array(SocialPost).min(1).max(50) }).strict(),
]);
export type ThreadPart = z.infer<typeof ThreadPart>;

export const ThreadPost = z
  .object({
    no: z.string().min(1).max(20),
    name: z.string().max(200),
    id: z.string().max(100),
    /** Highlighted posters: the protagonist's sister, or other recurring regulars. */
    mark: z.enum(["sister", "fixed"]).optional(),
    parts: z.array(ThreadPart).max(100),
  })
  .strict();
export type ThreadPost = z.infer<typeof ThreadPost>;

/**
 * A Super Chat in a live chat: the sender's name and amount on a header in the tier's colour, and an
 * optional message on a lighter body.
 */
export const SuperChat = z
  .object({
    k: z.literal("sc"),
    name: z.string().max(200),
    amount: Label,
    color: Hex,
    text: z.array(Rich).min(1).max(50).optional(),
    textColor: Hex.optional(),
  })
  .strict();
export type SuperChat = z.infer<typeof SuperChat>;

/** One live-chat entry: an ordinary message, or a Super Chat. */
export const ChatMsg = z.union([Rich, SuperChat]);
export type ChatMsg = z.infer<typeof ChatMsg>;

export const Block = z.discriminatedUnion("t", [
  /** Paragraph. `style` marks dialogue or shouted lines for different spacing and weight. */
  z.object({ t: z.literal("p"), c: Rich, style: z.enum(["dlg", "shout"]).optional() }).strict(),
  /** In-story date line, e.g. "April 3rd". */
  z.object({ t: z.literal("date"), c: Rich }).strict(),
  /** Scene break. */
  z.object({ t: z.literal("break") }).strict(),
  /** Live-chat messages shown in a chat panel. */
  z.object({ t: z.literal("chat"), msgs: z.array(ChatMsg).min(1).max(1_000) }).strict(),
  /** Stream summary card: title plus label/value statistics (views, likes, dislikes, ...). */
  z
    .object({
      t: z.literal("stream"),
      title: Rich,
      stats: z.array(z.object({ label: Label, value: z.string().max(200) }).strict()).max(20),
      /** Like and dislike counts for the ratio bar, when the summary has them. */
      likes: z.int().min(0).optional(),
      dislikes: z.int().min(0).optional(),
    })
    .strict(),
  /** Standalone statistics lines, e.g. a subscriber count. */
  z.object({ t: z.literal("stats"), lines: z.array(Rich).min(1).max(20) }).strict(),
  /** Forum thread with numbered posts. */
  z.object({ t: z.literal("thread"), title: Rich, posts: z.array(ThreadPost).min(1).max(2_000) }).strict(),
  /** Social-media posts outside a forum thread. */
  z.object({ t: z.literal("social"), posts: z.array(SocialPost).min(1).max(50) }).strict(),
  /** The author's footnotes; `n` matches the `fn` markers in the text. */
  z
    .object({
      t: z.literal("notes"),
      items: z
        .array(z.object({ n: z.int().min(1).max(999).optional(), c: Rich }).strict())
        .min(1)
        .max(200),
    })
    .strict(),
  /**
   * Any other coloured box in the story (a viewer question card, a profile banner, a call screen, ...),
   * drawn with its background and text colours, an optional centred title and its lines.
   */
  z
    .object({
      t: z.literal("panel"),
      bg: Hex,
      fg: Hex.optional(),
      title: Rich.optional(),
      lines: z.array(Rich).max(2_000),
    })
    .strict(),
  /** The author's reader poll. */
  z.object({ t: z.literal("poll"), title: Rich, options: z.array(Rich).min(1).max(50) }).strict(),
]);
export type Block = z.infer<typeof Block>;

/**
 * A translator's note. The term is plain text; the note may hold links. Neither may hold note anchors or
 * footnote markers, so notes can't point at other notes.
 */
export const TlNote = z
  .object({
    n: z.int().min(1).max(999),
    term: z.array(TextRun).min(1).max(2_000),
    note: z
      .array(z.discriminatedUnion("k", [TextRun, LinkRun]))
      .min(1)
      .max(2_000),
  })
  .strict();
export type TlNote = z.infer<typeof TlNote>;

// ---------------------------------------------------------------------------------------------------------
// Files

/**
 * One chapter in one language. The heading and navigation come from the manifest, so the file holds only
 * the text: the author's optional foreword, the story, the optional afterword (which may hold a poll),
 * and the translator's notes referenced by `tl` runs.
 */
export const ChapterFile = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    foreword: z.array(Block).max(500).optional(),
    body: z.array(Block).max(20_000),
    afterword: z.array(Block).max(500).optional(),
    tlNotes: z.array(TlNote).max(999),
  })
  .strict();
export type ChapterFile = z.infer<typeof ChapterFile>;

/**
 * A chapter file's version tag: a short hash of the file's exact bytes, written by the upload tool. Only its
 * equality matters to readers, so any printable ASCII without spaces is accepted, leaving the tool free to
 * change the hash's encoding or length without breaking readers that are already deployed.
 */
export const Rev = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/);

export const ChapterEntry = z
  .object({
    id: ChapterId,
    /** The author's chapter number as shown, e.g. "4.5"; empty for unnumbered entries like a prologue. */
    no: z.string().max(20),
    title: z.object({ en: Label.optional(), ja: Label }).strict(),
    /** Languages with a chapter file. Empty means the chapter is listed but has no text yet. */
    langs: z.array(Lang).max(LANGS.length),
    /**
     * Version tag of each language's chapter file. Optional, per language: a manifest without it (from an
     * older upload tool) is still valid. Readers that keep downloaded copies compare it with the tag the copy
     * was saved with to tell when a chapter was changed.
     */
    rev: z.object({ en: Rev.optional(), ja: Rev.optional() }).strict().optional(),
  })
  .strict();
export type ChapterEntry = z.infer<typeof ChapterEntry>;

export const Volume = z
  .object({ key: CoverKey, title: Localized, url: HttpsUrl.optional(), cover: z.boolean().optional() })
  .strict();
export type Volume = z.infer<typeof Volume>;

/**
 * A titled run of consecutive chapters, such as an arc on the source site's contents page. It starts at
 * the chapter `first` and runs up to the chapter before the next part's `first`.
 */
export const Part = z
  .object({ title: z.object({ en: Label.optional(), ja: Label }).strict(), first: ChapterId })
  .strict();
export type Part = z.infer<typeof Part>;

export const NovelTitle = z.object({ en: Label, ja: Label, romaji: Label.optional() }).strict();

export const Synopsis = z
  .object({
    en: z.array(Paragraph).min(1).max(50),
    ja: z.array(Paragraph).min(1).max(50),
    /** Where the synopsis comes from, e.g. the publisher's text for volume 1. */
    source: Localized.optional(),
  })
  .strict();

/** Where the original is published: the author's web postings and the print publisher. */
export const Sources = z
  .object({
    web: z
      .array(z.object({ name: Label, ja: Label, url: HttpsUrl, used: z.boolean().optional() }).strict())
      .max(20),
    print: Localized.optional(),
  })
  .strict();

export const NovelManifest = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    slug: Slug,
    /** Older or alternative slugs that redirect to `slug`. */
    aliases: z.array(Slug).max(20),
    title: NovelTitle,
    tagline: Localized.optional(),
    synopsis: Synopsis.optional(),
    sources: Sources.optional(),
    volumes: z.array(Volume).max(200),
    /** Default cover: the key of a volume with `cover: true`. */
    cover: CoverKey.optional(),
    illustrator: Label.optional(),
    publisher: Label.optional(),
    /** Two colours for the placeholder cover when no image exists. */
    colors: z.tuple([Hex, Hex]).optional(),
    chapters: z.array(ChapterEntry).max(10_000),
    /** Headings that split the chapter list, in reading order. Chapters before the first part have none. */
    parts: z.array(Part).max(1_000).optional(),
  })
  .strict();
export type NovelManifest = z.infer<typeof NovelManifest>;

export const LibraryEntry = z
  .object({
    slug: Slug,
    aliases: z.array(Slug).max(20),
    title: NovelTitle,
    tagline: Localized.optional(),
    synopsis: Synopsis.optional(),
    cover: CoverKey.optional(),
    colors: NovelManifest.shape.colors,
    chapterCount: z.int().min(0),
    /** Chapters with an English file. */
    translatedCount: z.int().min(0),
  })
  .strict();
export type LibraryEntry = z.infer<typeof LibraryEntry>;

export const Library = z
  .object({ schemaVersion: z.literal(SCHEMA_VERSION), novels: z.array(LibraryEntry).max(1_000) })
  .strict();
export type Library = z.infer<typeof Library>;
