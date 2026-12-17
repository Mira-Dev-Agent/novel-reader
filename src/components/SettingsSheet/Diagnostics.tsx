import { useRef, useState } from "react";
import { clearDiagnostics, diagnosticLog } from "@/src/lib/diagnostics.ts";
import type { Strings } from "@/src/lib/i18n.ts";
import styles from "@/src/components/SettingsSheet/SettingsSheet.module.css";

/** Take a snapshot on expansion so new events never interrupt text selection. */
export function Diagnostics({ t }: { t: Strings }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [log, setLog] = useState("");
  const [status, setStatus] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(log);
      setStatus(t.logCopied);
    } catch {
      // WebViews can deny clipboard access. Leave the full log selected for native Copy.
      field.current?.focus();
      field.current?.select();
      setStatus(t.copySelection);
    }
  };
  return (
    <details
      className={styles.row}
      onToggle={(event) => {
        if (event.currentTarget.open) {
          setLog(diagnosticLog());
          setStatus("");
        }
      }}
    >
      <summary>{t.diagnostics}</summary>
      <textarea ref={field} aria-label={t.diagnostics} className={styles.log} readOnly rows={6} value={log} />
      <div className={styles.appLine}>
        <button
          type="button"
          className={styles.appButton}
          disabled={!log}
          onClick={() => {
            void copy();
          }}
        >
          {t.copyLog}
        </button>
        <button
          type="button"
          className={styles.appButton}
          onClick={() => {
            clearDiagnostics();
            setLog("");
            setStatus("");
          }}
        >
          {t.clearLog}
        </button>
      </div>
      <span aria-live="polite">{status}</span>
    </details>
  );
}
