/**
 * Home page: one card per novel with its cover, titles, tagline, translation progress, an expandable
 * synopsis and a link to continue from the current chapter.
 */
import { useEffect, useState } from "react";
import type { Lang, Library, LibraryEntry } from "../../shared/schema.ts";
import { loadManifest } from "../content.ts";
import { chapterLabel, strings } from "../i18n.ts";
import { Link } from "../router.tsx";
import { useView } from "../store.ts";
import { Cover, Titles, TopBar } from "../ui.tsx";
import { useResource } from "../useResource.ts";

export function LibraryPage({ library }: { library: Library }) {
  const { settings } = useView();
  const t = strings(settings.lang);
  useEffect(() => {
    document.title = t.library;
  }, [t.library]);
  return (
    <>
      <TopBar title={t.library} />
      <section className="page">
        <h1>{t.library}</h1>
        <p className="sub">{t.librarySub}</p>
        <div className="shelf">
          {library.novels.map((entry) => (
            <Book key={entry.slug} entry={entry} lang={settings.lang} />
          ))}
        </div>
      </section>
    </>
  );
}

function Book({ entry, lang }: { entry: LibraryEntry; lang: Lang }) {
  const t = strings(lang);
  const view = useView();
  const [expanded, setExpanded] = useState(false);
  const currentId = view.current[entry.slug];
  // The manifest supplies the current chapter's title and the first chapter for the card's link.
  const manifest = useResource(entry.slug, () => loadManifest(entry.slug));
  const chapters = manifest.status === "ok" ? manifest.value.chapters : [];
  const current = currentId ? chapters.find((c) => c.id === currentId) : undefined;
  const first = chapters[0];
  const synopsis = entry.synopsis?.[lang];
  const percent = entry.chapterCount ? (100 * entry.translatedCount) / entry.chapterCount : 0;
  return (
    <div className={expanded ? "book expanded" : "book"}>
      <Cover
        slug={entry.slug}
        cover={view.covers[entry.slug] ?? entry.cover}
        colors={entry.colors}
        titleJa={entry.title.ja}
        lazy
      />
      <div className="info">
        <Link className="open" href={`/${entry.slug}`}>
          <Titles title={entry.title} lang={lang} />
        </Link>
        {entry.tagline && (
          <div className={lang === "ja" ? "blurb ja" : "blurb"} lang={lang}>
            {entry.tagline[lang]}
          </div>
        )}
        {synopsis && (
          <>
            <div className={lang === "ja" ? "full ja" : "full"} lang={lang} hidden={!expanded}>
              {synopsis.map((paragraph, index) => (
                <p key={index}>{paragraph}</p>
              ))}
              {entry.synopsis?.source && <div className="from">{entry.synopsis.source[lang]}</div>}
            </div>
            <button
              type="button"
              className="more"
              aria-expanded={expanded}
              onClick={() => {
                setExpanded((open) => !open);
              }}
            >
              {expanded ? t.showLess : t.fullSynopsis}
            </button>
          </>
        )}
        <div className="meta">
          {t.translated(entry.translatedCount, entry.chapterCount)}
          <div className="bar-track" aria-hidden="true">
            <span style={{ width: `${percent.toFixed(1)}%` }} />
          </div>
        </div>
        {currentId ? (
          <Link className="continue" href={`/${entry.slug}/chapters/${currentId}`}>
            {current ? t.continueAt(chapterLabel(current, lang)) : t.continueAt("…")} →
          </Link>
        ) : (
          <Link className="continue" href={first ? `/${entry.slug}/chapters/${first.id}` : `/${entry.slug}`}>
            {t.startReading} →
          </Link>
        )}
      </div>
    </div>
  );
}
