/**
 * Home page: a search box and one full-width card per novel with its cover, titles, tagline, translation
 * progress, an expandable synopsis and a link to continue from the current chapter. The search keeps only
 * the novels whose titles or tagline match it.
 */
import { useEffect, useState } from "react";
import type { Library } from "@/shared/schema.ts";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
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
    <PageShell bar={<TopBar title={t.library} />}>
      <section className={cx("page", styles.library)}>
        <h1>{t.library}</h1>
        <p className={styles.sub}>{t.librarySub}</p>
        {/* Filters as the query changes, so submitting (Enter) only keeps the page from reloading. */}
        <form
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
          }}
        >
          <input
            className={styles.search}
            type="search"
            value={query}
            placeholder={t.searchLibrary}
            aria-label={t.searchLibrary}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
          />
        </form>
        {/* Live region: announces the match count, or that nothing matches, as the query changes. */}
        <p className={styles.count} role="status">
          {query.trim() ? (novels.length > 0 ? t.matches(novels.length) : t.noMatches) : ""}
        </p>
        <div className={styles.shelf}>
          {novels.map((entry) => (
            <Book key={entry.slug} entry={entry} lang={settings.lang} />
          ))}
        </div>
      </section>
    </PageShell>
  );
}
