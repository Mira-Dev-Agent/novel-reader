import type { Lang, LibraryEntry } from "../../../shared/schema.ts";

type Title = LibraryEntry["title"];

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
