/**
 * The Downloads page: each novel with downloaded chapters, with its chapter count, stored size and a delete
 * button, then the storage the browser reports for the whole app, "Clear unused covers" (covers kept for
 * novels that no longer have chapters downloaded) and a note on how downloads can be lost. The list is
 * re-read whenever a download changes.
 */
import { useEffect, useState } from "react";
import type { Library, LibraryEntry } from "@/shared/schema.ts";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { cx } from "@/src/lib/cx.ts";
import { APP_NAME, formatBytes, strings } from "@/src/lib/i18n.ts";
import { originalTag } from "@/src/lib/original.ts";
import { Link } from "@/src/lib/router.tsx";
import { downloads, useDownloadsVersion, type NovelUsage } from "@/src/offline/downloads.ts";
import { useView } from "@/src/state/store.ts";
import { LoadingStatus } from "@/src/components/Spinner/LoadingStatus.tsx";
import styles from "@/src/pages/DownloadsPage/DownloadsPage.module.css";

/**
 * Downloaded novels and storage use. Works from the downloads database alone; `library`, when it has loaded,
 * only supplies the novels' titles (the slug is shown otherwise).
 */
export function DownloadsPage({ library }: { library: Library | null }) {
  const lang = useView().settings.lang;
  const t = strings(lang);
  const version = useDownloadsVersion();
  const [usage, setUsage] = useState<NovelUsage[] | null>(null);
  const [estimate, setEstimate] = useState<{ usage: number; quota: number } | null>(null);

  useEffect(() => {
    document.title = `${t.downloads} · ${APP_NAME}`;
  }, [t.downloads]);

  useEffect(() => {
    let live = true;
    downloads.usage().then(
      (list) => {
        if (live) setUsage(list);
      },
      () => {
        if (live) setUsage([]);
      },
    );
    if ("storage" in navigator && typeof navigator.storage.estimate === "function")
      navigator.storage.estimate().then(
        (e) => {
          if (live) setEstimate({ usage: e.usage ?? 0, quota: e.quota ?? 0 });
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [version]);

  // The library is read as published, so entries that aren't objects are passed over.
  const entryFor = (slug: string): LibraryEntry | undefined =>
    (library?.novels as readonly unknown[] | undefined)?.find(
      (n): n is LibraryEntry => typeof n === "object" && n !== null && (n as LibraryEntry).slug === slug,
    );
  const titleOf = (slug: string) => {
    const entry = entryFor(slug);
    // The library is read as published: the slug stands in unless the title is a string.
    const title: unknown = lang === "ja" ? entry?.title.ja : entry?.title.en;
    return typeof title === "string" && title !== "" ? title : slug;
  };

  return (
    <PageShell bar={<TopBar title={t.downloads} />}>
      <section className={cx("page", "narrow", styles.downloads)}>
        <h1>{t.downloads}</h1>
        <p className={styles.sub}>{t.downloadsSub}</p>
        {usage === null ? (
          <p className={styles.note}>
            <LoadingStatus label={t.loading} />
          </p>
        ) : usage.length === 0 ? (
          <p className={styles.note}>{t.noDownloads}</p>
        ) : (
          <ul className={styles.list}>
            {usage.map((novel) => {
              const title = titleOf(novel.slug);
              return (
                <li key={novel.slug}>
                  <div className={styles.info}>
                    <Link
                      href={`/${novel.slug}`}
                      className={cx(styles.title, lang === "ja" && styles.ja)}
                      lang={lang === "ja" ? originalTag(entryFor(novel.slug)) : undefined}
                    >
                      {title}
                    </Link>
                    <span className={styles.meta}>
                      {t.novelDownloadSummary(novel.chapters, formatBytes(novel.size))}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={styles.delete}
                    aria-label={t.deleteNovelDownloads(title)}
                    onClick={() => {
                      if (confirm(t.confirmDeleteNovel(title))) void downloads.removeAll(novel.slug);
                    }}
                  >
                    {t.delete}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {estimate && estimate.quota > 0 && (
          <p className={styles.total}>
            {t.storageUsed(formatBytes(estimate.usage), formatBytes(estimate.quota))}
          </p>
        )}
        <div className={styles.covers}>
          <button
            type="button"
            className={styles.delete}
            onClick={() => {
              downloads.clearUnusedCovers().catch((error: unknown) => {
                console.warn("Couldn't clear unused covers", error);
              });
            }}
          >
            {t.clearUnusedCovers}
          </button>
          <span className={styles.note}>{t.clearUnusedCoversNote}</span>
        </div>
        <p className={styles.note}>{t.siteDataNote}</p>
      </section>
    </PageShell>
  );
}
