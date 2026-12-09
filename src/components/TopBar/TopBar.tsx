import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { cx } from "@/src/lib/cx.ts";
import { strings } from "@/src/lib/i18n.ts";
import { Link, usePath } from "@/src/lib/router.tsx";
import { store, useView } from "@/src/state/store.ts";
import { IconButton } from "@/src/components/IconButton/IconButton.tsx";
import { ICONS, Icon } from "@/src/components/IconButton/icons.tsx";
import iconButton from "@/src/components/IconButton/IconButton.module.css";
import { SettingsSheet } from "@/src/components/SettingsSheet/SettingsSheet.tsx";
import { SiteMenu } from "@/src/components/SiteMenu/SiteMenu.tsx";

import styles from "@/src/components/TopBar/TopBar.module.css";

type Title = LibraryEntry["title"];

/**
 * The sticky top bar on every page: the site menu button, a home link, the page title, the language switch
 * and the settings button. On chapter pages a second row shows the novel's titles.
 *
 * `menu` is page-specific content added to the site menu below its Home and Library links.
 */
export function TopBar({
  title,
  menu,
  novel,
  onLang,
}: {
  title: string;
  menu?: ReactNode;
  novel?: Title;
  onLang?: (lang: Lang) => void;
}) {
  const { settings } = useView();
  const lang = settings.lang;
  const t = strings(lang);
  const [sheetOpen, setSheetOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const path = usePath();
  // The menu is open only on the address it was opened at, so following a link (or Back/Forward) closes
  // it and it never stays open over the new page.
  const [menuOpenAt, setMenuOpenAt] = useState<string | null>(null);
  const menuOpen = menuOpenAt === path;
  const menuId = useId();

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
          label={t.menu}
          expanded={menuOpen}
          controls={menuId}
          onClick={() => {
            setMenuOpenAt(path);
          }}
        />
        <Link className={iconButton.iconBtn} href="/" aria-label={t.home}>
          <Icon d={ICONS.home} />
        </Link>
        <div className={styles.chapter}>{title}</div>
        <div className={styles.lang} role="group" aria-label={t.language}>
          {(["en", "ja"] as const).map((code) => (
            <button
              type="button"
              key={code}
              lang={code}
              aria-pressed={lang === code}
              onClick={() => {
                if (lang !== code) setLang(code);
              }}
            >
              {code === "en" ? "EN" : "日本語"}
            </button>
          ))}
        </div>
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
                  <span className={cx(styles.txt, styles.ja)} lang="ja">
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
                    <span className="tag">Rōmaji</span>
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
