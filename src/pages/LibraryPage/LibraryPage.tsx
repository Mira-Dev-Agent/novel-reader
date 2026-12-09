/**
 * Home page: one card per novel with its cover, titles, tagline, translation progress, an expandable
 * synopsis and a link to continue from the current chapter.
 */
import { useEffect } from "react";
import type { Library } from "@/shared/schema.ts";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { strings } from "@/src/lib/i18n.ts";
import { useView } from "@/src/state/store.ts";
import { cx } from "@/src/lib/cx.ts";
import { Book } from "@/src/pages/LibraryPage/Book.tsx";
import styles from "@/src/pages/LibraryPage/LibraryPage.module.css";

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
