/**
 * Home page: a search box and one full-width card per novel with its cover, titles, tagline, translation
 * progress, an expandable synopsis and a link to continue from the current chapter. The search keeps only
 * the novels whose titles or tagline match it. Each card renders in its own error boundary, so a library entry
 * that breaks the format hides only its own card.
 */
import { useEffect, useState } from "react";
import type { Library } from "@/shared/schema.ts";
import { Contain } from "@/src/components/Contain/Contain.tsx";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { APP_NAME, strings } from "@/src/lib/i18n.ts";
import { useView } from "@/src/state/store.ts";
import { cx } from "@/src/lib/cx.ts";
import { entryKey } from "@/src/lib/safe.ts";
import { Book } from "@/src/pages/LibraryPage/Book.tsx";
import { filterNovels } from "@/src/pages/LibraryPage/filterNovels.ts";
import styles from "@/src/pages/LibraryPage/LibraryPage.module.css";

export function LibraryPage({ library }: { library: Library }) {
  const { settings } = useView();
  const t = strings(settings.lang);
  const [query, setQuery] = useState("");
  const novels = filterNovels(library.novels, query);
  useEffect(() => {
    document.title = APP_NAME;
  }, []);
  return (
    <PageShell bar={<TopBar title={APP_NAME} />}>
      <section className={cx("page", styles.library)}>
        <h1>{APP_NAME}</h1>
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
          {novels.map((entry, index) => (
            <Contain key={entryKey(entry, index)} area="library-card" fallback={null}>
              <Book entry={entry} lang={settings.lang} />
            </Contain>
          ))}
        </div>
      </section>
    </PageShell>
  );
}
