import { describe, expect, it } from "vitest";
import {
  chapterKey,
  chapterGroups,
  chapterNav,
  coverKey,
  findNovel,
  isContentKey,
  manifestKey,
  parseChapter,
  parseLibrary,
  parseManifest,
  readChapter,
  readLibrary,
  readManifest,
  usableLibrary,
  usableManifest,
} from "@/shared/content.ts";
import {
  CHAPTER_IDS_VERSION,
  CHAPTER_VERSION,
  MAX_SECTION_UNITS,
  NEWEST_CHAPTER_VERSION,
  SCHEMA_VERSION,
  usesChapterFormat2,
  type Block,
  type Library,
  type NovelManifest,
} from "@/shared/schema.ts";

const t = (text: string) => ({ k: "t" as const, text });

const manifest: NovelManifest = {
  schemaVersion: SCHEMA_VERSION,
  slug: "sample-novel",
  aliases: ["old-name"],
  title: { en: "Sample", ja: "サンプル" },
  volumes: [{ key: "vol1", title: { en: "Volume 1", ja: "第1巻" }, cover: true }],
  cover: "vol1",
  chapters: [
    { id: "001-prologue", no: "", title: { en: "Prologue", ja: "プロローグ" }, langs: ["en", "ja"] },
    { id: "006-4.5-a", no: "4.5", title: { ja: "外伝" }, langs: ["ja"] },
    { id: "007", no: "5", title: { ja: "未訳" }, langs: [] },
  ],
};

describe("bucket keys", () => {
  it("builds keys from valid segments", () => {
    expect(manifestKey("sample-novel")).toBe("novels/sample-novel/novel.json");
    expect(chapterKey("sample-novel", "006-4.5-a", "en")).toBe(
      "novels/sample-novel/chapters/006-4.5-a.en.json",
    );
    expect(coverKey("sample-novel", "vol1")).toBe("novels/sample-novel/covers/vol1.webp");
  });

  it.each(["..", "a/b", "A", "a..b", "-a", "a-", "%2e%2e", "a b", ""])("rejects the segment %j", (bad) => {
    expect(() => manifestKey(bad)).toThrow();
    expect(() => chapterKey("ok", bad, "en")).toThrow();
    expect(() => coverKey("ok", bad)).toThrow();
  });

  it("rejects unknown languages", () => {
    expect(() => chapterKey("ok", "001", "fr")).toThrow();
  });
});

describe("parseManifest", () => {
  it("accepts a valid manifest", () => {
    expect(parseManifest(manifest)).toEqual({ ok: true, value: manifest });
  });

  it("reports a newer format separately", () => {
    const result = parseManifest({ ...manifest, schemaVersion: SCHEMA_VERSION + 1 });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.newer).toBe(true);
  });

  it("rejects unknown fields and bad values", () => {
    expect(parseManifest({ ...manifest, extra: 1 }).ok).toBe(false);
    expect(parseManifest({ ...manifest, slug: "../x" }).ok).toBe(false);
    expect(parseManifest(null).ok).toBe(false);
  });

  it("rejects duplicate ids, a self alias and a missing cover", () => {
    const first = manifest.chapters[0];
    if (!first) throw new Error("fixture");
    const bad = { ...manifest, aliases: ["sample-novel"], cover: "vol9", chapters: [first, first] };
    const result = parseManifest(bad);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain("duplicate chapter id 001-prologue");
      expect(result.errors).toContain("an alias repeats the slug");
      expect(result.errors.some((e) => e.startsWith("default cover"))).toBe(true);
    }
  });

  it("rejects non-https links", () => {
    const bad = {
      ...manifest,
      sources: { web: [{ name: "x", ja: "x", url: "javascript:alert(1)" }] },
    };
    expect(parseManifest(bad).ok).toBe(false);
    const http = {
      ...manifest,
      volumes: [{ key: "vol1", title: { en: "a", ja: "b" }, url: "http://x.test/" }],
    };
    expect(parseManifest(http).ok).toBe(false);
  });
});

