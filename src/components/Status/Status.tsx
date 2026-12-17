import { CopyDiagnostics } from "@/src/components/SettingsSheet/Diagnostics.tsx";
import type { ReactNode } from "react";
import type { Lang } from "@/shared/schema.ts";
import type { ContentError } from "@/src/lib/content.ts";
import { strings } from "@/src/lib/i18n.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { applyUpdate } from "@/src/offline/updates.ts";
import { signInAgain } from "@/src/state/session.ts";
import { Spinner } from "@/src/components/Spinner/Spinner.tsx";
import styles from "@/src/components/Status/Status.module.css";

/**
 * Loading and error states for a page or part of one. Content that isn't downloaded can't be shown offline or
 * with an expired sign-in; those errors say so (outside the Android app, where nothing is ever read from
 * downloads, the messages don't mention them), and an expired sign-in offers "Sign in again", which reloads
 * the page through the sign-in page. An account the server refuses gets a plain message and only the in-page
 * Retry (no reload, which would sign in as the same account), in case the refusal was momentary.
 */
export function Status({
  error,
  retry,
  lang,
  children,
}: {
  error?: ContentError;
  retry?: () => void;
  lang: Lang;
  children?: ReactNode;
}) {
  const t = strings(lang);
  const stored = downloadsEnabled();
  if (!error)
    return (
      <div className={styles.status} role="status">
        <Spinner label={t.loading} />
      </div>
    );
  const message =
    error.kind === "newer"
      ? t.newerFormat
      : error.kind === "offline"
        ? stored
          ? t.notDownloaded
          : t.offlineError
        : error.kind === "session"
          ? stored
            ? t.sessionExpired
            : t.sessionExpiredWeb
          : error.kind === "denied"
            ? stored
              ? t.denied
              : t.deniedWeb
            : t.loadError;
  // A newer format and an expired sign-in both need a full page load; other errors retry the load itself.
  // Signing in again also ends the quiet renewal's cooldown (session.ts) before the reload. A newer format
  // goes through `applyUpdate`: a plain reload would keep serving this build while a newer one waits in the
  // service worker, so it switches to the waiting build first (and just reloads when none is waiting).
  const reload = error.kind === "newer" || error.kind === "session";
  return (
    <div className={styles.status} role="alert">
      <p>{message}</p>
      {reload ? (
        <button
          type="button"
          className="pill-button"
          onClick={() => {
            if (error.kind === "session") signInAgain();
            else applyUpdate();
          }}
        >
          {error.kind === "session" ? t.signInAgain : t.retry}
        </button>
      ) : (
        retry && (
          <button type="button" className="pill-button" onClick={retry}>
            {t.retry}
          </button>
        )
      )}
      <CopyDiagnostics t={t} />
      {children}
    </div>
  );
}
