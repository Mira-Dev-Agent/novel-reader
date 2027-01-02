/**
 * A novel's contents page: cover and titles, a start/continue button, synopsis, volume covers (each can be
 * chosen as the novel's cover), the original sources, and the chapter list.
 *
 * Inside the Android app, chapters can be downloaded for offline reading: one at a time or a part at a time
 * from the chapter list, or all at once from the top bar's download menu. Notices above the list report a
 * running download and offer updated or newly added chapters. Elsewhere none of this is shown
 * (offline/enabled.ts).
 *
 * The chapter list shows a tick beside read chapters. In Edit mode each row gets a checkbox instead of a
 * link; shift-click selects a range, and a bar pinned to the bottom of the screen offers quick selections and
 * marks the selected chapters read or unread.
 */
import { useEffect } from "react";
import type { LibraryEntry, NovelManifest } from "@/shared/schema.ts";
import { Cover } from "@/src/components/Cover/Cover.tsx";
import { Titles } from "@/src/components/Titles/Titles.tsx";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { cx } from "@/src/lib/cx.ts";
import { APP_NAME, chapterLabel, strings } from "@/src/lib/i18n.ts";
import { interfaceLang, originalTag, slotTag } from "@/src/lib/original.ts";
import { Link } from "@/src/lib/router.tsx";
import { useNovelDownloads } from "@/src/offline/downloads.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { store, useView } from "@/src/state/store.ts";
import { useSavedChapter } from "@/src/state/useSavedChapter.ts";
import { ChapterList } from "@/src/pages/NovelPage/ChapterList.tsx";
import { DownloadNotices, NovelDownloadMenu } from "@/src/pages/NovelPage/NovelDownloads.tsx";
import { SectionHeading } from "@/src/pages/NovelPage/SectionHeading.tsx";
import { Sources } from "@/src/pages/NovelPage/Sources.tsx";
import styles from "@/src/pages/NovelPage/NovelPage.module.css";

export function NovelPage({ entry, novel }: { entry: LibraryEntry | undefined; novel: NovelManifest }) {
  const view = useView();
  const lang = view.settings.lang;
  const ja = lang === "ja";
  const original = originalTag(novel);
  // Interface text (labels, tagline, volume titles) follows the interface language; the synopsis and titles follow
  // the reading slot, tagged with the original language when the original is read.
  const ui = interfaceLang(lang, original);
  const t = strings(ui);
  const slug = novel.slug;
  const downloads = useNovelDownloads(slug);
  const canDownload = downloadsEnabled();
  const marks = view.read[slug] ?? {};
  // Continue opens the chapter of the novel's saved place while it holds one, else the synced current chapter.
  const saved = useSavedChapter(slug);
  const current =
    novel.chapters.find((c) => c.id === saved) ?? novel.chapters.find((c) => c.id === view.current[slug]);
  const start = current ?? novel.chapters[0];
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;
  const coverVolumes = novel.volumes.filter((v) => v.cover);
  const chosen = coverVolumes.find((v) => v.key === view.covers[slug])?.key ?? novel.cover;
  const chosenVolume = novel.volumes.find((v) => v.key === chosen);
  // Names the hero cover in the image viewer: its volume, or the novel when the cover isn't a volume's.
  const heroName = chosenVolume?.title[ui] ?? (ja ? novel.title.ja : novel.title.en);

  useEffect(() => {
    document.title = `${ja ? novel.title.ja : novel.title.en} · ${APP_NAME}`;
  }, [ja, novel.title]);

  return (
    <PageShell
      bar={
        <TopBar
          title={t.contents}
          actions={canDownload ? <NovelDownloadMenu novel={novel} state={downloads} /> : undefined}
        />
      }
    >
      <section className="page narrow">
        <Link className={styles.back} href="/">
          ← {t.library}
        </Link>
        <div className={styles.novelHero}>
          <Cover
            slug={slug}
            cover={chosen}
            colors={novel.colors}
            titleJa={novel.title.ja}
            original={original}
            alt={heroName}
            viewLabel={t.viewCover(heroName)}
            className={styles.heroCover}
          />
          <div>
            <Titles title={novel.title} lang={lang} variant="hero" novel={novel} />
            <div className={styles.meta}>{t.translated(done, novel.chapters.length)}</div>
            {chosenVolume && novel.illustrator && novel.publisher && (
              <div className={styles.credit}>
                {t.coverCredit(chosenVolume.title[ui], novel.illustrator, novel.publisher)}
              </div>
            )}
            {start && (
              <Link className={styles.cta} href={`/${slug}/chapters/${start.id}`}>
                {current ? t.continueAt(chapterLabel(current, lang, original)) : t.startReading} →
              </Link>
            )}
          </div>
        </div>

        {novel.synopsis && (
          <section className={cx(styles.synopsis, ja && styles.ja)} lang={slotTag(lang, original)}>
            <SectionHeading>
              <span lang={ui}>{t.synopsis}</span>
            </SectionHeading>
            {(novel.tagline ?? entry?.tagline) && (
              <p className={styles.lead} lang={ui}>
                {(novel.tagline ?? entry?.tagline)?.[ui]}
              </p>
            )}
            {novel.synopsis[lang].map((paragraph, index) => (
              <p key={index}>{paragraph}</p>
            ))}
            {novel.synopsis.source && (
              <div className={styles.from} lang={ui}>
                {novel.synopsis.source[ui]}
              </div>
            )}
          </section>
        )}

        {coverVolumes.length > 0 && (
          <section className={styles.volumes}>
            <SectionHeading>{t.volumes}</SectionHeading>
            <div className={styles.volStrip}>
              {coverVolumes.map((volume) => (
                <div className={cx(styles.vol, volume.key === chosen && styles.chosen)} key={volume.key}>
                  <Cover
                    slug={slug}
                    cover={volume.key}
                    colors={novel.colors}
                    titleJa={novel.title.ja}
                    original={original}
                    alt={volume.title[ui]}
                    className={styles.volCover}
                    viewLabel={t.viewCover(volume.title[ui])}
                    lazy
                  />
                  <div className={cx(styles.vl, ui === "ja" && styles.ja)}>{volume.title[ui]}</div>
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

        {canDownload && <DownloadNotices novel={novel} state={downloads} />}
        <ChapterList
          novel={novel}
          lang={lang}
          marks={marks}
          currentId={view.current[slug]}
          downloads={canDownload ? downloads : null}
        />
      </section>
    </PageShell>
  );
}