describe("chapter version tags", () => {
  const withRev = (rev: unknown) => ({
    ...manifest,
    chapters: manifest.chapters.map((c, index) => (index === 0 ? { ...c, rev } : c)),
  });

  it("accepts manifests with and without tags", () => {
    expect(parseManifest(manifest).ok).toBe(true);
    const tagged = withRev({ en: "3f2a9c1d0b7e", ja: "a1b2c3d4e5f6" });
    expect(parseManifest(tagged)).toEqual({ ok: true, value: tagged });
    expect(parseManifest(withRev({ ja: "a1b2" })).ok).toBe(true);
    expect(parseManifest(withRev({})).ok).toBe(true);
  });

  it("rejects unknown languages, empty or spaced tags and non-objects", () => {
    expect(parseManifest(withRev({ fr: "abc" })).ok).toBe(false);
    expect(parseManifest(withRev({ en: "" })).ok).toBe(false);
    expect(parseManifest(withRev({ en: "a b" })).ok).toBe(false);
    expect(parseManifest(withRev({ en: "x".repeat(129) })).ok).toBe(false);
    expect(parseManifest(withRev("abc")).ok).toBe(false);
  });
});

describe("parseChapter", () => {
  const chapter = {
    schemaVersion: SCHEMA_VERSION,
    body: [
      { t: "date", c: [t("April 3rd")] },
      { t: "p", c: [t("He said "), { k: "tl", n: 1, text: "senpai" }, t(".")], style: "dlg" },
      { t: "break" },
      {
        t: "thread",
        title: [t("Thread")],
        posts: [
          {
            no: "1",
            name: "Anonymous",
            id: "ID:abc",
            mark: "fixed",
            parts: [
              { k: "text", lines: [[t("hello"), { k: "fn", n: 1 }]] },
              {
                k: "social",
                posts: [{ name: "Ren", handle: "@rei", lines: [[{ k: "tl", n: 2, text: "w" }]] }],
              },
            ],
          },
        ],
      },
      { t: "notes", items: [{ n: 1, c: [t("footnote")] }] },
      {
        t: "chat",
        msgs: [
          [t("lol")],
          {
            k: "sc",
            name: "Viewer",
            amount: "¥100",
            color: "#1464c4",
            text: [[{ k: "tl", n: 3, text: "kusa" }]],
          },
        ],
      },
      { t: "panel", bg: "#ffffff", title: [t("Question")], lines: [[t("What would you do?")]] },
    ],
    afterword: [{ t: "poll", title: [t("Poll")], options: [[t("A")], [t("B")]] }],
    tlNotes: [
      {
        n: 1,
        term: [t("senpai")],
        note: [t("An upperclassman. "), { k: "a", href: "https://example.com/", text: "More" }],
      },
      { n: 2, term: [t("w")], note: [t("Laughter.")] },
      { n: 3, term: [t("kusa")], note: [t("Grass: laughter.")] },
    ],
  };

  it("accepts a valid chapter", () => {
    expect(parseChapter(chapter).ok).toBe(true);
  });

  it("rejects a note anchor without a note, and a note that is never used", () => {
    const missing = parseChapter({ ...chapter, tlNotes: chapter.tlNotes.slice(0, 1) });
    expect(!missing.ok && missing.errors).toContain("translator's note 2 is used but missing");
    const unused = parseChapter({
      ...chapter,
      tlNotes: [...chapter.tlNotes, { n: 4, term: [t("x")], note: [t("y")] }],
    });
    expect(!unused.ok && unused.errors).toContain("translator's note 4 is never used");
  });

  it("counts translator's notes and footnote markers inside a Discord chat", () => {
    const discord = {
      t: "discord",
      title: "#club-room",
      items: [
        { k: "msg", name: "Ren", lines: [[t("so much "), { k: "tl", n: 4, text: "kusa" }]] },
        { k: "sys", c: [t("☎ Ren started a call."), { k: "fn", n: 1 }] },
      ],
      input: "Message #club-room",
    };
    const note = { n: 4, term: [t("kusa")], note: [t("Grass: laughter.")] };
    const withChat = {
      ...chapter,
      schemaVersion: CHAPTER_VERSION,
      body: [...chapter.body, discord],
      tlNotes: [...chapter.tlNotes, note],
    };
    expect(parseChapter(withChat).ok).toBe(true);
    const missing = parseChapter({ ...withChat, tlNotes: chapter.tlNotes });
    expect(!missing.ok && missing.errors).toContain("translator's note 4 is used but missing");
    const blankName = parseChapter({
      ...withChat,
      body: [...chapter.body, { ...discord, items: [{ k: "msg", name: "  ", lines: [[t("x")]] }] }],
      tlNotes: chapter.tlNotes,
    });
    expect(blankName.ok).toBe(false);
  });

  it("accepts format 2 chapters, and keeps format 1 to the features readers before it know", () => {
    const line = { t: "line", title: "Kouhai", items: [{ side: "out", lines: [[t("ok")]], read: "Read" }] };
    const body = [...chapter.body, line];
    expect(parseChapter({ ...chapter, schemaVersion: CHAPTER_VERSION, body }).ok).toBe(true);
    const old = parseChapter({ ...chapter, body });
    expect(!old.ok && old.errors.join()).toContain("uses chapter format 2 features");
    // A format 2 file without any format 2 feature is still valid.
    expect(parseChapter({ ...chapter, schemaVersion: CHAPTER_VERSION }).ok).toBe(true);
    const newer = parseChapter({ ...chapter, schemaVersion: NEWEST_CHAPTER_VERSION + 1 });
    expect(!newer.ok && newer.newer).toBe(true);
    // Manifests and the library stay at format 1: 2 is newer for them.
    const manifest2 = parseManifest({ ...manifest, schemaVersion: CHAPTER_VERSION });
    expect(!manifest2.ok && manifest2.newer).toBe(true);
  });

  describe("paragraph ids (format 3)", () => {
    // The sample's body has 7 reading units (date, paragraph, one post, one footnote, two chat messages, one
    // panel line; the break is none) and its afterword 1 (the poll).
    const own = { body: ["a1", "a2", "a3", "a4", "a5", "a6", "a7"], afterword: ["b1"] };
    const refs = { body: [["a1"], ["a2", "a3"], ["a3"], [], ["a5"], ["a6"], ["a7"]], afterword: [["b1"]] };
    const v3 = { ...chapter, schemaVersion: CHAPTER_IDS_VERSION };

    it("accepts a Japanese file's own ids and an English file's lists", () => {
      expect(parseChapter({ ...v3, ids: own }).ok).toBe(true);
      expect(parseChapter({ ...v3, ids: refs }).ok).toBe(true);
      // Format 3 without ids is valid too; a section with no units has an empty list.
      expect(parseChapter(v3).ok).toBe(true);
      const emptyForeword = { ...v3, foreword: [{ t: "break" }], ids: { ...own, foreword: [] } };
      expect(parseChapter(emptyForeword).ok).toBe(true);
    });

    it("requires format 3 for a file with ids", () => {
      for (const schemaVersion of [SCHEMA_VERSION, CHAPTER_VERSION]) {
        const result = parseChapter({ ...chapter, schemaVersion, ids: own });
        expect(!result.ok && result.errors.join()).toContain(
          "has paragraph ids but says a schemaVersion below 3",
        );
      }
    });

    it("needs one entry per reading unit, and a list exactly for each section the chapter has", () => {
      const short = parseChapter({ ...v3, ids: { ...own, body: own.body.slice(0, 6) } });
      expect(!short.ok && short.errors).toContain("ids.body: 6 entries for 7 reading units");
      const noAfterword = parseChapter({ ...v3, ids: { body: own.body } });
      expect(!noAfterword.ok && noAfterword.errors).toContain("ids.afterword: missing");
      const extra = parseChapter({ ...v3, ids: { ...own, foreword: ["c1"] } });
      expect(!extra.ok && extra.errors).toContain("ids.foreword: the chapter has no foreword");
    });

    it("rejects a repeated own id, and an English unit listing an id twice", () => {
      const repeated = parseChapter({ ...v3, ids: { ...own, afterword: ["a1"] } });
      expect(!repeated.ok && repeated.errors).toContain("paragraph id a1 is used twice");
      const twice = parseChapter({ ...v3, ids: { ...refs, afterword: [["b1", "b1"]] } });
      expect(!twice.ok && twice.errors).toContain("ids.afterword.0: lists an id twice");
      // The same Japanese id on several English units is a split paragraph, not an error.
      expect(parseChapter({ ...v3, ids: { ...refs, afterword: [["a3"]] } }).ok).toBe(true);
    });

    it("reports very long broken id lists without throwing, in at most 20 messages", () => {
      const twice = Array.from({ length: MAX_SECTION_UNITS }, () => ["a", "a"]);
      const broken = {
        ...v3,
        foreword: [],
        body: [],
        afterword: [],
        tlNotes: [],
        ids: { foreword: twice, body: twice, afterword: twice },
      };
      const first = `ids.foreword: ${String(MAX_SECTION_UNITS)} entries for 0 reading units`;
      const result = parseChapter(broken);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.errors.length).toBeLessThanOrEqual(20);
      expect(!result.ok && result.errors[0]).toBe(first);
      const repeated = Array.from({ length: MAX_SECTION_UNITS }, (_, index) => `x${String(index % 1_000)}`);
      const many = parseChapter({
        ...broken,
        ids: { foreword: repeated, body: repeated, afterword: repeated },
      });
      expect(!many.ok && many.errors.length).toBeLessThanOrEqual(20);
      expect(!many.ok && many.errors[0]).toBe(first);
    });

    it("rejects mixed shapes and malformed ids", () => {
      const mixed = { body: own.body, afterword: [["b1"]] };
      expect(parseChapter({ ...v3, ids: mixed }).ok).toBe(false);
      for (const bad of ["A1", "a-1", "", "a".repeat(33)])
        expect(parseChapter({ ...v3, ids: { ...own, afterword: [bad] } }).ok).toBe(false);
      expect(parseChapter({ ...v3, ids: { ...own, extra: [] } }).ok).toBe(false);
    });
  });

  it("rejects blank post names and a bare post's handle or button", () => {
    const withPost = (post: object) => ({
      ...chapter,
      body: [...chapter.body, { t: "social", posts: [post] }],
    });
    expect(parseChapter(withPost({ name: "", lines: [[t("card")]] })).ok).toBe(true);
    expect(parseChapter(withPost({ name: " ", lines: [] })).ok).toBe(false);
    expect(parseChapter(withPost({ name: "", handle: "@a", lines: [] })).ok).toBe(false);
    expect(parseChapter(withPost({ name: "", button: "Follow", lines: [] })).ok).toBe(false);
  });

  it("tells which blocks need chapter format 2", () => {
    const post = { name: "Ren", lines: [] };
    const thread = (extra: object, parts: object[] = []) =>
      [
        { t: "thread", title: [t("T")], posts: [{ no: "1", name: "A", id: "ID:x", ...extra, parts }] },
      ] as Block[];
    expect(usesChapterFormat2(chapter.body as Block[])).toBe(false);
    expect(usesChapterFormat2([{ t: "discord", items: [{ k: "sys", c: [t("x")] }] }])).toBe(true);
    expect(usesChapterFormat2([{ t: "line", items: [{ side: "in", lines: [[t("x")]] }] }])).toBe(true);
    expect(usesChapterFormat2([{ t: "panel", bg: "#ffffff", lines: [[t("x")]] }])).toBe(false);
    expect(
      usesChapterFormat2([{ t: "panel", bg: "#ffffff", lines: [{ align: "right", c: [t("x")] }] }]),
    ).toBe(true);
    for (const extra of [
      { attribution: "x" },
      { context: "x" },
      { button: "x" },
      { tabs: ["x"] },
      { card: { lines: [[t("x")]] } },
      { chat: { items: [{ k: "sys", c: [t("x")] }] } },
      { quote: { name: "Q", lines: [[t("x")]] } },
    ]) {
      expect(usesChapterFormat2([{ t: "social", posts: [{ ...post, ...extra }] }] as Block[])).toBe(true);
      expect(usesChapterFormat2(thread({}, [{ k: "social", posts: [{ ...post, ...extra }] }]))).toBe(true);
    }
    expect(usesChapterFormat2(thread({ tail: "Over 1000Thread" }))).toBe(true);
    expect(usesChapterFormat2(thread({ to: ["2"] }))).toBe(true);
    expect(usesChapterFormat2(thread({}, [{ k: "aa", lines: ["  ／＼"] }]))).toBe(true);
    expect(usesChapterFormat2(thread({}, [{ k: "discord", items: [{ k: "sys", c: [t("x")] }] }]))).toBe(true);
    expect(usesChapterFormat2(thread({}, [{ k: "text", lines: [[t("x")]] }]))).toBe(false);
  });

  it("checks notes and footnote markers in every format 2 rich-text place, and keeps ASCII art as written", () => {
    const n = (k: number) => [{ k: "tl", n: k, text: `w${String(k)}` }];
    const body = [
      { t: "panel", bg: "#ffffff", lines: [{ align: "center", c: n(1) }] },
      { t: "line", items: [{ side: "in", lines: [n(2)] }] },
      {
        t: "social",
        posts: [{ name: "Ren", lines: [], quote: { name: "Q", lines: [n(6)] }, card: { lines: [n(3)] } }],
      },
      {
        t: "thread",
        title: [t("T")],
        posts: [
          {
            no: "1",
            name: "A",
            id: "",
            tail: "Over 1000Thread",
            to: ["2", "2"],
            parts: [
              { k: "aa", lines: ["", "　 ／＼  "] },
              { k: "discord", items: [{ k: "msg", name: "B", lines: [n(4)] }] },
              {
                k: "social",
                posts: [{ name: "C", lines: [], chat: { items: [{ k: "sys", c: n(5) }] } }],
              },
            ],
          },
        ],
      },
    ];
    const tlNotes = [1, 2, 3, 4, 5, 6].map((k) => ({ n: k, term: [t("w")], note: [t("note")] }));
    const ok = parseChapter({ schemaVersion: CHAPTER_VERSION, body, tlNotes });
    expect(ok.ok).toBe(true);
    const art = ok.ok && ok.value.body[3]?.t === "thread" ? ok.value.body[3].posts[0]?.parts[0] : undefined;
    expect(art).toEqual({ k: "aa", lines: ["", "　 ／＼  "] });
    const missing = parseChapter({ schemaVersion: CHAPTER_VERSION, body, tlNotes: tlNotes.slice(0, 4) });
    expect(!missing.ok && missing.errors).toContain("translator's note 5 is used but missing");
    expect(!missing.ok && missing.errors).toContain("translator's note 6 is used but missing");
    const readOnIn = parseChapter({
      schemaVersion: CHAPTER_VERSION,
      body: [{ t: "line", items: [{ side: "in", lines: [[t("x")]], read: "Read" }] }],
      tlNotes: [],
    });
    expect(readOnIn.ok).toBe(false);
  });

  it("rejects notes out of order", () => {
    const swapped = parseChapter({ ...chapter, tlNotes: [...chapter.tlNotes].reverse() });
    expect(swapped.ok).toBe(false);
  });

  it("rejects unsafe links and unknown block types", () => {
    const js = parseChapter({
      ...chapter,
      tlNotes: [chapter.tlNotes[1], chapter.tlNotes[1]].map((n, i) => ({
        ...n,
        n: i + 1,
        note: [{ k: "a", href: "javascript:alert(1)", text: "x" }],
      })),
    });
    expect(js.ok).toBe(false);
    expect(parseChapter({ ...chapter, body: [{ t: "html", html: "<b>x</b>" }] }).ok).toBe(false);
    expect(parseChapter({ ...chapter, body: [{ t: "panel", bg: "red", lines: [] }] }).ok).toBe(false);
  });
});

