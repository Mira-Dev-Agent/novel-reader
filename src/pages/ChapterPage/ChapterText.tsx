import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { richOf } from "@/shared/content.ts";
import type { ChapterEntry, ChapterFile, Lang, NovelManifest } from "@/shared/schema.ts";
import { AnchorScope, firstAnchors, footnoteIndex } from "@/src/components/blocks/anchors.tsx";
import { Blocks } from "@/src/components/blocks/Blocks.tsx";
import { TlNotes } from "@/src/components/blocks/TlNotes.tsx";
import { Status } from "@/src/components/Status/Status.tsx";
import { TlTip } from "@/src/components/TlTip/TlTip.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadChapter } from "@/src/lib/content.ts";
import { cx } from "@/src/lib/cx.ts";
import { prefetchChapters } from "@/src/lib/prefetch.ts";
import { chapterTitle, strings, titleIsOriginal } from "@/src/lib/i18n.ts";
import { originalOf, slotTag } from "@/src/lib/original.ts";
import { fileUnits } from "@/src/lib/readingUnits.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import { store } from "@/src/state/store.ts";
import { Missing } from "@/src/pages/ChapterPage/Missing.tsx";
import styles from "@/src/pages/ChapterPage/ChapterText.module.css";
import {
  useReadingPosition,
  type SwitchAnchor,
  type VisitControls,
} from "@/src/pages/ChapterPage/useReadingPosition.ts";

/** The article's per-language typography classes. */
const LANG_CLASS: Readonly<Record<Lang, string>> = { en: styles.en, ja: styles.ja };

/** How long a chapter's load may take before its loading spinner shows. */
export const SPINNER_DELAY_MS = 150;

/**
 * One chapter's heading and text in the reading language (tagged with the novel's original language when the
 * original is read; the interface strings follow `useInterfaceLang`), or a placeholder when it has no text. Once either is
 * on screen, the chapter's other language and the next chapter are loaded in the background (prefetch.ts). Where
 * the text opens and the saving of the reader's place are the visit's reading position (useReadingPosition.ts).
 */
export function ChapterText({
  novel,
  chapter,
  next,
  index,
  total,
  lang,
  anchorRef,
  controlsRef,
  onSwitch,
}: {
  novel: NovelManifest;
  chapter: ChapterEntry;
  /** The chapter after this one, loaded in the background; null for the last chapter. */
  next: ChapterEntry | null;
  index: number;
  total: number;
  lang: Lang;
  /** The language switch's anchor, kept by the chapter page across the remount a switch causes. */
  anchorRef: { current: SwitchAnchor | null };
  /** Filled with this visit's controls while it is mounted. */
  controlsRef: { current: VisitControls | null };
  onSwitch: (lang: Lang) => void;
}) {
  const ui = useInterfaceLang();
  const t = strings(ui);
  const original = originalOf(novel);
  const has = chapter.langs.includes(lang);
  // The manifest's current version tag for this file. It is part of the resource key, so a newer manifest
  // reloads a chapter already on screen instead of keeping the text loaded for the older tag.
  const rev = chapter.rev?.[lang];
  const file = useResource(has ? `${novel.slug}/${chapter.id}/${lang}/${rev ?? ""}` : null, () =>
    loadChapter(novel.slug, chapter.id, lang, rev),
  );
  const ready = file.status === "ok";
  const missing = !has || (file.status === "error" && file.error.kind === "missing");

  useEffect(() => {
    if (ready) store.setCurrent(novel.slug, chapter.id);
  }, [ready, novel.slug, chapter.id]);

  // Background loading starts once the page has settled on its text or the "not in this language"
  // placeholder, never while the visible load is pending or has failed. The effect is keyed on the two
  // chapters' version tags rather than on the manifest objects, so it runs once per chapter visit and language
  // (the component is remounted for each), again only when a newer manifest changes a tag, and not on other
  // re-renders. A failed background file is therefore retried only by a new visit or a language switch.
  const startPrefetch = useEffectEvent(() => {
    prefetchChapters(novel, chapter, next, lang);
  });
  const settled = ready || missing;
  const versions = JSON.stringify([
    chapter.rev ?? null,
    chapter.langs,
    next?.id ?? null,
    next?.rev ?? null,
    next?.langs ?? null,
  ]);
  useEffect(() => {
    if (!settled) return;
    startPrefetch();
  }, [settled, versions, lang]);

  const articleRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLDivElement>(null);
  const text = ready ? file.value : null;
  const units = useMemo(() => (text ? fileUnits(text) : null), [text]);
  useReadingPosition({
    slug: novel.slug,
    chapter: chapter.id,
    lang,
    units,
    settled,
    article: articleRef,
    heading: headingRef,
    anchorRef,
    controlsRef,
  });

  const kicker = `${chapter.no ? (lang === "ja" ? `${original.number(chapter.no)} · ` : `Chapter ${chapter.no} · `) : ""}${String(index + 1)} / ${String(total)}`;
  const other: Lang = lang === "en" ? "ja" : "en";
  // The switch is labelled in the language it switches to.
  const readInOther = other === "ja" ? original.readIn : "Read in English";

  let body;
  if (missing)
    body = (
      // Interface text inside the article, which carries the text's language.
      <Missing lang={ui}>
        <p>{lang === "en" ? t.notTranslated : t.originalMissing}</p>
        {chapter.langs.includes(other) && (
          <button
            type="button"
            className="pill-button"
            lang={slotTag(other, original.tag)}
            onClick={() => {
              onSwitch(other);
            }}
          >
            {readInOther}
          </button>
        )}
      </Missing>
    );
  else if (file.status === "ok")
    body = (
      <Text
        slug={novel.slug}
        id={chapter.id}
        file={file.value}
        lang={ui}
        textLang={slotTag(lang, original.tag)}
      />
    );
  else if (file.status === "error")
    body = (
      <div lang={ui}>
        <Status error={file.error} retry={file.retry} lang={ui} />
      </div>
    );
  else
    body = (
      <div lang={ui}>
        <Loading lang={ui} />
      </div>
    );

  return (
    <article ref={articleRef} className={LANG_CLASS[lang]} lang={slotTag(lang, original.tag)}>
      <div ref={headingRef} className={styles.chHead}>
        <div className={styles.num}>{kicker}</div>
        <h1 lang={lang === "en" && titleIsOriginal(chapter, lang) ? original.tag : undefined}>
          {chapterTitle(chapter, lang)}
        </h1>
        {lang === "en" && (
          <div className={styles.orig} lang={original.tag}>
            {chapter.title.ja}
          </div>
        )}
      </div>
      {body}
    </article>
  );
}

