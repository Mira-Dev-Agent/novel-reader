/**
 * A chapter: the contents sidebar (a drawer on narrow screens), previous/next links above and below the
 * text, the chapter heading, the author's foreword and afterword, the text and the translator's notes.
 *
 * Reading state:
 * - the chapter becomes the novel's current chapter once its text has loaded;
 * - it is marked read when the end of the text is on screen while the page is visible, unless it was
 *   marked unread by hand during this session. Placeholder pages (no text in this language) never mark.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { chapterNav, richOf } from "../../shared/content.ts";
import type { ChapterEntry, ChapterFile, Lang, NovelManifest } from "../../shared/schema.ts";
import { AnchorScope, Blocks, TlNotes, firstAnchors } from "../blocks.tsx";
import { loadChapter } from "../content.ts";
import { chapterLabel, chapterNumber, chapterTitle, strings } from "../i18n.ts";
import { Link } from "../router.tsx";
import { store, useView } from "../store.ts";
import { TlTip } from "../TlTip.tsx";
import { ICONS, IconButton, Status, TopBar } from "../ui.tsx";
import { useResource } from "../useResource.ts";

interface KeptScroll {
  key: string;
  fraction: number;
}

/** True while the contents list is a drawer (narrow screens) rather than a fixed sidebar. */
function useDrawerLayout(): boolean {
  const query = "(max-width: 1099.98px)";
  const [drawer, setDrawer] = useState(() => typeof matchMedia === "undefined" || matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia === "undefined") return;
    const list = matchMedia(query);
    const update = () => {
      setDrawer(list.matches);
    };
    list.addEventListener("change", update);
    return () => {
      list.removeEventListener("change", update);
    };
  }, []);
  return drawer;
}

