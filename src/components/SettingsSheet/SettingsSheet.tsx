import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { FONTS, LEADINGS, THEMES } from "@/shared/sync.ts";
import { cx } from "@/src/lib/cx.ts";
import { strings } from "@/src/lib/i18n.ts";
import { APP_VERSION } from "@/src/lib/version.ts";
import { claimSettingsSheetOpen } from "@/src/state/settingsSheet.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import { store, useView } from "@/src/state/store.ts";
import { Segmented } from "@/src/components/Segmented/Segmented.tsx";
import { Diagnostics } from "@/src/components/SettingsSheet/Diagnostics.tsx";
import { AppRow } from "@/src/components/SettingsSheet/AppRow.tsx";
import styles from "@/src/components/SettingsSheet/SettingsSheet.module.css";

/**
 * Reading settings, a bottom sheet on phones and a popover under the bar on wider screens, plus the Android
 * app download and update check (AppRow).
 */
export function SettingsSheet({
  open,
  toggle,
  onClose,
}: {
  open: boolean;
  toggle: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const { settings } = useView();
  const t = strings(useInterfaceLang());
  const ref = useRef<HTMLDivElement>(null);

  // Publishes the open state so the Android app update notices show inside the sheet while it covers them.
  // A layout effect, so the notices move in the same paint as the sheet opens or closes, never showing in
  // both places or neither.
  useLayoutEffect(() => {
    if (!open) return;
    return claimSettingsSheetOpen();
  }, [open]);

  // Closes on Escape or a press outside the sheet (the settings button toggles it itself).
  useEffect(() => {
    if (!open) return;
    // Escape returns focus to the settings button, since focus inside the sheet is lost once it turns inert.
    // A press outside leaves focus wherever that press put it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      onClose();
      toggle.current?.focus();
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
      className={cx(styles.sheet, open && styles.open)}
      role="dialog"
      aria-label={t.settings}
      aria-hidden={!open}
      inert={!open}
    >
      <h2>{t.settings}</h2>
      <div className={styles.row}>
        <span className={styles.rowLabel}>{t.theme}</span>
        <Segmented
          options={THEMES}
          value={settings.theme}
          label={(o) => t.themes[o]}
          onPick={(theme) => {
            store.setSettings({ theme });
          }}
        />
      </div>
      <div className={styles.row}>
        <span className={styles.rowLabel}>{t.typeface}</span>
        <Segmented
          options={FONTS}
          value={settings.font}
          label={(o) => t.fonts[o]}
          onPick={(font) => {
            store.setSettings({ font });
          }}
        />
      </div>
      <div className={styles.row}>
        <label className={styles.rowLabel} htmlFor="text-size">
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
      <div className={styles.row}>
        <span className={styles.rowLabel}>{t.lineSpacing}</span>
        <Segmented
          options={LEADINGS}
          value={settings.leading}
          label={(o) => (o === "2" ? "2.0" : o)}
          onPick={(leading) => {
            store.setSettings({ leading });
          }}
        />
      </div>
      <AppRow open={open} t={t} />
      {open && <Diagnostics t={t} />}
      <p className={styles.version}>{t.version(APP_VERSION)}</p>
    </div>
  );
}