/**
 * The chapter's loading spinner, shown only after `SPINNER_DELAY_MS`: a chapter answered from memory or from
 * its download settles within that time, so it appears without a spinner flashing first.
 */
function Loading({ lang }: { lang: Lang }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setShown(true);
    }, SPINNER_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return shown ? <Status lang={lang} /> : null;
}

/** The chapter's text; `lang` is the interface language, used for its headings and labels. */
/** The chapter's blocks and notes; `lang` is the interface language and `textLang` the text's language tag. */
function Text({
  slug,
  id,
  file,
  lang,
  textLang,
}: {
  slug: string;
  id: string;
  file: ChapterFile;
  lang: Lang;
  textLang: string;
}) {
  const t = strings(lang);
  const root = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const { anchors, footnotes } = useMemo(() => {
    const { text, footnotes } = richOf([...(file.foreword ?? []), ...file.body, ...(file.afterword ?? [])]);
    return {
      anchors: firstAnchors([...text, ...footnotes.map((f) => f.c)]),
      footnotes: footnoteIndex(lang, text, footnotes),
    };
  }, [file, lang]);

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
    <AnchorScope anchors={anchors} footnotes={footnotes}>
      <div ref={root}>
        {file.foreword && (
          <details className={cx(styles.afterword, styles.foreword)}>
            <summary lang={lang}>{t.foreword}</summary>
            <Blocks blocks={file.foreword} lang={lang} section="foreword" />
          </details>
        )}
        <Blocks blocks={file.body} lang={lang} section="body" />
        <div ref={end} className={styles.textEnd} aria-hidden="true" />
        {file.afterword && (
          <details className={styles.afterword}>
            <summary lang={lang}>{t.afterword}</summary>
            <Blocks blocks={file.afterword} lang={lang} section="afterword" />
          </details>
        )}
        <TlNotes notes={file.tlNotes} lang={lang} textLang={textLang} />
      </div>
      <TlTip root={root} notes={file.tlNotes} footnotes={footnotes.text} lang={lang} textLang={textLang} />
    </AnchorScope>
  );
}
