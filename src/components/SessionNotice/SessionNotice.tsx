import { useState } from "react";
import { strings, type Strings } from "@/src/lib/i18n.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { useConnection } from "@/src/state/connection.ts";
import { signInAgain } from "@/src/state/session.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import styles from "@/src/components/SessionNotice/SessionNotice.module.css";

/**
 * Whether the sign-in session has expired and couldn't be renewed quietly (connection state `session`). The top
 * bar marks its menu button while this holds, and the site menu shows SessionNotice.
 */
export const useSessionExpired = (): boolean => useConnection() === "session";

/** The expiry message; only the Android app reads downloaded chapters, so only it is told they still work. */
const expiryText = (t: Strings): string => (downloadsEnabled() ? t.sessionNotice : t.sessionNoticeWeb);

/**
 * The expired sign-in's entry in the site menu: the message and Sign in again, which reloads the page through
 * the sign-in page (signInAgain). Renders nothing while the session is fine.
 */
export function SessionNotice() {
  const t = strings(useInterfaceLang());
  if (!useSessionExpired()) return null;
  return (
    <div className={styles.notice}>
      <p>{expiryText(t)}</p>
      <button type="button" onClick={signInAgain}>
        {t.signInAgain}
      </button>
    </div>
  );
}

/**
 * Announces the expiry to screen readers once per expiry, from a single status region mounted for the whole app
 * (App), so moving between pages while expired neither replaces the region nor repeats the message. The text is
 * set when the state turns to `session` and cleared when it leaves it; a language change in between leaves it
 * alone.
 */
export function SessionAnnouncer() {
  const t = strings(useInterfaceLang());
  const expired = useSessionExpired();
  // The message is taken in the current language when the state changes (adjusting state during render, as
  // React recommends for values derived from a change), so a later language change doesn't rewrite it.
  const [was, setWas] = useState(expired);
  const [text, setText] = useState(expired ? expiryText(t) : "");
  if (expired !== was) {
    setWas(expired);
    setText(expired ? expiryText(t) : "");
  }
  return (
    <span className={styles.visuallyHidden} role="status">
      {text}
    </span>
  );
}
