/**
 * Whole-novel download controls on the contents page:
 * - `NovelDownloadMenu`, the download button in the top bar: download all, download unread, stop a running
 *   download, delete all of the novel's downloads, and the stored size;
 * - `DownloadNotices`, above the chapter list: a running download's progress (with Cancel), a stopped
 *   download's error (with Try again), chapters updated since they were downloaded (Update), chapters added to
 *   parts downloaded as a whole (Download), and stored files the contents no longer list (Remove).
 */
import { CopyDiagnostics } from "@/src/components/SettingsSheet/Diagnostics.tsx";
import type { NovelManifest } from "@/shared/schema.ts";
import { ActionMenu, type MenuAction } from "@/src/components/ActionMenu/ActionMenu.tsx";
import { DownloadGlyph } from "@/src/components/DownloadButton/DownloadButton.tsx";
import { ICONS, Icon } from "@/src/components/IconButton/icons.tsx";
import { formatBytes, strings } from "@/src/lib/i18n.ts";
import { downloads, type NovelDownloads } from "@/src/offline/downloads.ts";
import { needsDownload, summarize } from "@/src/offline/status.ts";
import { signInAgain } from "@/src/state/session.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import { useView } from "@/src/state/store.ts";
import styles from "@/src/pages/NovelPage/NovelDownloads.module.css";

export function NovelDownloadMenu({ novel, state }: { novel: NovelManifest; state: NovelDownloads }) {
  const view = useView();
  const t = strings(useInterfaceLang());
  const marks = view.read[novel.slug] ?? {};
  const remaining = novel.chapters.filter((c) => needsDownload(c, state.stored.get(c.id)));
  const unread = remaining.filter((c) => marks[c.id] !== "read");
  const job = state.job?.running ? state.job : null;
  const actions: MenuAction[] = [];
  if (remaining.length)
    actions.push({
      label: t.downloadAll(remaining.length),
      onSelect: () =>
        void downloads.download(
          novel,
          remaining.map((c) => c.id),
          { novel: true },
        ),
    });
  if (unread.length)
    actions.push({
      label: t.downloadUnread(unread.length),
      onSelect: () =>
        void downloads.download(
          novel,
          unread.map((c) => c.id),
        ),
    });
  if (job)
    actions.push({
      label: t.cancelDownload,
      onSelect: () => {
        downloads.cancel(novel.slug);
      },
    });
  if (state.stored.size)
    actions.push({
      label: t.deleteAllDownloads,
      danger: true,
      onSelect: () => {
        if (confirm(t.confirmDeleteNovel(novel.title[view.settings.lang])))
          void downloads.removeAll(novel.slug, { clearUnusedCovers: true });
      },
    });
  return (
    <ActionMenu
      label={t.novelDownloads}
      actions={actions}
      info={
        <>
          {job && <div>{t.downloading(job.done, job.total)}</div>}
          <div>{t.storedSize(formatBytes(state.size))}</div>
        </>
      }
      trigger={({ open, toggle, ref, menuId }) => (
        <button
          type="button"
          ref={ref}
          className={styles.barButton}
          aria-label={job ? `${t.novelDownloads}: ${t.downloading(job.done, job.total)}` : t.novelDownloads}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={menuId}
          onClick={toggle}
        >
          {job ? (
            <DownloadGlyph state={{ kind: "active", progress: job.total ? job.done / job.total : 0 }} />
          ) : (
            <Icon d={ICONS.download} />
          )}
        </button>
      )}
    />
  );
}

export function DownloadNotices({ novel, state }: { novel: NovelManifest; state: NovelDownloads }) {
  const t = strings(useInterfaceLang());
  if (!state.loaded) return null;
  const summary = summarize(novel, state.stored, state);
  const job = state.job;
  const notices = [];
  if (job?.running)
    notices.push(
      <div className={styles.notice} role="status" key="progress">
        <span>{t.downloading(job.done, job.total)}</span>
        <button
          type="button"
          onClick={() => {
            downloads.cancel(novel.slug, "notice");
          }}
        >
          {t.cancelDownload}
        </button>
      </div>,
    );
  else if (job?.error)
    notices.push(
      <div className={styles.notice} role="alert" key="error">
        <span>{t.downloadErrors[job.error]}</span>
        <span className={styles.actions}>
          <CopyDiagnostics t={t} />
          {job.error === "session" ? (
            <button type="button" onClick={signInAgain}>
              {t.signInAgain}
            </button>
          ) : job.error === "denied" ? null : (
            <button type="button" onClick={() => void downloads.download(novel, job.requested)}>
              {t.retry}
            </button>
          )}
          <button
            type="button"
            className={styles.quiet}
            onClick={() => {
              downloads.dismiss(novel.slug);
            }}
          >
            {t.dismiss}
          </button>
        </span>
      </div>,
    );
  // While a download runs, the update and new-chapter offers would only repeat what it is doing.
  else if (state.notice !== undefined)
    notices.push(
      <div className={styles.notice} role="status" key="finished">
        <span>{state.notice ? t.downloadFinished(state.notice) : t.downloadStopped}</span>
        <span className={styles.actions}>
          {!state.notice && <CopyDiagnostics t={t} />}
          <button
            type="button"
            className={styles.quiet}
            onClick={() => {
              downloads.dismiss(novel.slug);
            }}
          >
            {t.dismiss}
          </button>
        </span>
      </div>,
    );
  if (!job?.running) {
    if (summary.updated.length)
      notices.push(
        <div className={styles.notice} role="status" key="updated">
          <span>{t.updatedBanner(summary.updated.length)}</span>
          <button type="button" onClick={() => void downloads.download(novel, summary.updated)}>
            {t.update}
          </button>
        </div>,
      );
    if (summary.added.length)
      notices.push(
        <div className={styles.notice} role="status" key="added">
          <span>{t.newChaptersBanner(summary.added.length)}</span>
          <button type="button" onClick={() => void downloads.download(novel, summary.added)}>
            {t.download}
          </button>
        </div>,
      );
  }
  if (summary.orphans.length)
    notices.push(
      <div className={styles.notice} role="status" key="orphans">
        <span>{t.orphansBanner(summary.orphans.length)}</span>
        <button type="button" onClick={() => void downloads.removeFiles(novel.slug, summary.orphans)}>
          {t.remove}
        </button>
      </div>,
    );
  if (!notices.length) return null;
  return <div className={styles.notices}>{notices}</div>;
}