describe("library and navigation", () => {
  const library: Library = {
    schemaVersion: SCHEMA_VERSION,
    novels: [
      {
        slug: "sample-novel",
        aliases: ["old-name"],
        title: { en: "Sample", ja: "サンプル" },
        chapterCount: 3,
        translatedCount: 1,
      },
    ],
  };

  it("rejects a slug shared by two novels", () => {
    const novel = library.novels[0];
    if (!novel) throw new Error("fixture");
    const clash = { ...library, novels: [novel, { ...novel, slug: "other", aliases: ["sample-novel"] }] };
    expect(parseLibrary(clash).ok).toBe(false);
  });

  it("finds novels by slug and alias", () => {
    expect(findNovel(library, "sample-novel")?.canonical).toBe(true);
    expect(findNovel(library, "old-name")?.canonical).toBe(false);
    expect(findNovel(library, "missing")).toBeNull();
  });

  it("passes over library entries that aren't objects or have no alias list", () => {
    const messy = {
      ...library,
      novels: [null, { slug: "bare" }, ...library.novels],
    } as unknown as Library;
    expect(findNovel(messy, "bare")?.canonical).toBe(true);
    expect(findNovel(messy, "old-name")?.entry.slug).toBe("sample-novel");
    expect(findNovel(messy, "missing")).toBeNull();
  });

  it("gives previous and next chapters from the manifest", () => {
    const nav = chapterNav(manifest, "006-4.5-a");
    expect(nav?.index).toBe(1);
    expect(nav?.prev?.id).toBe("001-prologue");
    expect(nav?.next?.id).toBe("007");
    expect(chapterNav(manifest, "001-prologue")?.prev).toBeNull();
    expect(chapterNav(manifest, "nope")).toBeNull();
  });
});

