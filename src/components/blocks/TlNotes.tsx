import type { Lang, TlNote } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { RichText } from "@/src/components/blocks/RichText.tsx";
import tl from "@/src/components/blocks/tl.module.css";

/**
 * The chapter's translator's notes as a numbered list, each with a link back to where it first appears. `lang` is
 * the interface language and `textLang` the language tag of the chapter text.
 */
export function TlNotes({
  notes,
  lang,
  textLang,
}: {
  notes: readonly TlNote[];
  lang: Lang;
  textLang: string;
}) {
  const t = strings(lang);
  if (!notes.length) return null;
  // The landmark, its heading and the back links are interface text, so the section carries the interface
  // language (a screen reader announces the landmark's name in its element's language); the notes get the
  // chapter's language back.
  return (
    <section className={tl.tlNotes} aria-label={t.tlNotes} lang={lang}>
      <h2>{t.tlNotes}</h2>
      <ol lang={textLang}>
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
