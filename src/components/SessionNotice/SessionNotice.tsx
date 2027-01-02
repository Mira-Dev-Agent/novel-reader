import { useEffect, useRef } from "react";
import type { Lang } from "@/shared/schema.ts";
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
 * above the pages and the denial screen (App), so moving between pages while expired neither replaces the region
 * nor repeats the message. The region is rendered empty; the text is written when the state turns to `session`
 * and cleared when it leaves it.
 *
 * The region sits outside the novel pages' language context, so the message's language is taken from the
 * document's language, which the page showing sets to its interface language in a layout effect
 * (useDocumentLang). The text is written in a passive effect, which runs after every layout effect of the same
 * commit, so a page change and an expiry in one commit still read the new page's language. It keeps that
 * language, with a matching `lang`, until the expiry ends. The region's content is written directly rather than
 * rendered, so React never re-renders it with other text.
 */
export function SessionAnnouncer() {
  const expired = useSessionExpired();
  const region = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = region.current;
    if (!el) return;
    if (!expired) {
      el.textContent = "";
      el.removeAttribute("lang");
      return;
    }
    const lang: Lang = document.documentElement.lang === "ja" ? "ja" : "en";
    el.lang = lang;
    el.textContent = expiryText(strings(lang));
  }, [expired]);
  return <span ref={region} className={styles.visuallyHidden} role="status" />;
}