describe("synopsis", () => {
  it("allows long paragraphs", () => {
    const long = "あ".repeat(1_200);
    const result = parseManifest({ ...manifest, synopsis: { en: [long], ja: [long] } });
    expect(result.ok).toBe(true);
  });
});

describe("review fixes", () => {
  const base = {
    schemaVersion: SCHEMA_VERSION,
    body: [{ t: "p", c: [t("text")] }],
    tlNotes: [],
  };
  const link = (href: string) => ({
    ...base,
    body: [{ t: "p", c: [{ k: "tl", n: 1, text: "x" }] }],
    tlNotes: [{ n: 1, term: [t("x")], note: [{ k: "a", href, text: "link" }] }],
  });

  it.each(["https:example.com", "https:/example.com", "https://", "HTTPS://example.com", "//example.com"])(
    "rejects the link %j",
    (href) => {
      expect(parseChapter(link(href)).ok).toBe(false);
    },
  );

  it("accepts an absolute https link", () => {
    expect(parseChapter(link("https://example.com/a?b=c#d")).ok).toBe(true);
  });

  it("rejects note anchors and footnote markers inside translator's notes", () => {
    const nested = {
      ...base,
      body: [{ t: "p", c: [{ k: "tl", n: 1, text: "x" }] }],
      tlNotes: [{ n: 1, term: [t("x")], note: [{ k: "tl", n: 2, text: "y" }] }],
    };
    expect(parseChapter(nested).ok).toBe(false);
    const footnote = { ...nested, tlNotes: [{ n: 1, term: [{ k: "fn", n: 1 }], note: [t("y")] }] };
    expect(parseChapter(footnote).ok).toBe(false);
  });

  it("requires a footnote for every marker, once", () => {
    const marker = { ...base, body: [{ t: "p", c: [t("a"), { k: "fn", n: 1 }] }] };
    const missing = parseChapter(marker);
    expect(!missing.ok && missing.errors).toContain("footnote marker 1 has no footnote");
    const notes = (items: unknown[]) => ({ ...marker, body: [...marker.body, { t: "notes", items }] });
    expect(parseChapter(notes([{ n: 1, c: [t("note")] }])).ok).toBe(true);
    const twice = parseChapter(
      notes([
        { n: 1, c: [t("a")] },
        { n: 1, c: [t("b")] },
      ]),
    );
    expect(!twice.ok && twice.errors).toContain("footnote 1 is defined twice");
    const inside = parseChapter(notes([{ n: 1, c: [t("a"), { k: "fn", n: 2 }] }]));
    expect(!inside.ok && inside.errors).toContain("footnote marker 2 has no footnote");
    // Unnumbered footnotes are allowed alongside numbered ones.
    expect(parseChapter(notes([{ n: 1, c: [t("a")] }, { c: [t("b")] }])).ok).toBe(true);
  });

  it("allows long note terms and bodies", () => {
    const many = Array.from({ length: 600 }, (_, i) => t(String(i)));
    const long = {
      ...base,
      body: [{ t: "p", c: [{ k: "tl", n: 1, text: "x" }] }],
      tlNotes: [{ n: 1, term: many, note: many }],
    };
    expect(parseChapter(long).ok).toBe(true);
  });

  it("rejects more translated chapters than chapters", () => {
    const library = {
      schemaVersion: SCHEMA_VERSION,
      novels: [{ slug: "a", aliases: [], title: { en: "A", ja: "A" }, chapterCount: 1, translatedCount: 2 }],
    };
    expect(parseLibrary(library).ok).toBe(false);
  });

  it.each([
    ["chapter", parseChapter, NEWEST_CHAPTER_VERSION],
    ["manifest", parseManifest, SCHEMA_VERSION],
    ["library", parseLibrary, SCHEMA_VERSION],
  ] as const)("reports a newer %s format even when the shape is incompatible", (_name, parse, newest) => {
    for (const data of [{ schemaVersion: newest + 1 }, { schemaVersion: newest + 1, body: "v2" }]) {
      const result = parse(data);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.newer).toBe(true);
    }
  });
});

