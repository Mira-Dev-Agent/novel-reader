/**
 * A chapter: the chapter list in the site menu, previous/next links above and below the text, the chapter
 * heading, the author's foreword and afterword, the text and the translator's notes.
 *
 * Reading state:
 * - the chapter becomes the novel's current chapter once its text has loaded;
 * - it is marked read when the end of the text is on screen while the page is visible, unless it was
 *   marked unread by hand during this session. Placeholder pages (no text in this language) never mark.
 */
import { useEffect, useRef } from "react";
import { chapterNav } from "@/shared/content.ts";
import type { Lang, NovelManifest } from "@/shared/schema.ts";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { chapterLabel, strings } from "@/src/lib/i18n.ts";
import { Link } from "@/src/lib/router.tsx";
import { scrollFraction } from "@/src/lib/scroll.ts";
import { store, useView } from "@/src/state/store.ts";
import { ChapterNav } from "@/src/pages/ChapterPage/ChapterNav.tsx";
import { ChapterText, type KeptScroll } from "@/src/pages/ChapterPage/ChapterText.tsx";
import { Missing } from "@/src/pages/ChapterPage/Missing.tsx";
import styles from "@/src/pages/ChapterPage/ChapterPage.module.css";
import { Progress } from "@/src/pages/ChapterPage/Progress.tsx";
import { Toc } from "@/src/pages/ChapterPage/Toc.tsx";

export function ChapterPage({ novel, id }: { novel: NovelManifest; id: string }) {
  const view = useView();
  const lang = view.settings.lang;
  const t = strings(lang);
  const nav = chapterNav(novel, id);
  // Scroll position as a fraction of the page, kept across a language switch. It is tagged with the
  // chapter and target language so only that chapter's text in that language restores it.
  const keepFractionRef = useRef<KeptScroll | null>(null);

  // A kept position belongs to one chapter in one language: once the page shows anything else (another
  // chapter, or the language switched back), it is dropped so a later visit doesn't jump to it. Re-running
  // this for the same view (as Strict Mode does) keeps it.
  useEffect(() => {
    if (keepFractionRef.current && keepFractionRef.current.key !== `${novel.slug}/${id}/${lang}`)
      keepFractionRef.current = null;
  }, [novel.slug, id, lang]);

  const switchLang = (next: Lang) => {
    keepFractionRef.current = { key: `${novel.slug}/${id}/${next}`, fraction: scrollFraction() };
    store.setSettings({ lang: next });
  };

  useEffect(() => {
    const label = nav ? chapterLabel(nav.chapter, lang) : t.notFound;
    document.title = `${label} · ${lang === "ja" ? novel.title.ja : novel.title.en}`;
  }, [nav, lang, novel.title, t.notFound]);

  return (
    <PageShell
      bar={
        <TopBar
          title={nav ? chapterLabel(nav.chapter, lang) : t.contents}
          novel={novel.title}
          onLang={switchLang}
          menu={<Toc novel={novel} id={id} lang={lang} />}
        />
      }
    >
      <Progress />
      <main className={styles.main}>
        {nav ? (
          <>
            <ChapterNav slug={novel.slug} prev={nav.prev} next={nav.next} lang={lang} top />
            <ChapterText
              key={`${id}/${lang}`}
              novel={novel}
              chapter={nav.chapter}
              next={nav.next}
              index={nav.index}
              total={nav.total}
              lang={lang}
              keepFractionRef={keepFractionRef}
              onSwitch={switchLang}
            />
            <ChapterNav slug={novel.slug} prev={nav.prev} next={nav.next} lang={lang} />
          </>
        ) : (
          <Missing>
            <p>{t.notFound}</p>
            <Link href={`/${novel.slug}`}>{t.contentsPage} →</Link>
          </Missing>
        )}
      </main>
    </PageShell>
  );
}
