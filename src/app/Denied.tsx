import { useState } from "react";
import type { Lang } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { getDenial } from "@/src/state/denial.ts";
import { Frame } from "@/src/app/Frame.tsx";
import { useDocumentLang } from "@/src/app/useApplySettings.ts";
import { LibraryContext } from "@/src/state/library.ts";
import styles from "@/src/app/Denied.module.css";

/**
 * Access's sign-out endpoint on the app's own host. It ends the Access session, and the next visit to the
 * app goes through Access's sign-in, where another account can be chosen; `returnTo` asks for that visit to
 * follow straight after signing out.
 */
export const SIGN_OUT_PATH = "/cdn-cgi/access/logout";

/**
 * The screen shown in place of every page while the account is refused (src/state/denial.ts): the refusal,
 * Try again (a fresh check with the server, which clears the refusal in every tab if the account is allowed
 * again) and Use another account (signs out of Access and back in).
 */
export function Denied({ lang }: { lang: Lang }) {
  const t = strings(lang);
  useDocumentLang(lang);
  const [checking, setChecking] = useState(false);
  const check = () => {
    setChecking(true);
    void getDenial()
      .probe()
      .finally(() => {
        setChecking(false);
      });
  };
  return (
    <LibraryContext value="error">
      <Frame>
        <div className={styles.denied} role="alert">
          {/* Downloads exist only in the Android app, so only it mentions them. */}
          <p>{downloadsEnabled() ? t.denied : t.deniedWeb}</p>
          <div className={styles.actions}>
            <button type="button" className="pill-button" disabled={checking} onClick={check}>
              {checking ? t.checkingAccess : t.retry}
            </button>
            <button
              type="button"
              className="pill-button"
              onClick={() => {
                location.assign(`${SIGN_OUT_PATH}?returnTo=${encodeURIComponent(`${location.origin}/`)}`);
              }}
            >
              {t.useAnotherAccount}
            </button>
          </div>
        </div>
      </Frame>
    </LibraryContext>
  );
}
