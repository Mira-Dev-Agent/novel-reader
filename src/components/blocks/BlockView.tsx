import { useContext, type CSSProperties } from "react";
import { FootnoteContext } from "@/src/components/blocks/anchors.tsx";
import type { Block, Lang } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/components/blocks/blocks.module.css";
import { ChatMessage } from "@/src/components/blocks/Chat.tsx";
import { Lines } from "@/src/components/blocks/Lines.tsx";
import { RichText } from "@/src/components/blocks/RichText.tsx";
import { Social } from "@/src/components/blocks/Social.tsx";

/**
 * Classes for the paragraph and forum-post variants named in the content. Looked up rather than built from
 * the value, so a value the stylesheet doesn't know renders no class.
 */
const PARAGRAPH_STYLES: Readonly<Record<NonNullable<Extract<Block, { t: "p" }>["style"]>, string>> = {
  dlg: styles.dlg,
  shout: styles.shout,
};
const POST_MARKS: Readonly<
  Record<NonNullable<Extract<Block, { t: "thread" }>["posts"][number]["mark"]>, string>
> = {
  sister: styles.sister,
  fixed: styles.fixed,
};

/** One content block. Leaf pieces never render a BlockView, so the imports stay acyclic. */
export function BlockView({ block, lang }: { block: Block; lang: Lang }) {
  const t = strings(lang);
  const footnotes = useContext(FootnoteContext);
  switch (block.t) {
    case "p":
      return (
        <p className={block.style && PARAGRAPH_STYLES[block.style]}>
          <RichText runs={block.c} />
        </p>
      );
    case "date":
      return (
        <p className={styles.date}>
          <RichText runs={block.c} />
        </p>
      );
    case "break":
      return (
        <div className={styles.sceneBreak} role="separator">
          ◇◆◇◆◇◆
        </div>
      );
    case "chat":
      return (
        <div className={styles.chat}>
          <div className={styles.label}>{t.liveChat}</div>
          {block.msgs.map((msg, index) => (
            <ChatMessage key={index} msg={msg} />
          ))}
        </div>
      );
    case "stream": {
      const total = (block.likes ?? 0) + (block.dislikes ?? 0);
      return (
        <div className={styles.stream}>
          <div className={styles.thumb}>
            <RichText runs={block.title} />
          </div>
          {block.stats.length > 0 && (
            <div className={styles.stats}>
              {block.stats.map((stat, index) => (
                <span key={index}>
                  {stat.label} <b>{stat.value}</b>
                </span>
              ))}
            </div>
          )}
          {total > 0 && (
            <div className={styles.ratio} aria-hidden="true">
              <span style={{ width: `${((100 * (block.likes ?? 0)) / total).toFixed(1)}%` }} />
            </div>
          )}
        </div>
      );
    }
    case "stats":
      return (
        <div className={styles.statline}>
          <Lines lines={block.lines} />
        </div>
      );
    case "thread":
      return (
        <div className={styles.thread}>
          <h3>
            <RichText runs={block.title} />
          </h3>
          {block.posts.map((post, index) => (
            <div className={cx(styles.post, post.mark && POST_MARKS[post.mark])} key={index}>
              <div className={styles.ph}>
                <span className={styles.no}>{post.no}</span>
                <span className={styles.nm}>{post.name}</span>
                <span className={styles.id}>{post.id}</span>
              </div>
              {post.parts.map((part, partIndex) =>
                part.k === "text" ? (
                  <div className={styles.body} key={partIndex}>
                    <Lines lines={part.lines} />
                  </div>
                ) : (
                  <Social key={partIndex} posts={part.posts} />
                ),
              )}
            </div>
          ))}
        </div>
      );
    case "social":
      return <Social posts={block.posts} />;
    case "notes":
      return (
        <div className={styles.notes}>
          {block.items.map((item, index) => {
            const n = item.n;
            // The first entry for a number is the target of its markers, and links back to the first one.
            const first = n !== undefined && footnotes.first.has(item);
            return (
              <div key={index} id={first ? `fn-${String(n)}` : undefined}>
                {n !== undefined && <b>{n}</b>}
                <span>
                  <RichText runs={item.c} />
                  {first && footnotes.marked.has(n) && (
                    <a className={styles.fnBack} href={`#fnref-${String(n)}`} aria-label={t.backToText}>
                      ↩
                    </a>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      );
    case "panel": {
      const style = { "--panel-bg": block.bg, "--panel-fg": block.fg } as CSSProperties;
      return (
        <div className={styles.panel} style={style}>
          {block.title && (
            <div className={styles.panelTitle}>
              <RichText runs={block.title} />
            </div>
          )}
          {block.lines.length > 0 && (
            <div>
              <Lines lines={block.lines} />
            </div>
          )}
        </div>
      );
    }
    case "poll":
      return (
        <div className={styles.poll}>
          <h4>
            <RichText runs={block.title} />
          </h4>
          {block.options.map((option, index) => (
            <div key={index}>
              <RichText runs={option} />
            </div>
          ))}
        </div>
      );
  }
}
