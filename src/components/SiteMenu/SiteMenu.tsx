import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";
import { cx } from "@/src/lib/cx.ts";
import { strings } from "@/src/lib/i18n.ts";
import { DOWNLOADS_PATH, Link, parseRoute, usePath } from "@/src/lib/router.tsx";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { Contain } from "@/src/components/Contain/Contain.tsx";
import { entryKey } from "@/src/lib/safe.ts";
import { useLibrary } from "@/src/state/library.ts";
import { originalTag } from "@/src/lib/original.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import { useView } from "@/src/state/store.ts";
import { IconButton } from "@/src/components/IconButton/IconButton.tsx";
import { ICONS, Icon } from "@/src/components/IconButton/icons.tsx";
import { SessionNotice, useSessionExpired } from "@/src/components/SessionNotice/SessionNotice.tsx";
import { LoadingStatus } from "@/src/components/Spinner/LoadingStatus.tsx";
import styles from "@/src/components/SiteMenu/SiteMenu.module.css";

/**
 * The site menu: a drawer from the left with Home, a Library submenu (one link per novel) and Downloads, followed by
 * any page-specific `children` (a chapter page puts the novel's chapter list there). While the sign-in has expired,
 * the message and Sign in again come first (SessionNotice).
 *
 * While open the drawer is a modal dialog: it takes focus, scrolls the current page's entry into view,
 * keeps Tab within itself, and closes on Escape, a press on the scrim, or a chosen link (including a link
 * to the page already shown, which doesn't navigate). While closed it stays mounted, so its scroll
 * position survives, and is `inert`, so its links are out of the tab order and hidden from screen readers.
 */
export function SiteMenu({
  id,
  open,
  onClose,
  children,
}: {
  id: string;
  open: boolean;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { settings } = useView();
  const lang = settings.lang;
  const t = strings(useInterfaceLang());
  const library = useLibrary();
  const path = usePath();
  // The parsed route, so variants the router accepts (such as a trailing slash) mark the same page.
  const page = parseRoute(path).page;
  // The Library submenu starts expanded unless the page adds its own list below, which then gets the room.
  const [libraryOpen, setLibraryOpen] = useState(children === undefined);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const libraryId = useId();

  // On opening: focus moves into the drawer, and the last entry marked current (the open chapter on a
  // chapter page, otherwise the current novel or Home) is scrolled into view (see `place`).
  const expired = useSessionExpired();
  // While the sign-in has expired the drawer opens at its top, where the sign-in block is, instead of at the
  // current entry, which in a long chapter list would scroll the block out of view. Read at opening time only.
  const place = useEffectEvent(() => {
    if (expired) {
      if (drawerRef.current) drawerRef.current.scrollTop = 0;
      return;
    }
    const currents = drawerRef.current?.querySelectorAll('[aria-current="page"]');
    currents?.[currents.length - 1]?.scrollIntoView({ block: "nearest" });
  });
  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    place();
  }, [open]);

  // A quiet renewal removes the sign-in block while the drawer may be open; if its button had focus, focus would
  // fall to the page body behind the modal, so it moves to the close button instead.
  useEffect(() => {
    if (expired || !open) return;
    if (document.activeElement === document.body || document.activeElement === null)
      closeRef.current?.focus();
  }, [expired, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab") wrapFocus(e);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <>
      <div className={cx(styles.scrim, open && styles.show)} onClick={onClose} aria-hidden="true" />
      <div
        ref={drawerRef}
        id={id}
        className={cx(styles.drawer, open && styles.open)}
        role="dialog"
        aria-modal="true"
        aria-label={t.menu}
        inert={!open}
        // Any chosen link closes the menu; links to another page would also close it by navigating.
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest("a")) onClose();
        }}
      >
        <nav aria-label={t.siteLinks}>
          <IconButton
            ref={closeRef}
            className={styles.close}
            icon={ICONS.close}
            label={t.closeMenu}
            onClick={onClose}
          />
          <SessionNotice />
          <ul className={styles.nav}>
            <li>
              {/* Outside the Android app `/downloads` shows the library, so Home is the current page there too. */}
              <Link
                className={styles.item}
                href="/"
                aria-current={
                  page === "library" || (page === "downloads" && !downloadsEnabled()) ? "page" : undefined
                }
              >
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
                {typeof library === "object" ? (
                  library.novels.map((novel, index) => (
                    // A library entry that breaks the format leaves out only its own menu item.
                    <Contain key={entryKey(novel, index)} area="menu-entry" fallback={null}>
                      <MenuNovel novel={novel} path={path} lang={lang} />
                    </Contain>
                  ))
                ) : (
                  <li className={styles.note}>
                    {library === "error" ? (
                      t.libraryUnavailable
                    ) : (
                      // A status inside the item, so the list keeps its list item; announced once the drawer and submenu are open.
                      <LoadingStatus label={t.loading} active={open && libraryOpen} />
                    )}
                  </li>
                )}
              </ul>
            </li>
            {/* Downloads are only offered inside the Android app (offline/enabled.ts). */}
            {downloadsEnabled() && (
              <li>
                <Link
                  className={styles.item}
                  href={DOWNLOADS_PATH}
                  aria-current={page === "downloads" ? "page" : undefined}
                >
                  <Icon d={ICONS.download} />
                  {t.downloads}
                </Link>
              </li>
            )}
          </ul>
        </nav>
        {children}
      </div>
    </>
  );

  // Keeps Tab and Shift+Tab inside the open drawer, wrapping between its first and last controls.
  function wrapFocus(e: KeyboardEvent) {
    const focusable = drawerRef.current?.querySelectorAll<HTMLElement>("a[href], button:not([disabled])");
    const visible = [...(focusable ?? [])].filter((el) => !el.closest("[hidden]"));
    const first = visible[0];
    const last = visible[visible.length - 1];
    if (!first || !last) return;
    const inside = drawerRef.current?.contains(document.activeElement) ?? false;
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  }
}

/** One novel in the menu's Library list. */
function MenuNovel({ novel, path, lang }: { novel: LibraryEntry; path: string; lang: Lang }) {
  const href = `/${novel.slug}`;
  // The novel counts as current on its contents page and on each of its chapters.
  const here = path === href || path.startsWith(`${href}/`);
  return (
    <li>
      <Link
        className={styles.item}
        href={href}
        aria-current={here ? "page" : undefined}
        lang={lang === "ja" ? originalTag(novel) : undefined}
      >
        {lang === "ja" ? novel.title.ja : novel.title.en}
      </Link>
    </li>
  );
}
