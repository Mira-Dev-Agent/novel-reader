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

/**
 * Major version of the content format, and the version of novel manifests and the library index. Readers
 * refuse files with a newer version.
 */
export const SCHEMA_VERSION = 1;

/**
 * Chapter format 2. Chapter files without paragraph ids (see `CHAPTER_IDS_VERSION`) say 1 unless they use a
 * feature of format 2 (see `usesChapterFormat2`), so
 * readers built before format 2 keep reading every chapter that doesn't need it, and report the others as
 * newer content rather than as broken files.
 */
export const CHAPTER_VERSION = 2;

/**
 * Chapter format 3: format 2 plus `ids`, the paragraph identifiers of the chapter's reading units (see
 * `ChapterIds`). Only a file carrying `ids` needs to say 3.
 */
export const CHAPTER_IDS_VERSION = 3;

/** Newest chapter format this reader reads. Files with a higher `schemaVersion` are reported as newer content. */
export const NEWEST_CHAPTER_VERSION = CHAPTER_IDS_VERSION;

/**
 * The two reading slots: `en` is the English translation and `ja` the original text. The `ja` slot keeps its name
 * for every novel, since it appears in file keys, manifests and stored settings; its actual language is the
 * novel's `original` (Japanese unless the novel says otherwise).
 */
export const LANGS = ["en", "ja"] as const;
export const Lang = z.enum(LANGS);
export type Lang = z.infer<typeof Lang>;

/** Languages an original text may be in, as BCP 47 tags. The first is the default for novels that don't say. */
export const ORIGINALS = ["ja", "zh-Hans"] as const;
export const Original = z.enum(ORIGINALS);
export type Original = z.infer<typeof Original>;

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

/**
 * Most entries in each block that holds several reading units (see `shared/units.ts`), and most blocks in each
 * chapter section. Kept as constants so unit addresses can be bounded by the same numbers as the content.
 */
export const LIMITS = {
  chatMsgs: 1_000,
  discordItems: 1_000,
  lineItems: 1_000,
  socialPosts: 50,
  threadPosts: 2_000,
  panelLines: 2_000,
  notes: 200,
  forewordBlocks: 500,
  bodyBlocks: 20_000,
  afterwordBlocks: 500,
} as const;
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

/**
 * One entry of a Discord-style chat: a run of consecutive messages by one author (shown under one name),
 * or a system line such as a call starting or someone joining.
 */
export const DiscordItem = z.discriminatedUnion("k", [
  z
    .object({
      k: z.literal("msg"),
      name: z.string().trim().min(1).max(200),
      lines: z.array(Rich).min(1).max(200),
    })
    .strict(),
  z.object({ k: z.literal("sys"), c: Rich }).strict(),
]);
export type DiscordItem = z.infer<typeof DiscordItem>;

/**
 * The fields of a Discord-style chat: an optional channel header as written, the messages and system lines,
 * and an optional input-bar placeholder. Used by the `discord` block and by chats nested in forum posts and
 * social posts.
 */
const discordChat = {
  title: Label.optional(),
  items: z.array(DiscordItem).min(1).max(LIMITS.discordItems),
  input: Label.optional(),
};
export const DiscordChat = z.object(discordChat).strict();
export type DiscordChat = z.infer<typeof DiscordChat>;

/**
 * A social-media post card; several in one block form a reply chain. Besides the post itself it may carry
 * the parts of a profile page or of an embedded card:
 * - `attribution`: a line above the post naming who reposted it;
 * - `context`: a line above a profile, such as who else follows it;
 * - `button`: a profile's follow button, as written;
 * - `tabs`: the profile page's tab row, drawn under the card;
 * - `card`: a box embedded at the end of the post, such as a channel's subscriber banner;
 * - `chat`: a Discord chat shown inside the post;
 * - `quote`: a quoted post embedded after the text.
 * A post with an empty name is drawn without its avatar and name row.
 */
const ReplyTo = z.object({ label: Label, handle: Label, rest: z.string().max(500) }).strict();

