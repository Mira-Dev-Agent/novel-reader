/**
 * An error boundary around one area of the app. Content files are read as published (shared/content.ts), so a
 * file that breaks the format can make the component showing it throw. The boundary keeps that failure inside
 * its area: the area shows `fallback` (nothing when it is null) and the rest of the app keeps working. The
 * failure is written to the diagnostics log with the area's name.
 *
 * `resetKey` names what the area shows, such as the path: when it changes the area renders again, so moving to
 * another page or chapter isn't stuck on an earlier failure. A `fallback` function gets a `retry` that runs
 * `onRetry` (which forgets the session's copies of the files the area showed, so they are fetched again) and then
 * renders the area afresh.
 */
import { Component, type ReactNode } from "react";
import type { Lang } from "@/shared/schema.ts";
import { errorName, log } from "@/src/lib/diagnostics.ts";
import { strings } from "@/src/lib/i18n.ts";
import styles from "@/src/components/Status/Status.module.css";

interface Props {
  /** A fixed name for the log, such as "library-card". */
  area: string;
  fallback: ReactNode | ((retry: () => void) => ReactNode);
  resetKey?: unknown;
  onRetry?: () => void;
  children: ReactNode;
}

interface State {
  failed: boolean;
  resetKey: unknown;
}

export class Contain extends Component<Props, State> {
  override state: State = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  override componentDidCatch(error: unknown): void {
    log("render", "area failed", { area: this.props.area, error: errorName(error) }, "error");
  }

  private readonly retry = (): void => {
    this.props.onRetry?.();
    this.setState({ failed: false });
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === "function" ? fallback(this.retry) : fallback;
  }
}

/** The fallback for an area that is a page's main content: a short message in the page's place, and Try again. */
export function CantShow({ lang, retry }: { lang: Lang; retry?: () => void }) {
  const t = strings(lang);
  return (
    <div className={styles.status} role="alert">
      <p>{t.cantShow}</p>
      {retry && (
        <button type="button" className="pill-button" onClick={retry}>
          {t.retry}
        </button>
      )}
    </div>
  );
}
