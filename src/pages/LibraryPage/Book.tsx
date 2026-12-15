import { useState } from "react";
import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { Cover } from "@/src/components/Cover/Cover.tsx";
import { Titles } from "@/src/components/Titles/Titles.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadManifest } from "@/src/lib/content.ts";
import { cx } from "@/src/lib/cx.ts";
import { chapterLabel, strings } from "@/src/lib/i18n.ts";
import { Link } from "@/src/lib/router.tsx";
import { useView } from "@/src/state/store.ts";
import { useSavedChapter } from "@/src/state/useSavedChapter.ts";
import styles from "@/src/pages/LibraryPage/Book.module.css";

/** A library card for one novel. */
export function Book({ entry, lang }: { entry: LibraryEntry; lang: Lang }) {
  const t = strings(lang);
  const view = useView();
  const [expanded, setExpanded] = useState(false);
  // The manifest supplies the current chapter's title and the first chapter for the card's link.
  const manifest = useResource(entry.slug, () => loadManifest(entry.slug));
  const chapters = manifest.status === "ok" ? manifest.value.chapters : [];
  // Continue opens the chapter of the novel's saved place while it holds one (a chapter the manifest still has),
  // else the synced current chapter.
  const saved = useSavedChapter(entry.slug);
  const savedKnown = saved !== null && (manifest.status !== "ok" || chapters.some((c) => c.id === saved));
  const currentId = savedKnown ? saved : view.current[entry.slug];
  const current = currentId ? chapters.find((c) => c.id === currentId) : undefined;
  const first = chapters[0];
  const synopsis = entry.synopsis?.[lang];
  const percent = entry.chapterCount ? (100 * entry.translatedCount) / entry.chapterCount : 0;
  return (
    <div className={cx(styles.book, expanded && styles.expanded)}>
      <Cover
        slug={entry.slug}
        cover={view.covers[entry.slug] ?? entry.cover}
        colors={entry.colors}
        titleJa={entry.title.ja}
        lazy
        className={styles.bookCover}
      />
      <div className={styles.info}>
        <Link className={styles.open} href={`/${entry.slug}`}>
          <Titles title={entry.title} lang={lang} variant="card" />
        </Link>
        {entry.tagline && (
          <div className={cx(styles.blurb, lang === "ja" && styles.ja)} lang={lang}>
            {entry.tagline[lang]}
          </div>
        )}
        {synopsis && (
          <>
            <div className={cx(styles.full, lang === "ja" && styles.ja)} lang={lang} hidden={!expanded}>
              {synopsis.map((paragraph, index) => (
                <p key={index}>{paragraph}</p>
              ))}
              {entry.synopsis?.source && <div className={styles.from}>{entry.synopsis.source[lang]}</div>}
            </div>
            <button
              type="button"
              className={styles.more}
              aria-expanded={expanded}
              onClick={() => {
                setExpanded((open) => !open);
              }}
            >
              {expanded ? t.showLess : t.fullSynopsis}
            </button>
          </>
        )}
        <div className={styles.meta}>
          {t.translated(entry.translatedCount, entry.chapterCount)}
          <div className={styles.barTrack} aria-hidden="true">
            <span style={{ width: `${percent.toFixed(1)}%` }} />
          </div>
        </div>
        {currentId ? (
          <Link className={styles.continue} href={`/${entry.slug}/chapters/${currentId}`}>
            {current ? t.continueAt(chapterLabel(current, lang)) : t.continueAt("…")} →
          </Link>
        ) : (
          <Link
            className={styles.continue}
            href={first ? `/${entry.slug}/chapters/${first.id}` : `/${entry.slug}`}
          >
            {t.startReading} →
          </Link>
        )}
      </div>
    </div>
  );
}