/** A post quoted inside another post: its head, reply line and text. */
export const QuotedPost = z
  .object({
    name: z.string().trim().min(1).max(200),
    handle: z.string().max(200).optional(),
    replyTo: ReplyTo.optional(),
    lines: z.array(Rich).max(200),
  })
  .strict();
export type QuotedPost = z.infer<typeof QuotedPost>;

export const SocialPost = z
  .object({
    attribution: Label.optional(),
    context: Label.optional(),
    name: z.string().max(200),
    handle: z.string().max(200).optional(),
    button: Label.optional(),
    /** "Replying to @x" line: the label in the chapter's language, the handle, and any text after it. */
    replyTo: ReplyTo.optional(),
    lines: z.array(Rich).max(200),
    quote: QuotedPost.optional(),
    card: z
      .object({ lines: z.array(Rich).min(1).max(50) })
      .strict()
      .optional(),
    chat: DiscordChat.optional(),
    tabs: z.array(Label).min(1).max(10).optional(),
  })
  .strict()
  // A post is either named or bare (an empty name). A blank name would be drawn as bare, and a bare post
  // has no name row, so it can't show a handle or a follow button.
  .refine((post) => post.name === "" || post.name.trim() !== "", { message: "blank post name" })
  .refine((post) => post.name !== "" || (post.handle === undefined && post.button === undefined), {
    message: "a post without a name has no handle or button",
  });
export type SocialPost = z.infer<typeof SocialPost>;

/** One line of ASCII art, kept exactly as written: spaces matter and the line may be empty. */
const ArtLine = z.string().max(1_000);

/**
 * Part of a forum post: its own text lines, social posts quoted inside it, ASCII art (drawn in a font with
 * the character widths the art is drawn for), or a Discord chat.
 */
export const ThreadPart = z.discriminatedUnion("k", [
  z.object({ k: z.literal("text"), lines: z.array(Rich).min(1).max(500) }).strict(),
  z.object({ k: z.literal("social"), posts: z.array(SocialPost).min(1).max(50) }).strict(),
  z.object({ k: z.literal("aa"), lines: z.array(ArtLine).min(1).max(200) }).strict(),
  z.object({ k: z.literal("discord"), ...discordChat }).strict(),
]);
export type ThreadPart = z.infer<typeof ThreadPart>;

/**
 * A forum post. The head shows `no`, `name` and `id` as written (the number may keep its punctuation, the ID
 * may be empty or misprinted), then `tail`, any text after the ID such as a thread's closing notice, then the
 * reply anchors `to`, each drawn as `>>n`.
 */
export const ThreadPost = z
  .object({
    no: z.string().min(1).max(20),
    name: z.string().max(200),
    id: z.string().max(100),
    tail: Label.optional(),
    to: z.array(z.string().min(1).max(20)).min(1).max(100).optional(),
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

/**
 * One message bubble of a LINE-style phone chat: the correspondent's (`in`, drawn on the left) or the
 * phone owner's (`out`, drawn on the right). `read` is the read mark shown beside an `out` bubble, as
 * written in the chapter's language.
 */
export const LineItem = z.discriminatedUnion("side", [
  z.object({ side: z.literal("in"), lines: z.array(Rich).min(1).max(200) }).strict(),
  z.object({ side: z.literal("out"), lines: z.array(Rich).min(1).max(200), read: Label.optional() }).strict(),
]);
export type LineItem = z.infer<typeof LineItem>;

/** A panel line drawn centred or right-aligned instead of left-aligned. */
export const AlignedLine = z.object({ align: z.enum(["center", "right"]), c: Rich }).strict();
export type AlignedLine = z.infer<typeof AlignedLine>;
/** A panel line: inline text, left-aligned, or an aligned line. */
export const PanelLine = z.union([Rich, AlignedLine]);
export type PanelLine = z.infer<typeof PanelLine>;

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
  z.object({ t: z.literal("chat"), msgs: z.array(ChatMsg).min(1).max(LIMITS.chatMsgs) }).strict(),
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
  z
    .object({
      t: z.literal("thread"),
      title: Rich,
      posts: z.array(ThreadPost).min(1).max(LIMITS.threadPosts),
    })
    .strict(),
  /**
   * A Discord-style channel or direct-message chat: an optional channel header as written, the messages
   * and system lines, and an optional input-bar placeholder.
   */
  z.object({ t: z.literal("discord"), ...discordChat }).strict(),
  /**
   * A LINE-style phone chat screen: the correspondent's name in the header bar, the message bubbles, and
   * whether the screen shows its input bar.
   */
  z
    .object({
      t: z.literal("line"),
      title: Label.optional(),
      items: z.array(LineItem).min(1).max(LIMITS.lineItems),
      bar: z.literal(true).optional(),
    })
    .strict(),
  /** Social-media posts outside a forum thread. */
  z.object({ t: z.literal("social"), posts: z.array(SocialPost).min(1).max(LIMITS.socialPosts) }).strict(),
  /** The author's footnotes; `n` matches the `fn` markers in the text. */
  z
    .object({
      t: z.literal("notes"),
      items: z
        .array(z.object({ n: z.int().min(1).max(999).optional(), c: Rich }).strict())
        .min(1)
        .max(LIMITS.notes),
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
      lines: z.array(PanelLine).max(LIMITS.panelLines),
    })
    .strict(),
  /** The author's reader poll. */
  z.object({ t: z.literal("poll"), title: Rich, options: z.array(Rich).min(1).max(50) }).strict(),
]);
export type Block = z.infer<typeof Block>;

