import { useEffect } from "react";
import { getAppHint } from "@/src/appUpdate/hint.ts";
import { canDownload, checkNow, downloadLatest, loadLatest, useAppUpdate } from "@/src/appUpdate/state.ts";
import type { Strings } from "@/src/lib/i18n.ts";
import {
  AppUpdateNotices,
  appUpdateAnnouncement,
  hasAppUpdateNotice,
} from "@/src/components/Notices/Notices.tsx";
import styles from "@/src/components/SettingsSheet/SettingsSheet.module.css";

/**
 * The Android app row in Settings. It offers the newest published APK, loaded when the sheet first opens,
 * unless the launch hint shows an installed version newer than it. Inside the app (a launch hint) it also shows the installed version and Check for app update.
 * Progress, the update prompt and results show in this row while the sheet is open, and in the notices under
 * the top bar (src/components/Notices) once it closes, so they stay visible either way.
 */
export function AppRow({ open, t }: { open: boolean; t: Strings }) {
  const appUpdate = useAppUpdate();
  const { phase, latest } = appUpdate;
  const hint = getAppHint();
  const busy = phase !== null;

  useEffect(() => {
    if (open) void loadLatest();
  }, [open]);

  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{t.androidApp}</span>
      {hint && (
        <div className={styles.appLine}>
          <span>{t.appVersion(hint.version)}</span>
          <button
            type="button"
            className={styles.appButton}
            // aria-disabled rather than disabled: a disabled button drops keyboard focus while the check runs.
            aria-disabled={busy}
            onClick={() => {
              if (!busy) void checkNow();
            }}
          >
            {t.checkForAppUpdate}
          </button>
        </div>
      )}
      <div className={styles.appLine}>
        {latest.manifest && !canDownload(latest.manifest) ? (
          // A published version older than the installed one (a release rolled back) isn't offered.
          <span>{t.appUpToDate}</span>
        ) : latest.manifest ? (
          <button
            type="button"
            className={styles.appButton}
            disabled={busy}
            onClick={() => {
              void downloadLatest();
            }}
          >
            {t.downloadApp(latest.manifest.version)}
          </button>
        ) : latest.status === "error" ? (
          <>
            <span>{t.appLatestUnavailable}</span>
            <button
              type="button"
              className={styles.appButton}
              onClick={() => {
                void loadLatest();
              }}
            >
              {t.retry}
            </button>
          </>
        ) : (
          <span>{t.appLatestLoading}</span>
        )}
      </div>
      {open && hasAppUpdateNotice(appUpdate) && <AppUpdateNotices t={t} inSheet />}
      {/* Always mounted and empty until there is something to say, so screen readers announce each change
          (a live region added together with its first text may not be). Holds no controls. */}
      <p className={styles.visuallyHidden} role="status" data-announcer="">
        {open ? appUpdateAnnouncement(t, appUpdate) : ""}
      </p>
    </div>
  );
}
