import type { Lang, NovelManifest } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { interfaceLang, originalTag } from "@/src/lib/original.ts";
import { SectionHeading } from "@/src/pages/NovelPage/SectionHeading.tsx";
import styles from "@/src/pages/NovelPage/Sources.module.css";

/** Where the original is published. Interface text: site names and print labels follow the interface language. */
export function Sources({ novel, lang }: { novel: NovelManifest; lang: Lang }) {
  const original = originalTag(novel);
  const ui = interfaceLang(lang, original);
  const t = strings(ui);
  const ja = ui === "ja";
  const sources = novel.sources;
  if (!sources) return null;
  const linked = novel.volumes.filter((v) => v.url);
  return (
    <section className={styles.sources}>
      <SectionHeading>{t.sources}</SectionHeading>
      <div className={styles.srcPanel}>
        {sources.web.length > 0 && (
          <div className={styles.srcGroup}>
            <h3>{t.webSources}</h3>
            {sources.web.map((site) => (
              <a
                className={styles.srcRow}
                href={site.url}
                target="_blank"
                rel="noopener noreferrer"
                key={site.url}
              >
                <span className={styles.txt}>
                  <span className={styles.top}>
                    <span className={styles.nm} lang={ja ? original : undefined}>
                      {ja ? site.ja : site.name}
                    </span>
                    {site.used && <span className={styles.used}>{t.textSource}</span>}
                  </span>
                  <span className={styles.where}>
                    {!ja && (
                      <>
                        <span className={styles.jp} lang={original}>
                          {site.ja}
                        </span>
                        {" · "}
                      </>
                    )}
                    {new URL(site.url).hostname.replace(/^www\./, "")}
                  </span>
                </span>
                <span className={styles.go} aria-hidden="true">
                  ↗
                </span>
              </a>
            ))}
          </div>
        )}
        {sources.print && linked.length > 0 && (
          <div className={styles.srcGroup}>
            <h3>{t.print(sources.print[ui])}</h3>
            <div className={styles.chips}>
              {linked.map((volume) => (
                <a href={volume.url} target="_blank" rel="noopener noreferrer" key={volume.key}>
                  {volume.title[ui]} ↗
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
