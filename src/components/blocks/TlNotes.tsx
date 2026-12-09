import type { Lang, TlNote } from "@shared/schema.ts";
import { strings } from "@/lib/i18n.ts";
import { RichText } from "@/components/blocks/RichText.tsx";
import tl from "@/components/blocks/tl.module.css";

/** The chapter's translator's notes as a numbered list, each with a link back to where it first appears. */
export function TlNotes({ notes, lang }: { notes: readonly TlNote[]; lang: Lang }) {
  const t = strings(lang);
  if (!notes.length) return null;
  return (
    <section className={tl.tlNotes} aria-label={t.tlNotes}>
      <h2>{t.tlNotes}</h2>
      <ol>
        {notes.map((note) => (
          <li id={`tl-${String(note.n)}`} key={note.n}>
            <span className={tl.term}>
              <RichText runs={note.term} />
            </span>
            {" — "}
            <RichText runs={note.note} />
            <a className={tl.back} href={`#tlref-${String(note.n)}`} aria-label={t.backToText}>
              ↩
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}
