import { useEffect, useRef } from "react";
import type { Lang, NovelManifest } from "../../../shared/schema.ts";
import { IconButton } from "../../components/IconButton/IconButton.tsx";
import { ICONS } from "../../components/IconButton/icons.tsx";
import { chapterNumber, chapterTitle, strings } from "../../lib/i18n.ts";
import { Link } from "../../lib/router.tsx";
import { useView } from "../../state/store.ts";
import { useDrawerLayout } from "./useDrawerLayout.ts";

/** The contents sidebar: library and contents-page links, the novel's titles and the chapter list. */
export function Toc({
  novel,
  id,
  lang,
  open,
  onClose,
}: {
  novel: NovelManifest;
  id: string;
  lang: Lang;
  open: boolean;
  onClose: () => void;
}) {
  const t = strings(lang);
  const marks = useView().read[novel.slug] ?? {};
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;
  const currentRef = useRef<HTMLAnchorElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawer = useDrawerLayout();

  // Moves focus into the drawer when it opens.
  useEffect(() => {
    if (open && drawer) closeRef.current?.focus();
  }, [open, drawer]);

  // Keeps the open chapter in view in the list.
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest" });
  }, [id, open]);

  return (
    // A closed drawer is off screen; `inert` keeps its links out of the tab order and away from screen readers.
    <nav className={open ? "toc open" : "toc"} aria-label={t.contents} inert={drawer && !open}>
      <IconButton
        ref={closeRef}
        className="toc-close"
        icon={ICONS.close}
        label={t.closeContents}
        onClick={onClose}
      />
      <div className="toc-head">
        <div className="toc-links">
          <Link href="/" onClick={onClose}>
            ← {t.library}
          </Link>
        </div>
        {lang === "ja" ? (
          <>
            <div className="novel-main ja" lang="ja">
              {novel.title.ja}
            </div>
            <div className="alt">
              <span className="tag">EN</span>
              <span>{novel.title.en}</span>
            </div>
          </>
        ) : (
          <>
            <div className="novel-main">{novel.title.en}</div>
            {novel.title.romaji && (
              <div className="alt">
                <span className="tag">Rōmaji</span>
                <span className="romaji">{novel.title.romaji}</span>
              </div>
            )}
            <div className="alt">
              <span className="tag">日本語</span>
              <span className="ja" lang="ja">
                {novel.title.ja}
              </span>
            </div>
          </>
        )}
        <div className="meta">{t.translated(done, novel.chapters.length)}</div>
        <Link className="toc-contents" href={`/${novel.slug}`} onClick={onClose}>
          {t.contentsPage} →
        </Link>
      </div>
      <ol>
        {novel.chapters.map((chapter) => {
          const current = chapter.id === id;
          const className = current ? "current" : chapter.langs.includes(lang) ? undefined : "pending";
          return (
            <li key={chapter.id}>
              <Link
                href={`/${novel.slug}/chapters/${chapter.id}`}
                className={className}
                aria-current={current ? "page" : undefined}
                ref={current ? currentRef : undefined}
                onClick={onClose}
              >
                <span className="n">{chapterNumber(chapter, lang)}</span>
                <span>{chapterTitle(chapter, lang)}</span>
                {marks[chapter.id] === "read" && (
                  <span className="read" aria-label={t.readTick} role="img">
                    ✓
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
