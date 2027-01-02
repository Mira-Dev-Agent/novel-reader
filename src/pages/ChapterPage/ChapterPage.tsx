/**
 * A chapter: the chapter list in the site menu, previous/next links above and below the text, the chapter
 * heading, the author's foreword and afterword, the text and the translator's notes.
 *
 * Reading state:
 * - the chapter becomes the novel's current chapter once its text has loaded;
 * - it is marked read when the end of the text is on screen while the page is visible, unless it was
 *   marked unread by hand during this session. Placeholder pages (no text in this language) never mark;
 * - the reading position (useReadingPosition.ts): a language switch keeps the unit at the top of the view, and
 *   the bottom Next link records the chapter as finished.
 *
 * The text and the chapter list in the menu each render in an error boundary, so a chapter file or manifest entry
 * that breaks the format leaves the top bar and the previous/next links working.
 */
import { useEffect, useRef } from "react";
import { chapterKey, chapterNav } from "@/shared/content.ts";
import type { Lang, NovelManifest } from "@/shared/schema.ts";
import { CantShow, Contain } from "@/src/components/Contain/Contain.tsx";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { forgetContent } from "@/src/lib/content.ts";
import { chapterLabel, strings } from "@/src/lib/i18n.ts";
import { ChapterLabel } from "@/src/components/ChapterLabel/ChapterLabel.tsx";
import { Link } from "@/src/lib/router.tsx";
import { useInterfaceLang, useOriginal } from "@/src/state/original.ts";
import { store, useView } from "@/src/state/store.ts";
import { ChapterNav } from "@/src/pages/ChapterPage/ChapterNav.tsx";
import { ChapterText } from "@/src/pages/ChapterPage/ChapterText.tsx";
import { Missing } from "@/src/pages/ChapterPage/Missing.tsx";
import styles from "@/src/pages/ChapterPage/ChapterPage.module.css";
import { Progress } from "@/src/pages/ChapterPage/Progress.tsx";
import { Toc } from "@/src/pages/ChapterPage/Toc.tsx";
import type { SwitchAnchor, VisitControls } from "@/src/pages/ChapterPage/useReadingPosition.ts";

export function ChapterPage({ novel, id }: { novel: NovelManifest; id: string }) {
  const view = useView();
  const lang = view.settings.lang;
  const ui = useInterfaceLang();
  const t = strings(ui);
  const original = useOriginal();
  const nav = chapterNav(novel, id);
  // The unit a language switch keeps in view, carried across the text's remount in the other language and
  // reused by further switches until the reader moves (useReadingPosition.ts).
  const anchorRef = useRef<SwitchAnchor | null>(null);
  const controlsRef = useRef<VisitControls | null>(null);

  // An anchor belongs to one chapter: another chapter drops it, so a later visit doesn't jump to it.
  useEffect(() => {
    if (anchorRef.current && anchorRef.current.chapter !== `${novel.slug}/${id}`) anchorRef.current = null;
  }, [novel.slug, id]);

  const switchLang = (next: Lang) => {
    const visit = controlsRef.current;
    visit?.capture();
    anchorRef.current = visit?.anchor() ?? null;
    store.setSettings({ lang: next });
  };

  // The bottom Next link finishes the chapter before it navigates.
  const finish = () => controlsRef.current?.finish() ?? true;

  useEffect(() => {
    const label = nav ? chapterLabel(nav.chapter, lang, original) : t.notFound;
    document.title = `${label} · ${lang === "ja" ? novel.title.ja : novel.title.en}`;
  }, [nav, lang, original, novel.title, t.notFound]);

  return (
    <PageShell
      ownsScroll
      scrollKey={`${id}/${lang}`}
      bar={
        <TopBar
          title={nav ? <ChapterLabel entry={nav.chapter} lang={lang} /> : t.contents}
          novel={novel.title}
          onLang={switchLang}
          menu={
            <Contain area="chapter-toc" resetKey={id} fallback={null}>
              <Toc novel={novel} id={id} lang={lang} />
            </Contain>
          }
        />
      }
    >
      <Progress />
      <main className={styles.main}>
        {nav ? (
          <>
            <ChapterNav slug={novel.slug} prev={nav.prev} next={nav.next} lang={lang} top />
            <Contain
              key={`${id}/${lang}`}
              area="chapter-text"
              onRetry={() => {
                forgetContent(chapterKey(novel.slug, nav.chapter.id, lang));
              }}
              fallback={(retry) => <CantShow lang={ui} retry={retry} />}
            >
              <ChapterText
                novel={novel}
                chapter={nav.chapter}
                next={nav.next}
                index={nav.index}
                total={nav.total}
                lang={lang}
                anchorRef={anchorRef}
                controlsRef={controlsRef}
                onSwitch={switchLang}
              />
            </Contain>
            <ChapterNav slug={novel.slug} prev={nav.prev} next={nav.next} lang={lang} onNext={finish} />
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
