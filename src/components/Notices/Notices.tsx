import { strings } from "@/src/lib/i18n.ts";
import { applyUpdate, useUpdateReady } from "@/src/offline/updates.ts";
import { useConnection } from "@/src/state/connection.ts";
import { useView } from "@/src/state/store.ts";
import styles from "@/src/components/Notices/Notices.module.css";

/**
 * App-wide notices under the top bar: a newer build is ready (Reload switches to it), the app is offline, or
 * the sign-in session has expired (Sign in again reloads the page, which goes through the sign-in page), or
 * the server refuses the signed-in account (no button: reloading would be refused the same way).
 * Offline and expired-session notices say that downloaded chapters still work, since the app falls back to
 * them in both cases.
 */
export function Notices() {
  const t = strings(useView().settings.lang);
  const updateReady = useUpdateReady();
  const connection = useConnection();
  if (!updateReady && connection === "online") return null;
  return (
    <div className={styles.notices}>
      {connection !== "online" && (
        <div className={styles.notice} role="status">
          <span>
            {connection === "session"
              ? t.sessionNotice
              : connection === "denied"
                ? t.deniedNotice
                : t.offlineNotice}
          </span>
          {connection === "session" && (
            <button
              type="button"
              onClick={() => {
                location.reload();
              }}
            >
              {t.signInAgain}
            </button>
          )}
        </div>
      )}
      {updateReady && (
        <div className={styles.notice} role="status">
          <span>{t.updateReady}</span>
          <button type="button" onClick={applyUpdate}>
            {t.reload}
          </button>
        </div>
      )}
    </div>
  );
}
