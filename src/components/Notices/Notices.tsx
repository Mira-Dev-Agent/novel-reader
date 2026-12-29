import { useId } from "react";
import {
  confirmOffer,
  dismissMessage,
  dismissOffer,
  useAppUpdate,
  type UpdateMessage,
} from "@/src/appUpdate/state.ts";
import { strings, type Strings } from "@/src/lib/i18n.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { applyUpdate, useUpdateReady } from "@/src/offline/updates.ts";
import { useConnection } from "@/src/state/connection.ts";
import { signInAgain } from "@/src/state/session.ts";
import { useSettingsSheetOpen } from "@/src/state/settingsSheet.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import styles from "@/src/components/Notices/Notices.module.css";

/**
 * App-wide notices under the top bar: a newer build is ready (Reload switches to it), the app is offline, or
 * the sign-in session has expired and couldn't be renewed quietly (Sign in again reloads the page, which goes
 * through the sign-in page).
 * Both connection notices say that downloaded chapters still work, since the app falls back to them in both
 * cases. A refused account gets the denial screen instead (src/app/Denied.tsx).
 *
 * The Android app's update notices come last (src/appUpdate/state.ts): an available update or the update
 * prompt, the running step of a check or download, and its result. While the Settings sheet is open they show
 * in its Android app row instead (AppUpdateNotices with `inSheet`), since the sheet covers this bar and a
 * press on the covered notice would only close the sheet.
 */
export function Notices() {
  const t = strings(useInterfaceLang());
  const updateReady = useUpdateReady();
  const connection = useConnection();
  const sheetOpen = useSettingsSheetOpen();
  const showAppUpdate = hasAppUpdateNotice(useAppUpdate()) && !sheetOpen;
  if (!updateReady && connection === "online" && !showAppUpdate) return null;
  return (
    <div className={styles.notices}>
      {connection !== "online" && (
        <div className={styles.notice} role="status">
          <span>
            {/* Only the Android app reads downloaded chapters, so only it is told they still work. */}
            {downloadsEnabled()
              ? connection === "session"
                ? t.sessionNotice
                : t.offlineNotice
              : connection === "session"
                ? t.sessionNoticeWeb
                : t.offlineNoticeWeb}
          </span>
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

/** Whether the Android app update state has anything to show: a running step, an offer or a result. */
export function hasAppUpdateNotice({ phase, offer, message }: ReturnType<typeof useAppUpdate>): boolean {
  return phase !== null || offer !== null || message !== null;
}

/**
 * The text a screen reader announces for the Android app update state: the running step, the offer, or the
 * result; empty when there is nothing to show.
 */
export function appUpdateAnnouncement(
  t: Strings,
  { phase, offer, message }: ReturnType<typeof useAppUpdate>,
): string {
  if (phase !== null) return t.appUpdatePhases[phase];
  const parts: string[] = [];
  if (offer?.style === "notice") parts.push(t.appUpdateAvailable(offer.manifest.version));
  if (offer?.style === "prompt") parts.push(t.appUpdateTitle(offer.manifest.version), t.appUpdateConfirm);
  if (message) parts.push(messageText(t, message));
  return parts.join(" ");
}

/**
 * The Android app update notices. `inSheet` renders them as a block inside the Settings sheet's Android app
 * row rather than as rows of the bar under the top bar. In the sheet the rows aren't live regions themselves:
 * the row's own persistent announcer (AppRow) reads out their text, so nothing is announced twice.
 */
export function AppUpdateNotices({ t, inSheet = false }: { t: Strings; inSheet?: boolean }) {
  if (!inSheet) return <AppUpdateRows t={t} live />;
  return (
    <div className={styles.inSheet}>
      <AppUpdateRows t={t} live={false} />
    </div>
  );
}

function AppUpdateRows({ t, live }: { t: Strings; live: boolean }) {
  const { phase, offer, message } = useAppUpdate();
  const status = live ? "status" : undefined;
  const titleId = useId();
  if (phase !== null)
    return (
      <div className={styles.notice} role={status}>
        <span>{t.appUpdatePhases[phase]}</span>
      </div>
    );
  const update = () => {
    void confirmOffer();
  };
  return (
    <>
      {offer?.style === "notice" && (
        <div className={styles.notice} role={status}>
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
        <div className={styles.notice} role={status}>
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
