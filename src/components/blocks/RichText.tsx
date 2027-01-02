/**
 * Inline runs as React elements. Content is only ever rendered as text and React elements, never as HTML,
 * and a link is only made for an absolute https URL (`safeHref`); any other target is shown as plain text.
 */
import { useContext, type ReactNode } from "react";
import type { Run } from "@/shared/schema.ts";
import { FirstAnchors, FootnoteContext } from "@/src/components/blocks/anchors.tsx";
import { strings } from "@/src/lib/i18n.ts";
import { safeHref } from "@/src/lib/safe.ts";
import styles from "@/src/components/blocks/blocks.module.css";
import tl from "@/src/components/blocks/tl.module.css";

function styled(
  node: ReactNode,
  run: { b?: true | undefined; i?: true | undefined; u?: true | undefined; s?: true | undefined },
): ReactNode {
  let out = node;
  // Struck-through text, such as sold-out items in an afterword's shop list.
  if (run.s) out = <s>{out}</s>;
  if (run.u) out = <u>{out}</u>;
  if (run.i) out = <i>{out}</i>;
  if (run.b) out = <b>{out}</b>;
  return out;
}

function RunView({ run }: { run: Run }) {
  const anchors = useContext(FirstAnchors);
  const footnotes = useContext(FootnoteContext);
  switch (run.k) {
    case "t":
      return styled(run.text, run);
    case "fn":
      // A marker whose footnote text is in the chapter opens it in the note tip (TlTip handles the click);
      // one without text stays a plain number.
      return (
        <sup className={styles.fn}>
          {footnotes.text.has(run.n) ? (
            <button
              type="button"
              className={styles.fnMarker}
              data-fn={run.n}
              id={anchors.has(run) ? `fnref-${String(run.n)}` : undefined}
              aria-label={strings(footnotes.lang).footnote(run.n)}
              // The label is interface text, inside an article tagged with the chapter's language.
              lang={footnotes.lang}
              aria-expanded={false}
            >
              {run.n}
            </button>
          ) : (
            run.n
          )}
        </sup>
      );
    case "a": {
      const href = safeHref(run.href);
      const text = run.i ? <i>{run.text}</i> : run.text;
      return href === undefined ? (
        <>{text}</>
      ) : (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {text}
        </a>
      );
    }
    case "tl":
      // Focusable so keyboard users can open the note tip; the number links to the compiled note.
      return (
        <span
          className={tl.tl}
          tabIndex={0}
          data-tl={run.n}
          id={anchors.has(run) ? `tlref-${String(run.n)}` : undefined}
        >
          {styled(run.text, run)}
          <sup>
            <a href={`#tl-${String(run.n)}`} tabIndex={-1}>
              {run.n}
            </a>
          </sup>
        </span>
      );
  }
}

export function RichText({ runs }: { runs: readonly Run[] }) {
  return (
    <>
      {runs.map((run, index) => (
        <RunView key={index} run={run} />
      ))}
    </>
  );
}
