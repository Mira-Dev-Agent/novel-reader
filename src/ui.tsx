/** Pieces shared by the pages: top bar, settings sheet, covers, title blocks and load states. */
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import type { Lang, LibraryEntry } from "../shared/schema.ts";
import { FONTS, LEADINGS, THEMES } from "../shared/sync.ts";
import { coverUrl, type ContentError } from "./content.ts";
import { strings } from "./i18n.ts";
import { Link } from "./router.tsx";
import { store, useView } from "./store.ts";
import { APP_VERSION } from "./version.ts";

type Title = LibraryEntry["title"];

const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={d} />
  </svg>
);
export const ICONS = {
  home: "M4 11 12 4l8 7M6 10v10h12V10",
  menu: "M4 6h16M4 12h16M4 18h10",
  close: "M6 6l12 12M18 6 6 18",
  type: "M4 19 9 5l5 14M6 14h6M15 19l3-8 3 8M16 17h4",
};

export function IconButton({
  icon,
  label,
  onClick,
  className,
  ref,
  expanded,
}: {
  icon: string;
  label: string;
  onClick: () => void;
  className?: string;
  ref?: Ref<HTMLButtonElement> | undefined;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      ref={ref}
      className={className ? `icon-btn ${className}` : "icon-btn"}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onClick}
    >
      <Icon d={icon} />
    </button>
  );
}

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

function Segmented<T extends string>({
  options,
  value,
  label,
  onPick,
}: {
  options: readonly T[];
  value: T;
  label: (option: T) => string;
  onPick: (option: T) => void;
}) {
  return (
    <div className="seg">
      {options.map((option) => (
        <button
          type="button"
          key={option}
          aria-pressed={option === value}
          onClick={() => {
            onPick(option);
          }}
        >
          {label(option)}
        </button>
      ))}
    </div>
  );
}

/** Reading settings: a bottom sheet on phones and a popover under the bar on wider screens. */
function SettingsSheet({
  open,
  toggle,
  onClose,
}: {
  open: boolean;
  toggle: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const { settings } = useView();
  const t = strings(settings.lang);
  const ref = useRef<HTMLDivElement>(null);

  // Closes on Escape or a press outside the sheet (the settings button toggles it itself).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target && !ref.current?.contains(target) && !toggle.current?.contains(target)) onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open, onClose, toggle]);

  return (
    <div
      ref={ref}
      className={open ? "sheet open" : "sheet"}
      role="dialog"
      aria-label={t.settings}
      aria-hidden={!open}
      inert={!open}
    >
      <h2>{t.settings}</h2>
      <div className="row">
        <span className="row-label">{t.theme}</span>
        <Segmented
          options={THEMES}
          value={settings.theme}
          label={(o) => t.themes[o]}
          onPick={(theme) => {
            store.setSettings({ theme });
          }}
        />
      </div>
      <div className="row">
        <span className="row-label">{t.typeface}</span>
        <Segmented
          options={FONTS}
          value={settings.font}
          label={(o) => t.fonts[o]}
          onPick={(font) => {
            store.setSettings({ font });
          }}
        />
      </div>
      <div className="row">
        <label className="row-label" htmlFor="text-size">
          {t.textSize} <span>{settings.size}px</span>
        </label>
        <input
          id="text-size"
          type="range"
          min={14}
          max={26}
          step={1}
          value={settings.size}
          onChange={(e) => {
            store.setSettings({ size: Number(e.target.value) });
          }}
        />
      </div>
      <div className="row">
        <span className="row-label">{t.lineSpacing}</span>
        <Segmented
          options={LEADINGS}
          value={settings.leading}
          label={(o) => (o === "2" ? "2.0" : o)}
          onPick={(leading) => {
            store.setSettings({ leading });
          }}
        />
      </div>
      <p className="version">{t.version(APP_VERSION)}</p>
    </div>
  );
}

/**
 * A cover image, or a generated cover (a gradient in the novel's colours with its Japanese title) when the
 * novel has no artwork or the image fails to load.
 */
export function Cover({
  slug,
  cover,
  colors,
  titleJa,
  alt = "",
  lazy,
}: {
  slug: string;
  cover: string | undefined;
  colors: readonly [string, string] | undefined;
  titleJa: string;
  alt?: string;
  lazy?: boolean;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = cover ? coverUrl(slug, cover) : null;
  if (src && failed !== src)
    return (
      <div className="cover">
        <img
          src={src}
          alt={alt}
          loading={lazy ? "lazy" : undefined}
          onError={() => {
            setFailed(src);
          }}
        />
      </div>
    );
  const style = { "--c1": colors?.[0] ?? "#6b3b6e", "--c2": colors?.[1] ?? "#b5573b" } as CSSProperties;
  return (
    <div className="cover gen" style={style}>
      <span className="jt" lang="ja">
        {titleJa}
      </span>
    </div>
  );
}

/** The novel's title in the reading language, with its other forms on labelled lines below. */
export function Titles({ title, lang }: { title: Title; lang: Lang }) {
  if (lang === "ja")
    return (
      <>
        <div className="t-main ja" lang="ja">
          {title.ja}
        </div>
        <div className="alt">
          <span className="tag">EN</span>
          <span>{title.en}</span>
        </div>
      </>
    );
  return (
    <>
      <div className="t-main">{title.en}</div>
      {title.romaji && (
        <div className="alt">
          <span className="tag">Rōmaji</span>
          <span className="romaji">{title.romaji}</span>
        </div>
      )}
      <div className="alt">
        <span className="tag">日本語</span>
        <span className="ja" lang="ja">
          {title.ja}
        </span>
      </div>
    </>
  );
}

/** Loading and error states for a page or part of one. */
export function Status({
  error,
  retry,
  lang,
  children,
}: {
  error?: ContentError;
  retry?: () => void;
  lang: Lang;
  children?: ReactNode;
}) {
  const t = strings(lang);
  if (!error)
    return (
      <div className="status" role="status">
        {t.loading}
      </div>
    );
  return (
    <div className="status" role="alert">
      <p>{error.kind === "newer" ? t.newerFormat : t.loadError}</p>
      {error.kind === "newer" ? (
        <button
          type="button"
          onClick={() => {
            location.reload();
          }}
        >
          {t.retry}
        </button>
      ) : (
        retry && (
          <button type="button" onClick={retry}>
            {t.retry}
          </button>
        )
      )}
      {children}
    </div>
  );
}
