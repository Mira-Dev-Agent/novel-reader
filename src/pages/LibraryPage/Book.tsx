import { useMemo, useState } from "react";
import { usableManifest } from "@/shared/content.ts";
import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { Cover } from "@/src/components/Cover/Cover.tsx";
import { Titles } from "@/src/components/Titles/Titles.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadManifest } from "@/src/lib/content.ts";
import { cx } from "@/src/lib/cx.ts";
import { chapterLabel, strings } from "@/src/lib/i18n.ts";
import { interfaceLang, originalTag, slotTag } from "@/src/lib/original.ts";
import { Link } from "@/src/lib/router.tsx";
import { useView } from "@/src/state/store.ts";
import { useSavedChapter } from "@/src/state/useSavedChapter.ts";
import styles from "@/src/pages/LibraryPage/Book.module.css";

/**
 * A library card for one novel. The tagline is interface text, shown in the novel's interface language (see
 * `interfaceLang`); the titles and synopsis follow the reading slot.
 */
export function Book({ entry, lang }: { entry: LibraryEntry; lang: Lang }) {
  const t = strings(lang);
  const original = originalTag(entry);
  const ui = interfaceLang(lang, original);
  const view = useView();
  const [expanded, setExpanded] = useState(false);
  // The manifest supplies the current chapter's title and the first chapter for the card's link.
  const manifest = useResource(entry.slug, () => loadManifest(entry.slug));
  // Only the chapter entries the app can use (usableManifest), so a broken entry doesn't hide the card.
  const chapters = useMemo(
    () => (manifest.status === "ok" ? usableManifest(manifest.value).chapters : []),
    [manifest],
  );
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
        original={original}
        lazy
        className={styles.bookCover}
      />
      <div className={styles.info}>
        <Link className={styles.open} href={`/${entry.slug}`}>
          <Titles title={entry.title} lang={lang} variant="card" novel={entry} />
        </Link>
        {entry.tagline && (
          <div className={cx(styles.blurb, ui === "ja" && styles.ja)} lang={ui}>
            {entry.tagline[ui]}
          </div>
        )}
        {synopsis && (
          <>
            <div
              className={cx(styles.full, lang === "ja" && styles.ja)}
              lang={slotTag(lang, original)}
              hidden={!expanded}
            >
              {synopsis.map((paragraph, index) => (
                <p key={index}>{paragraph}</p>
              ))}
              {entry.synopsis?.source && (
                <div className={styles.from} lang={ui}>
                  {entry.synopsis.source[ui]}
                </div>
              )}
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
            {current ? t.continueAt(chapterLabel(current, lang, original)) : t.continueAt("…")} →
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
