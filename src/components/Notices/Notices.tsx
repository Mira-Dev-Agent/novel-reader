import { useId } from "react";
import {
  confirmOffer,
  dismissMessage,
  dismissOffer,
  useAppUpdate,
  type UpdateMessage,
} from "@/src/appUpdate/state.ts";
import { strings, type Strings } from "@/src/lib/i18n.ts";
import { applyUpdate, useUpdateReady } from "@/src/offline/updates.ts";
import { useConnection } from "@/src/state/connection.ts";
import { signInAgain } from "@/src/state/session.ts";
import { useView } from "@/src/state/store.ts";
import styles from "@/src/components/Notices/Notices.module.css";

/**
 * App-wide notices under the top bar: a newer build is ready (Reload switches to it), the app is offline, or
 * the sign-in session has expired and couldn't be renewed quietly (Sign in again reloads the page, which goes
 * through the sign-in page).
 * Both connection notices say that downloaded chapters still work, since the app falls back to them in both
 * cases. A refused account gets the denial screen instead (src/app/Denied.tsx).
 *
 * The Android app's update notices come last (src/appUpdate/state.ts): an available update or the update
 * prompt, the running step of a check or download, and its result.
 */
export function Notices() {
  const t = strings(useView().settings.lang);
  const updateReady = useUpdateReady();
  const connection = useConnection();
  const appUpdate = useAppUpdate();
  const showAppUpdate = appUpdate.phase !== null || appUpdate.offer !== null || appUpdate.message !== null;
  if (!updateReady && connection === "online" && !showAppUpdate) return null;
  return (
    <div className={styles.notices}>
      {connection !== "online" && (
        <div className={styles.notice} role="status">
          <span>{connection === "session" ? t.sessionNotice : t.offlineNotice}</span>
          {connection === "session" && (
            <button type="button" onClick={signInAgain}>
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
      {showAppUpdate && <AppUpdateNotices t={t} />}
    </div>
  );
}

function AppUpdateNotices({ t }: { t: Strings }) {
  const { phase, offer, message } = useAppUpdate();
  const titleId = useId();
  if (phase !== null)
    return (
      <div className={styles.notice} role="status">
        <span>{t.appUpdatePhases[phase]}</span>
      </div>
    );
  const update = () => {
    void confirmOffer();
  };
  return (
    <>
      {offer?.style === "notice" && (
        <div className={styles.notice} role="status">
          <span>{t.appUpdateAvailable(offer.manifest.version)}</span>
          <span className={styles.actions}>
            <button type="button" onClick={update}>
              {t.update}
            </button>
            <button type="button" className={styles.secondary} onClick={dismissOffer}>
              {t.later}
            </button>
          </span>
        </div>
      )}
      {offer?.style === "prompt" && (
        <div className={styles.notice} role="group" aria-labelledby={titleId}>
          <span>
            <strong id={titleId} className={styles.title}>
              {t.appUpdateTitle(offer.manifest.version)}
            </strong>
            {t.appUpdateConfirm}
          </span>
          <span className={styles.actions}>
            <button type="button" onClick={update}>
              {t.update}
            </button>
            <button type="button" className={styles.secondary} onClick={dismissOffer}>
              {t.later}
            </button>
          </span>
        </div>
      )}
      {message && (
        <div className={styles.notice} role="status">
          <span>{messageText(t, message)}</span>
          <button type="button" className={styles.secondary} onClick={dismissMessage}>
            {t.dismiss}
          </button>
        </div>
      )}
    </>
  );
}

function messageText(t: Strings, message: UpdateMessage): string {
  if (message.kind === "upToDate") return t.appUpToDate;
  if (message.kind === "saved") return t.appUpdateSaved(message.version);
  return t.appUpdateErrors[message.error];
}
