import { useContext, type CSSProperties } from "react";
import { FootnoteContext } from "@/src/components/blocks/anchors.tsx";
import type { AlignedLine, Block, Lang, PanelLine, Rich } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { cx } from "@/src/lib/cx.ts";
import { safeColor } from "@/src/lib/safe.ts";
import styles from "@/src/components/blocks/blocks.module.css";
import { unitAttrs, type UnitAttrs } from "@/src/components/blocks/unitAttrs.ts";
import type { Section } from "@/shared/units.ts";
import { AsciiArt } from "@/src/components/blocks/AsciiArt.tsx";
import { ChatMessage } from "@/src/components/blocks/Chat.tsx";
import { Discord } from "@/src/components/blocks/Discord.tsx";
import { LineChat } from "@/src/components/blocks/LineChat.tsx";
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

/** Alignment classes for aligned panel lines, looked up so an unknown value renders no class. */
const ALIGNS: Readonly<Record<AlignedLine["align"], string>> = {
  center: styles.alCenter,
  right: styles.alRight,
};

/**
 * A panel's lines. Panels with only plain lines keep their lines in one text flow; a panel with aligned
 * lines draws each line as its own row so it can be centred or right-aligned.
 */
function PanelLines({ lines }: { lines: readonly PanelLine[] }) {
  const plain = lines.filter((line): line is Rich => Array.isArray(line));
  // One text flow: its lines have no elements of their own, so a position in it is found at the panel.
  if (plain.length === lines.length) return <Lines lines={plain} />;
  return (
    <>
      {lines.map((line, index) =>
        Array.isArray(line) ? (
          <div key={index} data-p={index}>
            <RichText runs={line} />
          </div>
        ) : (
          <div className={ALIGNS[line.align]} key={index} data-p={index}>
            <RichText runs={line.c} />
          </div>
        ),
      )}
    </>
  );
}

/**
 * One content block. Leaf pieces never render a BlockView, so the imports stay acyclic. With `unit`, the block's
 * root element carries its section and index (`data-s`, `data-b`) and each entry that is a reading unit of its own
 * carries its index (`data-p`); scene breaks, which are no unit, carry nothing.
 */
export function BlockView({
  block,
  lang,
  unit,
}: {
  block: Block;
  lang: Lang;
  unit?: { section: Section; block: number };
}) {
  const t = strings(lang);
  const footnotes = useContext(FootnoteContext);
  const a: UnitAttrs = unitAttrs(unit);
  switch (block.t) {
    case "p":
      return (
        <p className={block.style && PARAGRAPH_STYLES[block.style]} {...a}>
          <RichText runs={block.c} />
        </p>
      );
    case "date":
      return (
        <p className={styles.date} {...a}>
          <RichText runs={block.c} />
        </p>
      );
    case "break":
      return (
        // A native rule: assistive technology announces it as a separator, with no marker text to read out.
        <hr className={styles.sceneBreak} />
      );
    case "chat":
      return (
        <div className={styles.chat} {...a}>
          <div className={styles.label} lang={lang}>
            {t.liveChat}
          </div>
          {block.msgs.map((msg, index) => (
            <ChatMessage key={index} msg={msg} part={index} />
          ))}
        </div>
      );
    case "stream": {
      const total = (block.likes ?? 0) + (block.dislikes ?? 0);
      return (
        <div className={styles.stream} {...a}>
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
        <div className={styles.statline} {...a}>
          <Lines lines={block.lines} />
        </div>
      );
    case "thread":
      return (
        <div className={styles.thread} {...a}>
          <h3>
            <RichText runs={block.title} />
          </h3>
          {block.posts.map((post, index) => (
            <div className={cx(styles.post, post.mark && POST_MARKS[post.mark])} key={index} data-p={index}>
              <div className={styles.ph}>
                <span className={styles.no}>{post.no}</span>
                <span className={styles.nm}>{post.name}</span>
                {post.id && <span className={styles.id}>{post.id}</span>}
                {post.tail && <span className={styles.id}>{post.tail}</span>}
                {post.to && <span className={styles.to}>{post.to.map((n) => `>>${n}`).join(" ")}</span>}
              </div>
              {post.parts.map((part, partIndex) => {
                switch (part.k) {
                  case "text":
                    return (
                      <div className={styles.body} key={partIndex}>
                        <Lines lines={part.lines} />
                      </div>
                    );
                  case "social":
                    return <Social key={partIndex} posts={part.posts} />;
                  case "aa":
                    return <AsciiArt key={partIndex} lines={part.lines} />;
                  case "discord":
                    return <Discord key={partIndex} chat={part} />;
                }
              })}
            </div>
          ))}
        </div>
      );
    case "social":
      return <Social posts={block.posts} attrs={a} />;
    case "discord":
      return <Discord chat={block} attrs={a} />;
    case "line":
      return <LineChat block={block} lang={lang} attrs={a} />;
    case "notes":
      return (
        <div className={styles.notes} {...a}>
          {block.items.map((item, index) => {
            const n = item.n;
            // The first entry for a number is the target of its markers, and links back to the first one.
            const first = n !== undefined && footnotes.first.has(item);
            return (
              <div key={index} id={first ? `fn-${String(n)}` : undefined} data-p={index}>
                {n !== undefined && <b>{n}</b>}
                <span>
                  <RichText runs={item.c} />
                  {first && footnotes.marked.has(n) && (
                    <a
                      className={styles.fnBack}
                      href={`#fnref-${String(n)}`}
                      aria-label={t.backToText}
                      lang={lang}
                    >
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
      // Only #rrggbb colours reach the CSS variables; without one the stylesheet's defaults apply.
      const style = { "--panel-bg": safeColor(block.bg), "--panel-fg": safeColor(block.fg) } as CSSProperties;
      return (
        <div className={styles.panel} style={style} {...a}>
          {block.title && (
            <div className={styles.panelTitle}>
              <RichText runs={block.title} />
            </div>
          )}
          {block.lines.length > 0 && (
            <div>
              <PanelLines lines={block.lines} />
            </div>
          )}
        </div>
      );
    }
    case "poll":
      return (
        <div className={styles.poll} {...a}>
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
