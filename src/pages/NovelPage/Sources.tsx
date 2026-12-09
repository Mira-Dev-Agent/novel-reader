import type { Lang, NovelManifest } from "../../../shared/schema.ts";
import { strings } from "../../lib/i18n.ts";

export function Sources({ novel, lang }: { novel: NovelManifest; lang: Lang }) {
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