/** Whether a social post uses any field added in chapter format 2. */
const socialPostIsFormat2 = (post: SocialPost) =>
  post.attribution !== undefined ||
  post.context !== undefined ||
  post.button !== undefined ||
  post.card !== undefined ||
  post.chat !== undefined ||
  post.tabs !== undefined ||
  post.quote !== undefined;

/**
 * Whether blocks use anything added in chapter format 2: the `discord` and `line` blocks, aligned panel
 * lines, the social posts' profile, card, chat and quote fields, and forum posts' `tail`, `to`, ASCII art and chat
 * parts. A chapter using any of them must say `schemaVersion: 2`; one using none says 1.
 */
export function usesChapterFormat2(blocks: readonly Block[]): boolean {
  return blocks.some((block) => {
    switch (block.t) {
      case "discord":
      case "line":
        return true;
      case "panel":
        return block.lines.some((line) => !Array.isArray(line));
      case "social":
        return block.posts.some(socialPostIsFormat2);
      case "thread":
        return block.posts.some(
          (post) =>
            post.tail !== undefined ||
            post.to !== undefined ||
            post.parts.some(
              (part) =>
                part.k === "aa" ||
                part.k === "discord" ||
                (part.k === "social" && part.posts.some(socialPostIsFormat2)),
            ),
        );
      default:
        return false;
    }
  });
}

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
// Paragraph identifiers

/**
 * A paragraph identifier. The upload tool assigns them; readers only compare them for equality, so any short
 * lower-case alphanumeric string is accepted.
 */
export const ParaId = z.string().regex(/^[0-9a-z]{1,32}$/);

/** Most reading units one section's `ids` list may describe. Far above any real chapter; bounds the work. */
export const MAX_SECTION_UNITS = 50_000;
/** Most Japanese identifiers one English unit may list. */
export const MAX_UNIT_REFS = 1_000;

const OwnIds = z.array(ParaId).max(MAX_SECTION_UNITS);
const RefIds = z.array(z.array(ParaId).max(MAX_UNIT_REFS)).max(MAX_SECTION_UNITS);

/**
 * Paragraph identifiers of a chapter's reading units, one entry per unit of each section in the order
 * `unitsOf` (`shared/units.ts`) lists them.
 * - A Japanese file gives each unit its own identifier.
 * - An English file gives each unit the identifiers of the Japanese units it translates, in reading order: one
 *   for a 1:1 match, several when it merges Japanese paragraphs, the same one on each unit a Japanese paragraph
 *   was split into, and none for a unit without a counterpart.
 * The two shapes are told apart by their entries (strings or lists); every section of one file uses the same shape.
 */
