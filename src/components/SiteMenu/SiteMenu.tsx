import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cx } from "@/src/lib/cx.ts";
import { strings } from "@/src/lib/i18n.ts";
import { Link, usePath } from "@/src/lib/router.tsx";
import { useLibrary } from "@/src/state/library.ts";
import { useView } from "@/src/state/store.ts";
import { IconButton } from "@/src/components/IconButton/IconButton.tsx";
import { ICONS, Icon } from "@/src/components/IconButton/icons.tsx";
import styles from "@/src/components/SiteMenu/SiteMenu.module.css";

/**
 * The site menu: a drawer from the left with Home and a Library submenu (one link per novel), followed by
 * any page-specific `children` (a chapter page puts the novel's chapter list there).
 *
 * The drawer stays mounted while closed so its scroll position survives, and is `inert` then so its links
 * are out of the tab order and hidden from screen readers. While open it takes focus, and Escape or a
 * press on the scrim closes it.
 */
export function SiteMenu({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { settings } = useView();
  const lang = settings.lang;
  const t = strings(lang);
  const library = useLibrary();
  const path = usePath();
  // The Library submenu starts expanded unless the page adds its own list below, which then gets the room.
  const [libraryOpen, setLibraryOpen] = useState(children === undefined);
  const closeRef = useRef<HTMLButtonElement>(null);
  const libraryId = useId();

  // Moves focus into the drawer when it opens.
  useEffect(() => {
    if (open) closeRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <>
      <div className={cx(styles.scrim, open && styles.show)} onClick={onClose} aria-hidden="true" />
      <nav className={cx(styles.drawer, open && styles.open)} aria-label={t.menu} inert={!open}>
        <IconButton
          ref={closeRef}
          className={styles.close}
          icon={ICONS.close}
          label={t.closeMenu}
          onClick={onClose}
        />
        <ul className={styles.nav}>
          <li>
            <Link className={styles.item} href="/" aria-current={path === "/" ? "page" : undefined}>
              <Icon d={ICONS.home} />
              {t.home}
            </Link>
          </li>
          <li>
            <button
              type="button"
              className={styles.item}
              aria-expanded={libraryOpen}
              aria-controls={libraryId}
              onClick={() => {
                setLibraryOpen((o) => !o);
              }}
            >
              <Icon d={ICONS.book} />
              {t.library}
              <span className={cx(styles.chevron, libraryOpen && styles.turned)}>
                <Icon d={ICONS.chevron} />
              </span>
            </button>
            <ul id={libraryId} className={styles.sub} hidden={!libraryOpen}>
              {library ? (
                library.novels.map((novel) => {
                  const href = `/${novel.slug}`;
                  // The novel counts as current on its contents page and on each of its chapters.
                  const here = path === href || path.startsWith(`${href}/`);
                  return (
                    <li key={novel.slug}>
                      <Link className={styles.item} href={href} aria-current={here ? "page" : undefined}>
                        {lang === "ja" ? novel.title.ja : novel.title.en}
                      </Link>
                    </li>
                  );
                })
              ) : (
                <li className={styles.note}>{t.loading}</li>
              )}
            </ul>
          </li>
        </ul>
        {children}
      </nav>
    </>
  );
}
