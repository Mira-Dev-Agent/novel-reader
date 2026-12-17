import { useRef, useState } from "react";
import { clearDiagnostics, exportLog, snapshot } from "@/src/lib/diagnostics.ts";
import { formatBytes, type Strings } from "@/src/lib/i18n.ts";
import styles from "@/src/components/SettingsSheet/SettingsSheet.module.css";

/** Take a snapshot on expansion so new events never interrupt text selection. */
export function Diagnostics({ t }: { t: Strings }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [log, setLog] = useState<ReturnType<typeof snapshot>>();
  const [filtered, setFiltered] = useState(false);
  const [status, setStatus] = useState("");
  const [selection, setSelection] = useState("");
  const copy = async () => {
    if (!log) return;
    const text = exportLog(log.all);
    try {
      await navigator.clipboard.writeText(text);
      setStatus(t.logCopied);
    } catch {
      // WebViews can deny clipboard access. Leave the full log selected for native Copy.
      setSelection(text);
      setFiltered(false);
      requestAnimationFrame(() => {
        field.current?.focus();
        field.current?.select();
      });
      setStatus(t.copySelection);
    }
  };
  return (
    <details
      className={styles.row}
      onToggle={(event) => {
        if (event.currentTarget.open) {
          setSelection("");
          setLog(snapshot());
          setStatus("");
        }
      }}
    >
      <summary>{t.diagnostics}</summary>
      <div className={styles.appLine}>
        {([false, true] as const).map((value) => (
          <button
            type="button"
            key={String(value)}
            className={styles.appButton}
            aria-pressed={filtered === value}
            onClick={() => {
              setSelection("");
              setFiltered(value);
            }}
          >
            {value ? t.logProblems : t.logAll}
          </button>
        ))}
      </div>
      <p>{t.logStats(log?.count ?? 0, formatBytes(log?.bytes ?? 0))}</p>
      <textarea
        ref={field}
        aria-label={t.diagnostics}
        className={styles.log}
        readOnly
        rows={6}
        value={selection || ((filtered ? log?.problems : log?.all) ?? "")}
      />
      <div className={styles.appLine}>
        <button
          type="button"
          className={styles.appButton}
          disabled={!log?.count}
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
            setSelection("");
            setLog(snapshot());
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

/** Keep a selectable copy on the error page when clipboard access is denied. */
export function CopyDiagnostics({ t }: { t: Strings }) {
  const [fallback, setFallback] = useState("");
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const text = exportLog();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setFallback("");
    } catch {
      setCopied(false);
      setFallback(text);
    }
  };
  return (
    <>
      <button type="button" className={styles.appButton} onClick={() => void copy()}>
        {copied ? t.logCopied : t.copyDiagnostics}
      </button>
      {fallback && (
        <label>
          {t.copySelection}
          <textarea
            readOnly
            className={styles.log}
            value={fallback}
            onFocus={(event) => {
              event.currentTarget.select();
            }}
          />
        </label>
      )}
    </>
  );
}