describe("isContentKey", () => {
  it.each([
    "library.json",
    "novels/sample-novel/novel.json",
    "novels/sample-novel/chapters/006-4.5-a.en.json",
    "novels/sample-novel/chapters/001-prologue.ja.json",
    "novels/sample-novel/covers/vol1.webp",
  ])("accepts %s", (key) => {
    expect(isContentKey(key)).toBe(true);
  });

  it.each([
    "",
    "novels",
    "novels/sample-novel",
    "novels/sample-novel/novel.json/x",
    "novels/../library.json",
    "novels/sample-novel/chapters/../novel.json",
    "novels/sample-novel/chapters/001.fr.json",
    "novels/sample-novel/chapters/.en.json",
    "novels/sample-novel/covers/vol1.png",
    "novels/sample-novel/covers/.webp",
    "novels/Sample/novel.json",
    "other/sample-novel/novel.json",
    "/library.json",
    "library.json/",
  ])("rejects %j", (key) => {
    expect(isContentKey(key)).toBe(false);
  });
});

describe("parts", () => {
  const part = (first: string, ja: string) => ({ title: { en: ja.toUpperCase(), ja }, first });

  it("accepts parts that start at listed chapters in order", () => {
    const withParts = { ...manifest, parts: [part("001-prologue", "a"), part("007", "b")] };
    expect(parseManifest(withParts).ok).toBe(true);
  });

  it("rejects a part at an unlisted chapter or out of order", () => {
    const result = parseManifest({
      ...manifest,
      parts: [part("007", "b"), part("006-4.5-a", "a"), part("x", "c")],
    });
    expect(!result.ok && result.errors).toEqual([
      "parts.1: starts before or at the previous part",
      "parts.2: chapter x is not listed",
    ]);
  });

  it("rejects two parts starting at the same chapter and an empty title, and accepts no parts", () => {
    expect(parseManifest({ ...manifest, parts: [part("007", "a"), part("007", "b")] }).ok).toBe(false);
    expect(parseManifest({ ...manifest, parts: [part("007", "")] }).ok).toBe(false);
    expect(parseManifest({ ...manifest, parts: [] }).ok).toBe(true);
  });

  it("groups chapters under parts, with leading chapters untitled", () => {
    const groups = chapterGroups({ ...manifest, parts: [part("006-4.5-a", "a")] });
    expect(groups.map((g) => [g.part?.title.ja ?? null, g.chapters.map((c) => c.index)])).toEqual([
      [null, [0]],
      ["a", [1, 2]],
    ]);
  });

  it("keeps one untitled group without parts, and none before a part on the first chapter", () => {
    expect(chapterGroups(manifest).map((g) => g.part)).toEqual([null]);
    const groups = chapterGroups({ ...manifest, parts: [part("001-prologue", "a")] });
    expect(groups.map((g) => g.chapters.length)).toEqual([3]);
  });
});

