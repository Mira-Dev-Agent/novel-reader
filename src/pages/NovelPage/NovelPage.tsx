/**
 * A novel's contents page: cover and titles, a start/continue button, synopsis, volume covers (each can be
 * chosen as the novel's cover), the original sources, and the chapter list.
 *
 * The chapter list shows a tick beside read chapters. In Edit mode each row gets a checkbox instead of a
 * link; shift-click selects a range, and a bar pinned to the bottom of the screen offers quick selections and
 * marks the selected chapters read or unread.
 */
import { useEffect } from "react";
import type { LibraryEntry, NovelManifest } from "../../../shared/schema.ts";
import { Cover } from "../../components/Cover/Cover.tsx";
import { Titles } from "../../components/Titles/Titles.tsx";
import { TopBar } from "../../components/TopBar/TopBar.tsx";
import { chapterLabel, strings } from "../../lib/i18n.ts";
import { Link } from "../../lib/router.tsx";
import { store, useView } from "../../state/store.ts";
import { ChapterList } from "./ChapterList.tsx";
import { Sources } from "./Sources.tsx";

export function NovelPage({ entry, novel }: { entry: LibraryEntry; novel: NovelManifest }) {
  const view = useView();
  const lang = view.settings.lang;
  const ja = lang === "ja";
  const t = strings(lang);
  const slug = novel.slug;
  const marks = view.read[slug] ?? {};
  const currentId = view.current[slug];
  const current = novel.chapters.find((c) => c.id === currentId);
  const start = current ?? novel.chapters[0];
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;
  const coverVolumes = novel.volumes.filter((v) => v.cover);
  const chosen = coverVolumes.find((v) => v.key === view.covers[slug])?.key ?? novel.cover;
  const chosenVolume = novel.volumes.find((v) => v.key === chosen);

  useEffect(() => {
    document.title = ja ? novel.title.ja : novel.title.en;
  }, [ja, novel.title]);

  return (
    <>
      <TopBar title={t.contents} home />
      <section className="page narrow">
        <Link className="back" href="/">
          ← {t.library}
        </Link>
        <div className="novel-hero">
          <Cover slug={slug} cover={chosen} colors={novel.colors} titleJa={novel.title.ja} />
          <div>
            <Titles title={novel.title} lang={lang} />
            <div className="meta">{t.translated(done, novel.chapters.length)}</div>
            {chosenVolume && novel.illustrator && novel.publisher && (
              <div className="credit">
                {t.coverCredit(chosenVolume.title[lang], novel.illustrator, novel.publisher)}
              </div>
            )}
            {start && (
              <Link className="cta" href={`/${slug}/chapters/${start.id}`}>
                {current ? t.continueAt(chapterLabel(current, lang)) : t.startReading} →
              </Link>
            )}
          </div>
        </div>

        {novel.synopsis && (
          <section className={ja ? "synopsis ja" : "synopsis"} lang={lang}>
            <h2 className="chapters-h">{t.synopsis}</h2>
            {(novel.tagline ?? entry.tagline) && (
              <p className="lead">{(novel.tagline ?? entry.tagline)?.[lang]}</p>
            )}
            {novel.synopsis[lang].map((paragraph, index) => (
              <p key={index}>{paragraph}</p>
            ))}
            {novel.synopsis.source && <div className="from">{novel.synopsis.source[lang]}</div>}
          </section>
        )}

        {coverVolumes.length > 0 && (
          <section className="volumes">
            <h2>{t.volumes}</h2>
            <div className="vol-strip">
              {coverVolumes.map((volume) => (
                <div className={volume.key === chosen ? "vol chosen" : "vol"} key={volume.key}>
                  <Cover
                    slug={slug}
                    cover={volume.key}
                    colors={novel.colors}
                    titleJa={novel.title.ja}
                    alt={volume.title[lang]}
                    lazy
                  />
                  <div className={ja ? "vl ja" : "vl"}>{volume.title[lang]}</div>
                  {volume.key === chosen ? (
                    <button type="button" disabled>
                      {t.currentCover}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        store.setCover(slug, volume.key);
                      }}
                    >
                      {t.useAsCover}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {novel.sources && <Sources novel={novel} lang={lang} />}

        <ChapterList novel={novel} lang={lang} marks={marks} currentId={currentId} />
      </section>
    </>
  );
}
