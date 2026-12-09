/**
 * Home page: one card per novel with its cover, titles, tagline, translation progress, an expandable
 * synopsis and a link to continue from the current chapter.
 */
import { useEffect } from "react";
import type { Library } from "../../../shared/schema.ts";
import { TopBar } from "../../components/TopBar/TopBar.tsx";
import { strings } from "../../lib/i18n.ts";
import { useView } from "../../state/store.ts";
import { Book } from "./Book.tsx";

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