describe("reading files for the app", () => {
  it("refuses only a newer format or a top level without its lists", () => {
    expect(readLibrary({ schemaVersion: SCHEMA_VERSION + 1, novels: [] })).toMatchObject({
      ok: false,
      newer: true,
    });
    expect(readLibrary({ schemaVersion: SCHEMA_VERSION })).toMatchObject({ ok: false, newer: false });
    expect(readLibrary([])).toMatchObject({ ok: false, newer: false });
    expect(readLibrary("x")).toMatchObject({ ok: false, newer: false });
    expect(readManifest({ schemaVersion: SCHEMA_VERSION, chapters: [] })).toMatchObject({ ok: false });
    expect(readChapter({ schemaVersion: NEWEST_CHAPTER_VERSION + 1, body: [] })).toMatchObject({
      newer: true,
    });
  });

  it("takes anything else as published, unknown fields and broken entries included", () => {
    const library = { schemaVersion: SCHEMA_VERSION, novels: [null, { slug: 5 }], later: true };
    expect(readLibrary(library)).toEqual({ ok: true, value: library });
    const manifest = { schemaVersion: SCHEMA_VERSION, slug: "a", chapters: [{}], volumes: [], extra: 1 };
    expect(readManifest(manifest)).toEqual({ ok: true, value: manifest });
    for (const version of [SCHEMA_VERSION, CHAPTER_VERSION, CHAPTER_IDS_VERSION]) {
      const chapter = { schemaVersion: version, body: [{ t: "unknown" }] };
      expect(readChapter(chapter)).toEqual({ ok: true, value: chapter });
    }
  });
});

