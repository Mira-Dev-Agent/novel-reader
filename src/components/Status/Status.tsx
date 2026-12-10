import type { ReactNode } from "react";
import type { Lang } from "@/shared/schema.ts";
import type { ContentError } from "@/src/lib/content.ts";
import { strings } from "@/src/lib/i18n.ts";
import { signInAgain } from "@/src/state/session.ts";
import styles from "@/src/components/Status/Status.module.css";

/**
 * Loading and error states for a page or part of one. Content that isn't downloaded can't be shown offline or
 * with an expired sign-in; those errors say so, and an expired sign-in offers "Sign in again", which reloads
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
  if (!error)
    return (
      <div className={styles.status} role="status">
        {t.loading}
      </div>
    );
  const message =
    error.kind === "newer"
      ? t.newerFormat
      : error.kind === "offline"
        ? t.notDownloaded
        : error.kind === "session"
          ? t.sessionExpired
          : error.kind === "denied"
            ? t.denied
            : t.loadError;
  // A newer format and an expired sign-in both need a full page load; other errors retry the load itself.
  // Signing in again also ends the quiet renewal's cooldown (session.ts) before the reload.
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
            else location.reload();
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
      {children}
    </div>
  );
}
