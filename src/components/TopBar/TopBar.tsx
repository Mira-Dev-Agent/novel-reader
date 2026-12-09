import { useRef, useState, type Ref } from "react";
import type { Lang, LibraryEntry } from "../../../shared/schema.ts";
import { strings } from "../../lib/i18n.ts";
import { Link } from "../../lib/router.tsx";
import { store, useView } from "../../state/store.ts";
import { IconButton } from "../IconButton/IconButton.tsx";
import { ICONS, Icon } from "../IconButton/icons.tsx";
import { SettingsSheet } from "../SettingsSheet/SettingsSheet.tsx";

type Title = LibraryEntry["title"];

/**
 * The sticky top bar: optional library and contents buttons, the page title, the language switch and the
 * settings button. On chapter pages a second row shows the novel's titles.
 */
export function TopBar({
  title,
  home,
  onToc,
  tocButtonRef,
  novel,
  onLang,
}: {
  title: string;
  home?: boolean;
  onToc?: () => void;
  tocButtonRef?: Ref<HTMLButtonElement>;
  novel?: Title;
  onLang?: (lang: Lang) => void;
}) {
  const { settings } = useView();
  const lang = settings.lang;
  const t = strings(lang);
  const [sheetOpen, setSheetOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const setLang =
    onLang ??
    ((next: Lang) => {
      store.setSettings({ lang: next });
    });
  return (
    <>
      <header className="bar">
        {home && (
          <Link className="icon-btn" href="/" aria-label={t.library}>
            <Icon d={ICONS.home} />
          </Link>
        )}
        {onToc && (
          <IconButton
            ref={tocButtonRef}
            className="toc-btn"
            icon={ICONS.menu}
            label={t.openContents}
            onClick={onToc}
          />
        )}
        <div className="chapter">{title}</div>
        <div className="lang" role="group" aria-label={t.language}>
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
          <div className="novel">
            {lang === "ja" ? (
              <>
                <span>
                  <span className="txt ja" lang="ja">
                    {novel.ja}
                  </span>
                </span>
                <span>
                  <span className="tag">EN</span>
                  <span className="txt">{novel.en}</span>
                </span>
              </>
            ) : (
              <>
                <span>
                  <span className="txt">{novel.en}</span>
                </span>
                {novel.romaji && (
                  <span>
                    <span className="tag">Rōmaji</span>
                    <span className="txt romaji">{novel.romaji}</span>
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </header>
      {/* Outside the bar: its backdrop filter would make the bar the sheet's containing block. */}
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
