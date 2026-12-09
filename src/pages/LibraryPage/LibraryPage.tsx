/**
 * Home page: one card per novel with its cover, titles, tagline, translation progress, an expandable
 * synopsis and a link to continue from the current chapter.
 */
import { useEffect } from "react";
import type { Library } from "@shared/schema.ts";
import { TopBar } from "@/components/TopBar/TopBar.tsx";
import { strings } from "@/lib/i18n.ts";
import { useView } from "@/state/store.ts";
import { cx } from "@/lib/cx.ts";
import { Book } from "@/pages/LibraryPage/Book.tsx";
import styles from "@/pages/LibraryPage/LibraryPage.module.css";

export function LibraryPage({ library }: { library: Library }) {
  const { settings } = useView();
  const t = strings(settings.lang);
  useEffect(() => {
    document.title = t.library;
  }, [t.library]);
  return (
    <>
      <TopBar title={t.library} />
      <section className={cx("page", styles.library)}>
        <h1>{t.library}</h1>
        <p className={styles.sub}>{t.librarySub}</p>
        <div className={styles.shelf}>
          {library.novels.map((entry) => (
            <Book key={entry.slug} entry={entry} lang={settings.lang} />
          ))}
        </div>
      </section>
    </>
  );
}
