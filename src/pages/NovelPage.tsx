/**
 * A novel's contents page: cover and titles, a start/continue button, synopsis, volume covers (each can be
 * chosen as the novel's cover), the original sources, and the chapter list.
 *
 * The chapter list shows a tick beside read chapters. In Edit mode each row gets a checkbox instead of a
 * link; shift-click selects a range, and a bar pinned to the bottom of the screen offers quick selections and
 * marks the selected chapters read or unread.
 */
import { useEffect, useState, type ChangeEvent } from "react";
import type { ChapterEntry, Lang, LibraryEntry, NovelManifest } from "../../shared/schema.ts";
import { chapterLabel, chapterNumber, chapterTitle, strings } from "../i18n.ts";
import { Link } from "../router.tsx";
import { store, useView } from "../store.ts";
import { Cover, Titles, TopBar } from "../ui.tsx";

export function NovelPage({ entry, novel }: { entry: LibraryEntry; novel: NovelManifest }) {
  const view = useView();
  const lang = view.settings.lang;
  const ja = lang === "ja";
  const t = strings(lang);
  const slug = novel.slug;
  const marks = view.read[slug] ?? {};
  const currentId = view.current[slug];
  const current = novel.chapters.find((c) => c.id === currentId);
  const start = current ?? novel.chapters[0];
  const done = novel.chapters.filter((c) => c.langs.includes("en")).length;
  const coverVolumes = novel.volumes.filter((v) => v.cover);
  const chosen = coverVolumes.find((v) => v.key === view.covers[slug])?.key ?? novel.cover;
  const chosenVolume = novel.volumes.find((v) => v.key === chosen);

  useEffect(() => {
    document.title = ja ? novel.title.ja : novel.title.en;
  }, [ja, novel.title]);

  return (
    <>
      <TopBar title={t.contents} home />
      <section className="page narrow">
        <Link className="back" href="/">
          ← {t.library}
        </Link>
        <div className="novel-hero">
          <Cover slug={slug} cover={chosen} colors={novel.colors} titleJa={novel.title.ja} />
          <div>
            <Titles title={novel.title} lang={lang} />
            <div className="meta">{t.translated(done, novel.chapters.length)}</div>
            {chosenVolume && novel.illustrator && novel.publisher && (
              <div className="credit">
                {t.coverCredit(chosenVolume.title[lang], novel.illustrator, novel.publisher)}
              </div>
            )}
            {start && (
              <Link className="cta" href={`/${slug}/chapters/${start.id}`}>
                {current ? t.continueAt(chapterLabel(current, lang)) : t.startReading} →
              </Link>
            )}
          </div>
        </div>

        {novel.synopsis && (
          <section className={ja ? "synopsis ja" : "synopsis"} lang={lang}>
            <h2 className="chapters-h">{t.synopsis}</h2>
            {(novel.tagline ?? entry.tagline) && (
              <p className="lead">{(novel.tagline ?? entry.tagline)?.[lang]}</p>
            )}
            {novel.synopsis[lang].map((paragraph, index) => (
              <p key={index}>{paragraph}</p>
            ))}
            {novel.synopsis.source && <div className="from">{novel.synopsis.source[lang]}</div>}
          </section>
        )}

        {coverVolumes.length > 0 && (
          <section className="volumes">
            <h2>{t.volumes}</h2>
            <div className="vol-strip">
              {coverVolumes.map((volume) => (
                <div className={volume.key === chosen ? "vol chosen" : "vol"} key={volume.key}>
                  <Cover
                    slug={slug}
                    cover={volume.key}
                    colors={novel.colors}
                    titleJa={novel.title.ja}
                    alt={volume.title[lang]}
                    lazy
                  />
                  <div className={ja ? "vl ja" : "vl"}>{volume.title[lang]}</div>
                  {volume.key === chosen ? (
                    <button type="button" disabled>
                      {t.currentCover}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        store.setCover(slug, volume.key);
                      }}
                    >
                      {t.useAsCover}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {novel.sources && <Sources novel={novel} lang={lang} />}

        <ChapterList novel={novel} lang={lang} marks={marks} currentId={currentId} />
      </section>
    </>
  );
}

function Sources({ novel, lang }: { novel: NovelManifest; lang: Lang }) {
  const t = strings(lang);
  const ja = lang === "ja";
  const sources = novel.sources;
  if (!sources) return null;
  const linked = novel.volumes.filter((v) => v.url);
  return (
    <section className="sources">
      <h2 className="chapters-h">{t.sources}</h2>
      <div className="src-panel">
        {sources.web.length > 0 && (
          <div className="src-group">
            <h3>{t.webSources}</h3>
            {sources.web.map((site) => (
              <a className="src-row" href={site.url} target="_blank" rel="noopener noreferrer" key={site.url}>
                <span className="txt">
                  <span className="top">
                    <span className="nm">{ja ? site.ja : site.name}</span>
                    {site.used && <span className="used">{t.textSource}</span>}
                  </span>
                  <span className="where">
                    {!ja && (
                      <>
                        <span className="jp" lang="ja">
                          {site.ja}
                        </span>
                        {" · "}
                      </>
                    )}
                    {new URL(site.url).hostname.replace(/^www\./, "")}
                  </span>
                </span>
                <span className="go" aria-hidden="true">
                  ↗
                </span>
              </a>
            ))}
          </div>
        )}
        {sources.print && linked.length > 0 && (
          <div className="src-group">
            <h3>{t.print(sources.print[lang])}</h3>
            <div className="chips">
              {linked.map((volume) => (
                <a href={volume.url} target="_blank" rel="noopener noreferrer" key={volume.key}>
                  {volume.title[lang]} ↗
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

type SelectAction = "all" | "none" | "read" | "unread" | "upToLatest";
const SELECT_ACTIONS: readonly SelectAction[] = ["all", "none", "read", "unread", "upToLatest"];

/** Chapter ids picked by one of the quick selections. */
export function quickSelect(
  chapters: readonly ChapterEntry[],
  marks: Readonly<Record<string, string>>,
  action: SelectAction,
): Set<string> {
  const isRead = (c: ChapterEntry) => marks[c.id] === "read";
  switch (action) {
    case "all":
      return new Set(chapters.map((c) => c.id));
    case "none":
      return new Set();
    case "read":
      return new Set(chapters.filter(isRead).map((c) => c.id));
    case "unread":
      return new Set(chapters.filter((c) => !isRead(c)).map((c) => c.id));
    case "upToLatest": {
      // Everything from the first chapter through the last one marked read, in reading order.
      let last = -1;
      chapters.forEach((c, index) => {
        if (isRead(c)) last = index;
      });
      return new Set(chapters.slice(0, last + 1).map((c) => c.id));
    }
  }
}

function ChapterList({
  novel,
  lang,
  marks,
  currentId,
}: {
  novel: NovelManifest;
  lang: Lang;
  marks: Readonly<Record<string, string>>;
  currentId: string | undefined;
}) {
  const t = strings(lang);
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  const chapters = novel.chapters;

  const toggle = (index: number, checked: boolean, range: boolean) => {
    const next = new Set(selected);
    // Shift-click applies the clicked row's new state to every row between it and the last one clicked.
    const [from, to] =
      range && anchor !== null ? [Math.min(anchor, index), Math.max(anchor, index)] : [index, index];
    for (const chapter of chapters.slice(from, to + 1)) {
      if (checked) next.add(chapter.id);
      else next.delete(chapter.id);
    }
    setSelected(next);
    setAnchor(index);
  };

  const finish = () => {
    setEditing(false);
    setSelected(new Set());
    setAnchor(null);
  };

  const mark = (state: "read" | "unread") => {
    // Reading order, so batches go out in the same order as the list.
    store.setRead(
      novel.slug,
      chapters.filter((c) => selected.has(c.id)).map((c) => c.id),
      state,
    );
    setSelected(new Set());
    setAnchor(null);
  };

  const onSelect = (e: ChangeEvent<HTMLSelectElement>) => {
    const action = e.target.value as SelectAction;
    if (SELECT_ACTIONS.includes(action)) setSelected(quickSelect(chapters, marks, action));
    setAnchor(null);
    e.target.value = "";
  };

  return (
    <>
      <div className="chapters-head">
        <h2 className="chapters-h">{t.chapters}</h2>
        <button
          type="button"
          className="edit-btn"
          aria-pressed={editing}
          onClick={() => {
            if (editing) finish();
            else setEditing(true);
          }}
        >
          {editing ? t.done : t.edit}
        </button>
      </div>
      <ul className={editing ? "chapters editing" : "chapters"}>
        {chapters.map((chapter, index) => {
          const has = chapter.langs.includes(lang);
          const read = marks[chapter.id] === "read";
          const className = [chapter.id === currentId && "current", !has && "pending"]
            .filter(Boolean)
            .join(" ");
          const inner = (
            <>
              <span className="n">{chapterNumber(chapter, lang)}</span>
              <span className="title">{chapterTitle(chapter, lang)}</span>
              {read && (
                <span className="tick" aria-label={t.readTick} role="img">
                  ✓
                </span>
              )}
            </>
          );
          return (
            <li key={chapter.id}>
              {editing ? (
                <label className={className}>
                  <input
                    type="checkbox"
                    checked={selected.has(chapter.id)}
                    onChange={(e) => {
                      // React reports checkbox changes from the click event, which carries the Shift key.
                      toggle(index, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey);
                    }}
                  />
                  {inner}
                </label>
              ) : (
                <Link href={`/${novel.slug}/chapters/${chapter.id}`} className={className || undefined}>
                  {inner}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
      {editing && (
        <div className="edit-bar" role="toolbar" aria-label={t.chapters}>
          <select aria-label={t.selectAll} defaultValue="" onChange={onSelect}>
            <option value="" disabled>
              {t.selectAll}
            </option>
            {SELECT_ACTIONS.map((action) => (
              <option value={action} key={action}>
                {t.selectMenu[action]}
              </option>
            ))}
          </select>
          <span className="count" aria-live="polite">
            {t.selected(selected.size)}
          </span>
          <button
            type="button"
            disabled={!selected.size}
            onClick={() => {
              mark("read");
            }}
          >
            {t.markRead}
          </button>
          <button
            type="button"
            disabled={!selected.size}
            onClick={() => {
              mark("unread");
            }}
          >
            {t.markUnread}
          </button>
        </div>
      )}
    </>
  );
}
