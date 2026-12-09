/**
 * Home page: a search box and one full-width card per novel with its cover, titles, tagline, translation
 * progress, an expandable synopsis and a link to continue from the current chapter. The search keeps only
 * the novels whose titles or tagline match it.
 */
import { useEffect, useState } from "react";
import type { Library } from "@/shared/schema.ts";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { strings } from "@/src/lib/i18n.ts";
import { useView } from "@/src/state/store.ts";
import { cx } from "@/src/lib/cx.ts";
import { Book } from "@/src/pages/LibraryPage/Book.tsx";
import { filterNovels } from "@/src/pages/LibraryPage/filterNovels.ts";
import styles from "@/src/pages/LibraryPage/LibraryPage.module.css";

export function LibraryPage({ library }: { library: Library }) {
  const { settings } = useView();
  const t = strings(settings.lang);
  const [query, setQuery] = useState("");
  const novels = filterNovels(library.novels, query);
  useEffect(() => {
    document.title = t.library;
  }, [t.library]);
  return (
    <>
      <TopBar title={t.library} />
      <section className={cx("page", styles.library)}>
        <h1>{t.library}</h1>
        <p className={styles.sub}>{t.librarySub}</p>
        <input
          className={styles.search}
          type="search"
          value={query}
          placeholder={t.searchLibrary}
          aria-label={t.searchLibrary}
          aria-controls="library-shelf"
          onChange={(e) => {
            setQuery(e.target.value);
          }}
        />
        {/* Announces the number of matches to screen readers as the query changes. */}
        <p className={styles.count} role="status">
          {query.trim() ? t.matches(novels.length) : ""}
        </p>
        <div id="library-shelf" className={styles.shelf}>
          {novels.map((entry) => (
            <Book key={entry.slug} entry={entry} lang={settings.lang} />
          ))}
        </div>
        {novels.length === 0 && <p className={styles.empty}>{t.noMatches}</p>}
      </section>
    </>
  );
}