export const ChapterIds = z.union([
  z.object({ foreword: OwnIds.optional(), body: OwnIds, afterword: OwnIds.optional() }).strict(),
  z.object({ foreword: RefIds.optional(), body: RefIds, afterword: RefIds.optional() }).strict(),
]);
export type ChapterIds = z.infer<typeof ChapterIds>;

// ---------------------------------------------------------------------------------------------------------
// Files

/**
 * One chapter in one language. The heading and navigation come from the manifest, so the file holds only
 * the text: the author's optional foreword, the story, the optional afterword (which may hold a poll),
 * the translator's notes referenced by `tl` runs, and optionally the paragraph identifiers of its units.
 */
export const ChapterFile = z
  .object({
    schemaVersion: z.union([
      z.literal(SCHEMA_VERSION),
      z.literal(CHAPTER_VERSION),
      z.literal(CHAPTER_IDS_VERSION),
    ]),
    foreword: z.array(Block).max(LIMITS.forewordBlocks).optional(),
    body: z.array(Block).max(LIMITS.bodyBlocks),
    afterword: z.array(Block).max(LIMITS.afterwordBlocks).optional(),
    tlNotes: z.array(TlNote).max(999),
    ids: ChapterIds.optional(),
  })
  .strict()
  // Readers built before format 3 refuse the `ids` key, so a file carrying it must say 3 to be reported to them as
  // newer content rather than as a broken file.
  .refine((chapter) => chapter.ids === undefined || chapter.schemaVersion === CHAPTER_IDS_VERSION, {
    message: "has paragraph ids but says a schemaVersion below 3",
    path: ["schemaVersion"],
  })
  // A format-1 file must stay readable by readers built before format 2, so it may not use its features.
  .refine(
    (chapter) =>
      chapter.schemaVersion !== SCHEMA_VERSION ||
      !usesChapterFormat2([...(chapter.foreword ?? []), ...chapter.body, ...(chapter.afterword ?? [])]),
    { message: "uses chapter format 2 features but says schemaVersion 1", path: ["schemaVersion"] },
  );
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

/**
 * Chapters missing from the list just before an entry, by the author's numbering, e.g. paid chapters that aren't
 * available between two free runs. `from` and `to` are inclusive.
 */
export const Gap = z
  .object({ from: z.int().min(0).max(1_000_000), to: z.int().min(0).max(1_000_000) })
  .strict()
  .refine((gap) => gap.from <= gap.to, { message: "gap ends before it starts" });
export type Gap = z.infer<typeof Gap>;

export const ChapterEntry = z
  .object({
    id: ChapterId,
    /** The author's chapter number as shown, e.g. "4.5"; empty for unnumbered entries like a prologue. */
    no: z.string().max(20),
    /** The English title, and the title in the original language (the `ja` slot). */
    title: z.object({ en: Label.optional(), ja: Label }).strict(),
    /** Languages with a chapter file. Empty means the chapter is listed but has no text yet. */
    langs: z.array(Lang).max(LANGS.length),
    /**
     * Version tag of each language's chapter file. Optional, per language: a manifest without it (from an
     * older upload tool) is still valid. Readers that keep downloaded copies compare it with the tag the copy
     * was saved with to tell when a chapter was changed.
     */
    rev: z.object({ en: Rev.optional(), ja: Rev.optional() }).strict().optional(),
    /** Chapters missing from the list just before this entry. */
    gap: Gap.optional(),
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

/**
 * The novel's title in English and in the original language (the `ja` slot), and optionally the original title
 * romanised (rōmaji for Japanese, pinyin for Chinese).
 */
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
    /** Language of the original text in the `ja` slot; Japanese when absent. */
    original: Original.optional(),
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
    original: NovelManifest.shape.original,
  })
  .strict();
export type LibraryEntry = z.infer<typeof LibraryEntry>;

export const Library = z
  .object({ schemaVersion: z.literal(SCHEMA_VERSION), novels: z.array(LibraryEntry).max(1_000) })
  .strict();
export type Library = z.infer<typeof Library>;
