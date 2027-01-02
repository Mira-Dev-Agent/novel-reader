import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { cx } from "@/src/lib/cx.ts";
import { APP_NAME, strings } from "@/src/lib/i18n.ts";
import { originalOf } from "@/src/lib/original.ts";
import { Link, usePath } from "@/src/lib/router.tsx";
import { useInterfaceLang, useOriginal } from "@/src/state/original.ts";
import { store, useView } from "@/src/state/store.ts";
import { IconButton } from "@/src/components/IconButton/IconButton.tsx";
import { ICONS } from "@/src/components/IconButton/icons.tsx";
import { useSessionExpired } from "@/src/components/SessionNotice/SessionNotice.tsx";
import { SettingsSheet } from "@/src/components/SettingsSheet/SettingsSheet.tsx";
import { SiteMenu } from "@/src/components/SiteMenu/SiteMenu.tsx";

import styles from "@/src/components/TopBar/TopBar.module.css";

type Title = LibraryEntry["title"];

/**
 * The top bar on every page, above the scrolling content: the site menu button, the app name (a link to the library)
 * and page title, the language switch and the settings button. While the sign-in has expired the menu button
 * carries a dot, and the menu offers Sign in again (SessionNotice). On chapter pages the novel's titles follow below, one per line.
 *
 * `menu` is page-specific content added to the site menu below its Home and Library links; `actions` are
 * page-specific controls placed before the settings button.
 */
export function TopBar({
  title,
  menu,
  novel,
  onLang,
  actions,
}: {
  /** The page title; an element when parts of it need their own language tag. */
  title: ReactNode;
  menu?: ReactNode;
  actions?: ReactNode;
  novel?: Title;
  onLang?: (lang: Lang) => void;
}) {
  const { settings } = useView();
  const lang = settings.lang;
  const t = strings(useInterfaceLang());
  const original = originalOf({ original: useOriginal() });
  const names = t.languageNames;
  const [current, other] = lang === "en" ? [names.en, names[original.tag]] : [names[original.tag], names.en];
  const [sheetOpen, setSheetOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const path = usePath();
  // The menu is open only on the address it was opened at, so following a link (or Back/Forward) closes
  // it and it never stays open over the new page.
  const [menuOpenAt, setMenuOpenAt] = useState<string | null>(null);
  const menuOpen = menuOpenAt === path;
  const menuId = useId();
  const expired = useSessionExpired();

  // Returns focus to the menu button when the menu is dismissed, so keyboard users stay in place.
  const closeMenu = useCallback(() => {
    setMenuOpenAt(null);
    menuButton.current?.focus();
  }, []);
  const setLang =
    onLang ??
    ((next: Lang) => {
      store.setSettings({ lang: next });
    });
  return (
    <>
      <header className={styles.bar}>
        <IconButton
          ref={menuButton}
          icon={ICONS.menu}
          label={expired ? t.menuSignedOut : t.menu}
          {...(expired ? { className: styles.marked } : {})}
          expanded={menuOpen}
          controls={menuId}
          popup="dialog"
          onClick={() => {
            setMenuOpenAt(path);
          }}
        />
        <div className={cx(styles.heading, novel && styles.withNovel)}>
          {/* The library page's own title is the app name, so it isn't repeated there. */}
          {title !== APP_NAME && (
            <>
              <Link className={styles.brand} href="/">
                {APP_NAME}
              </Link>
              <span className={styles.sep} aria-hidden="true">
                /
              </span>
            </>
          )}
          <div className={styles.chapter}>{title}</div>
        </div>
        {/* One button for both languages: any tap switches to the other one, so the control is a toggle whose
            accessible name carries the current language. The two labels inside are for sighted users only. */}
        <button
          type="button"
          className={styles.lang}
          aria-label={t.languageToggle(current, other)}
          onClick={() => {
            setLang(lang === "en" ? "ja" : "en");
          }}
        >
          {(["en", "ja"] as const).map((code) => (
            <span
              key={code}
              lang={code === "en" ? "en" : original.tag}
              aria-hidden="true"
              className={lang === code ? styles.active : undefined}
            >
              {code === "en" ? "EN" : original.name}
            </span>
          ))}
        </button>
        {actions}
        <IconButton
          ref={settingsButton}
          icon={ICONS.type}
          label={t.settings}
          expanded={sheetOpen}
          onClick={() => {
            setSheetOpen((open) => !open);
          }}
        />
        {novel && (
          <div className={styles.novel}>
            {lang === "ja" ? (
              <>
                <span>
                  <span className={cx(styles.txt, styles.ja)} lang={original.tag}>
                    {novel.ja}
                  </span>
                </span>
                <span>
                  <span className="tag">EN</span>
                  <span className={styles.txt}>{novel.en}</span>
                </span>
              </>
            ) : (
              <>
                <span>
                  <span className={styles.txt}>{novel.en}</span>
                </span>
                {novel.romaji && (
                  <span>
                    <span className="tag">{original.romanisation}</span>
                    <span className={cx(styles.txt, styles.romaji)}>{novel.romaji}</span>
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </header>
      {/* Outside the bar: its backdrop filter would make the bar the containing block of these fixed panels. */}
      <SiteMenu id={menuId} open={menuOpen} onClose={closeMenu}>
        {menu}
      </SiteMenu>
      <SettingsSheet
        open={sheetOpen}
        toggle={settingsButton}
        onClose={() => {
          setSheetOpen(false);
        }}
      />
    </>
  );
}