describe("usable entries", () => {
  const chapterEntry = { id: "001", no: "1", title: { ja: "一" }, langs: ["ja"] };

  it("keeps only chapters, volumes and parts the app can use", () => {
    const novel = {
      ...manifest,
      chapters: [
        null,
        { ...chapterEntry, id: 2 },
        { ...chapterEntry, langs: ["fr"] },
        { id: "003" },
        chapterEntry,
      ],
      volumes: [{ key: "Volume 1", title: {} }, null, { key: "v2", title: { en: "2", ja: "2" } }],
      parts: [null, { title: { ja: "第一部" }, first: "001" }],
    } as unknown as NovelManifest;
    const usable = usableManifest(novel);
    expect(usable.chapters).toEqual([chapterEntry]);
    expect(usable.volumes.map((v) => v.key)).toEqual(["v2"]);
    expect(usable.parts).toEqual([{ title: { ja: "第一部" }, first: "001" }]);
    expect(chapterNav(usable, "001")?.index).toBe(0);
  });

  it("keeps only library entries with a valid slug and title, and only valid aliases", () => {
    const library = {
      schemaVersion: SCHEMA_VERSION,
      novels: [
        null,
        { slug: "bad slug", title: { ja: "x" } },
        { slug: "ok", title: { ja: "x" }, aliases: ["old", 5] },
      ],
    } as unknown as Library;
    expect(usableLibrary(library).novels).toEqual([{ slug: "ok", title: { ja: "x" }, aliases: ["old"] }]);
  });

  it("lets an exact slug win over another entry's alias, and ignores aliases of entries without a valid slug", () => {
    const library = {
      schemaVersion: SCHEMA_VERSION,
      novels: [
        { slug: "first", aliases: ["sample"] },
        { slug: "../x", aliases: ["gone"] },
        { slug: "sample", aliases: [] },
      ],
    } as unknown as Library;
    expect(findNovel(library, "sample")).toMatchObject({ canonical: true, entry: { slug: "sample" } });
    expect(findNovel(library, "gone")).toBeNull();
  });

  it("drops chapters whose English title isn't a string, and parts that aren't a list", () => {
    const novel = {
      ...manifest,
      chapters: [{ ...chapterEntry, title: { ja: "一", en: {} } }],
      parts: "x",
    } as unknown as NovelManifest;
    const usable = usableManifest(novel);
    expect(usable.chapters).toEqual([]);
    expect(usable.parts).toBeUndefined();
    expect(() => chapterGroups(usable)).not.toThrow();
  });

  it("keeps only string version tags and two-string taglines", () => {
    const novel = {
      ...manifest,
      chapters: [{ ...chapterEntry, rev: { en: { toString: null }, ja: "abc", fr: "x" } }],
    } as unknown as NovelManifest;
    expect(usableManifest(novel).chapters[0]?.rev).toEqual({ ja: "abc" });
    const odd = {
      ...manifest,
      chapters: [
        { ...chapterEntry, no: { toString: null } },
        { ...chapterEntry, id: "002", rev: { en: "" } },
      ],
    } as unknown as NovelManifest;
    expect(usableManifest(odd).chapters).toEqual([{ ...chapterEntry, id: "002", rev: {} }]);
    const library = {
      schemaVersion: SCHEMA_VERSION,
      novels: [{ slug: "ok", title: { ja: "x" }, tagline: { en: {}, ja: "y" } }],
    } as unknown as Library;
    expect(usableLibrary(library).novels[0]?.tagline).toBeUndefined();
  });

  it("refuses a key segment that isn't a string", () => {
    expect(() => chapterKey("novel", 2 as unknown as string, "en")).toThrow();
  });
});
