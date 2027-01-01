/**
 * An error boundary around one area of the app. Content files are read as published (shared/content.ts), so a
 * file that breaks the format can make the component showing it throw. The boundary keeps that failure inside
 * its area: the area shows `fallback` (nothing when it is null) and the rest of the app keeps working. The
 * failure is written to the diagnostics log with the area's name.
 *
 * `resetKey` names what the area shows, such as the path: when it changes the area renders again, so moving to
 * another page or chapter isn't stuck on an earlier failure.
 */
import { Component, type ReactNode } from "react";
import type { Lang } from "@/shared/schema.ts";
import { errorName, log } from "@/src/lib/diagnostics.ts";
import { strings } from "@/src/lib/i18n.ts";
import styles from "@/src/components/Status/Status.module.css";

interface Props {
  /** A fixed name for the log, such as "library card". */
  area: string;
  fallback: ReactNode;
  resetKey?: unknown;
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

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** The fallback for an area that is a page's main content: a short message in the page's place. */
export function CantShow({ lang }: { lang: Lang }) {
  return (
    <div className={styles.status} role="alert">
      <p>{strings(lang).cantShow}</p>
    </div>
  );
}
