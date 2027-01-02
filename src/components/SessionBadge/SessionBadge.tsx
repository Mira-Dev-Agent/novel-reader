import { strings } from "@/src/lib/i18n.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { useConnection } from "@/src/state/connection.ts";
import { signInAgain } from "@/src/state/session.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import { ActionMenu } from "@/src/components/ActionMenu/ActionMenu.tsx";
import { IconButton } from "@/src/components/IconButton/IconButton.tsx";
import { ICONS } from "@/src/components/IconButton/icons.tsx";
import styles from "@/src/components/SessionBadge/SessionBadge.module.css";

/**
 * The top bar's sign-in badge, shown only while the sign-in session has expired and couldn't be renewed quietly
 * (connection state `session`). It is an account button marked with a dot; pressing it opens a small popup that
 * says the sign-in expired and offers Sign in again, which reloads the page through the sign-in page
 * (signInAgain). Pages that can't load because of the expiry still show their own panel (Status).
 *
 * The live region stays mounted while the connection is fine, so the change to `session` is announced to
 * screen readers when it happens, as the old notice bar's status role did.
 */
export function SessionBadge() {
  const t = strings(useInterfaceLang());
  const expired = useConnection() === "session";
  // Only the Android app reads downloaded chapters, so only it is told they still work.
  const text = downloadsEnabled() ? t.sessionNotice : t.sessionNoticeWeb;
  return (
    <>
      <span className={styles.visuallyHidden} role="status">
        {expired ? text : ""}
      </span>
      {expired && (
        <ActionMenu
          label={t.signedOut}
          info={text}
          actions={[{ label: t.signInAgain, onSelect: signInAgain }]}
          trigger={({ open, toggle, ref, menuId }) => (
            <IconButton
              ref={ref}
              icon={ICONS.account}
              label={t.signedOut}
              expanded={open}
              controls={menuId}
              className={styles.badge}
              onClick={toggle}
            />
          )}
        />
      )}
    </>
  );
}