export function ChapterPage({ novel, id }: { novel: NovelManifest; id: string }) {
  const view = useView();
  const lang = view.settings.lang;
  const t = strings(lang);
  const nav = chapterNav(novel, id);
  const [tocOpen, setTocOpen] = useState(false);
  // Scroll position as a fraction of the page, kept across a language switch. It is tagged with the
  // chapter and target language so only that chapter's text in that language restores it.
  const keepFractionRef = useRef<KeptScroll | null>(null);
  const tocButtonRef = useRef<HTMLButtonElement>(null);

  // A kept position belongs to one chapter in one language: once the page shows anything else (another
  // chapter, or the language switched back), it is dropped so a later visit doesn't jump to it. Re-running
  // this for the same view (as Strict Mode does) keeps it.
  useEffect(() => {
    if (keepFractionRef.current && keepFractionRef.current.key !== `${novel.slug}/${id}/${lang}`)
      keepFractionRef.current = null;
  }, [novel.slug, id, lang]);

  const switchLang = (next: Lang) => {
    const max = document.documentElement.scrollHeight - innerHeight;
    keepFractionRef.current = { key: `${novel.slug}/${id}/${next}`, fraction: max > 0 ? scrollY / max : 0 };
    store.setSettings({ lang: next });
  };

  useEffect(() => {
    const label = nav ? chapterLabel(nav.chapter, lang) : t.notFound;
    document.title = `${label} · ${lang === "ja" ? novel.title.ja : novel.title.en}`;
  }, [nav, lang, novel.title, t.notFound]);

  // Returns focus to the contents button when the drawer closes, so keyboard users stay in place.
  const closeToc = useCallback(() => {
    if (tocOpen) tocButtonRef.current?.focus();
    setTocOpen(false);
  }, [tocOpen]);

  useEffect(() => {
    if (!tocOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeToc();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [tocOpen, closeToc]);

  return (
    <div className="layout">
      <Toc novel={novel} id={id} lang={lang} open={tocOpen} onClose={closeToc} />
      <div className={tocOpen ? "scrim show" : "scrim"} onClick={closeToc} aria-hidden="true" />
      <main>
        <Progress />
        <TopBar
          title={nav ? chapterLabel(nav.chapter, lang) : t.contents}
          novel={novel.title}
          onLang={switchLang}
          tocButtonRef={tocButtonRef}
          onToc={() => {
            setTocOpen(true);
          }}
        />
        {nav ? (
          <>
            <ChapterNav slug={novel.slug} prev={nav.prev} next={nav.next} lang={lang} top />
            <ChapterText
              key={`${id}/${lang}`}
              novel={novel}
              chapter={nav.chapter}
              index={nav.index}
              total={nav.total}
              lang={lang}
              keepFractionRef={keepFractionRef}
              onSwitch={switchLang}
            />
            <ChapterNav slug={novel.slug} prev={nav.prev} next={nav.next} lang={lang} />
          </>
        ) : (
          <div className="missing">
            <p>{t.notFound}</p>
            <Link href={`/${novel.slug}`}>{t.contentsPage} →</Link>
          </div>
        )}
      </main>
    </div>
  );
}

function ChapterText({
  novel,
  chapter,
  index,
  total,
  lang,
  keepFractionRef,
  onSwitch,
}: {
  novel: NovelManifest;
  chapter: ChapterEntry;
  index: number;
  total: number;
  lang: Lang;
  keepFractionRef: { current: KeptScroll | null };
  onSwitch: (lang: Lang) => void;
}) {
  const t = strings(lang);
  const has = chapter.langs.includes(lang);
  const file = useResource(has ? `${novel.slug}/${chapter.id}/${lang}` : null, () =>
    loadChapter(novel.slug, chapter.id, lang),
  );
  const ready = file.status === "ok";
  const missing = !has || (file.status === "error" && file.error.kind === "missing");

  useEffect(() => {
    if (ready) store.setCurrent(novel.slug, chapter.id);
  }, [ready, novel.slug, chapter.id]);

  // Restores the scroll fraction kept by a language switch once the new text (or placeholder) is laid out.
  useLayoutEffect(() => {
    const kept = keepFractionRef.current;
    if (kept?.key !== `${novel.slug}/${chapter.id}/${lang}` || (!ready && !missing)) return;
    const fraction = kept.fraction;
    keepFractionRef.current = null;
    scrollTo(0, fraction * Math.max(0, document.documentElement.scrollHeight - innerHeight));
  }, [ready, missing, keepFractionRef, novel.slug, chapter.id, lang]);

  const kicker = `${chapter.no ? (lang === "ja" ? `${chapter.no}話 · ` : `Chapter ${chapter.no} · `) : ""}${String(index + 1)} / ${String(total)}`;
  const other: Lang = lang === "en" ? "ja" : "en";

  let body;
  if (missing)
    body = (
      <div className="missing">
        <p>{t.notTranslated}</p>
        {chapter.langs.includes(other) && (
          <button
            type="button"
            onClick={() => {
              onSwitch(other);
            }}
          >
            {t.readInOther}
          </button>
        )}
      </div>
    );
  else if (file.status === "ok")
    body = <Text slug={novel.slug} id={chapter.id} file={file.value} lang={lang} />;
  else if (file.status === "error") body = <Status error={file.error} retry={file.retry} lang={lang} />;
  else body = <Status lang={lang} />;

  return (
    <article className={lang} lang={lang}>
      <div className="ch-head">
        <div className="num">{kicker}</div>
        <h1>{chapterTitle(chapter, lang)}</h1>
        {lang === "en" && (
          <div className="orig" lang="ja">
            {chapter.title.ja}
          </div>
        )}
      </div>
      {body}
    </article>
  );
}

function Text({ slug, id, file, lang }: { slug: string; id: string; file: ChapterFile; lang: Lang }) {
  const t = strings(lang);
  const root = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const anchors = useMemo(() => {
    const { text, footnotes } = richOf([...(file.foreword ?? []), ...file.body, ...(file.afterword ?? [])]);
    return firstAnchors([...text, ...footnotes.map((f) => f.c)]);
  }, [file]);

  // Marks the chapter read once the end of the text is on screen while the page is visible.
  useEffect(() => {
    const target = end.current;
    if (!target || typeof IntersectionObserver === "undefined") return;
    let onScreen = false;
    const check = () => {
      if (onScreen && document.visibilityState === "visible") store.autoMarkRead(slug, id);
    };
    const observer = new IntersectionObserver((entries) => {
      onScreen = entries.some((entry) => entry.isIntersecting);
      check();
    });
    observer.observe(target);
    document.addEventListener("visibilitychange", check);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", check);
    };
  }, [slug, id]);

  return (
    <AnchorScope anchors={anchors}>
      <div ref={root}>
        {file.foreword && (
          <details className="afterword foreword">
            <summary>{t.foreword}</summary>
            <Blocks blocks={file.foreword} lang={lang} />
          </details>
        )}
        <Blocks blocks={file.body} lang={lang} />
        <div ref={end} className="text-end" aria-hidden="true" />
        {file.afterword && (
          <details className="afterword">
            <summary>{t.afterword}</summary>
            <Blocks blocks={file.afterword} lang={lang} />
          </details>
        )}
        <TlNotes notes={file.tlNotes} lang={lang} />
      </div>
      <TlTip root={root} notes={file.tlNotes} />
    </AnchorScope>
  );
}

function ChapterNav({
  slug,
  prev,
  next,
  lang,
  top,
}: {
  slug: string;
  prev: ChapterEntry | null;
  next: ChapterEntry | null;
  lang: Lang;
  top?: boolean;
}) {
  const t = strings(lang);
  const link = (chapter: ChapterEntry | null, cls: string, word: string) =>
    chapter ? (
      <Link className={cls} href={`/${slug}/chapters/${chapter.id}`}>
        <small>{word}</small>
        {chapterLabel(chapter, lang)}
      </Link>
    ) : (
      <span className={`${cls} disabled`} aria-hidden="true">
        <small>{word}</small>—
      </span>
    );
  return (
    <nav className={top ? "chapter-nav top" : "chapter-nav"} aria-label={`${t.previous} / ${t.next}`}>
      {link(prev, "prev", t.previous)}
      {link(next, "next", t.next)}
    </nav>
  );
}

/** The contents sidebar: library and contents-page links, the novel's titles and the chapter list. */
function Toc({
  novel,
  id,
  lang,
  open,
  onClose,
}: {
  novel: NovelManifest;
  id: string;
  lang: Lang;
  open: boolean;
  onClose: () => void;
}) {
  const t = strings(lang);
  const marks = useView().read[novel.slug] ?? {};
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;
  const currentRef = useRef<HTMLAnchorElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawer = useDrawerLayout();

  // Moves focus into the drawer when it opens.
  useEffect(() => {
    if (open && drawer) closeRef.current?.focus();
  }, [open, drawer]);

  // Keeps the open chapter in view in the list.
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest" });
  }, [id, open]);

  return (
    // A closed drawer is off screen; `inert` keeps its links out of the tab order and away from screen readers.
    <nav className={open ? "toc open" : "toc"} aria-label={t.contents} inert={drawer && !open}>
      <IconButton
        ref={closeRef}
        className="toc-close"
        icon={ICONS.close}
        label={t.closeContents}
        onClick={onClose}
      />
      <div className="toc-head">
        <div className="toc-links">
          <Link href="/" onClick={onClose}>
            ← {t.library}
          </Link>
        </div>
        {lang === "ja" ? (
          <>
            <div className="novel-main ja" lang="ja">
              {novel.title.ja}
            </div>
            <div className="alt">
              <span className="tag">EN</span>
              <span>{novel.title.en}</span>
            </div>
          </>
        ) : (
          <>
            <div className="novel-main">{novel.title.en}</div>
            {novel.title.romaji && (
              <div className="alt">
                <span className="tag">Rōmaji</span>
                <span className="romaji">{novel.title.romaji}</span>
              </div>
            )}
            <div className="alt">
              <span className="tag">日本語</span>
              <span className="ja" lang="ja">
                {novel.title.ja}
              </span>
            </div>
          </>
        )}
        <div className="meta">{t.translated(done, novel.chapters.length)}</div>
        <Link className="toc-contents" href={`/${novel.slug}`} onClick={onClose}>
          {t.contentsPage} →
        </Link>
      </div>
      <ol>
        {novel.chapters.map((chapter) => {
          const current = chapter.id === id;
          const className = current ? "current" : chapter.langs.includes(lang) ? undefined : "pending";
          return (
            <li key={chapter.id}>
              <Link
                href={`/${novel.slug}/chapters/${chapter.id}`}
                className={className}
                aria-current={current ? "page" : undefined}
                ref={current ? currentRef : undefined}
                onClick={onClose}
              >
                <span className="n">{chapterNumber(chapter, lang)}</span>
                <span>{chapterTitle(chapter, lang)}</span>
                {marks[chapter.id] === "read" && (
                  <span className="read" aria-label={t.readTick} role="img">
                    ✓
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** Reading progress along the top edge of the window. */
function Progress() {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const update = () => {
      const max = document.documentElement.scrollHeight - innerHeight;
      if (bar.current) bar.current.style.width = `${String(max > 0 ? (100 * scrollY) / max : 0)}%`;
    };
    update();
    addEventListener("scroll", update, { passive: true });
    addEventListener("resize", update);
    return () => {
      removeEventListener("scroll", update);
      removeEventListener("resize", update);
    };
  }, []);
  return (
    <div className="progress" aria-hidden="true">
      <span ref={bar} />
    </div>
  );
}
