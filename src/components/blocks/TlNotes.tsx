import { useId } from "react";
import type { Lang, TlNote } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { RichText } from "@/src/components/blocks/RichText.tsx";
import tl from "@/src/components/blocks/tl.module.css";

/** The chapter's translator's notes as a numbered list, each with a link back to where it first appears. */
export function TlNotes({ notes, lang }: { notes: readonly TlNote[]; lang: Lang }) {
  const t = strings(lang);
  const headingId = useId();
  if (!notes.length) return null;
  // The heading and back links are interface text; the notes themselves keep the chapter's language.
  return (
    <section className={tl.tlNotes} aria-labelledby={headingId}>
      <h2 id={headingId} lang={lang}>
        {t.tlNotes}
      </h2>
      <ol>
        {notes.map((note) => (
          <li id={`tl-${String(note.n)}`} key={note.n}>
            <span className={tl.term}>
              <RichText runs={note.term} />
            </span>
            {" — "}
            <RichText runs={note.note} />
            <a className={tl.back} href={`#tlref-${String(note.n)}`} aria-label={t.backToText} lang={lang}>
              ↩
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}
