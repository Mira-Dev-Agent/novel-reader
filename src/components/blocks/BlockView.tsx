import type { CSSProperties } from "react";
import type { Block, Lang } from "../../../shared/schema.ts";
import { strings } from "../../lib/i18n.ts";
import { ChatMessage } from "./Chat.tsx";
import { Lines } from "./Lines.tsx";
import { RichText } from "./RichText.tsx";
import { Social } from "./Social.tsx";

/** One content block. Leaf pieces never render a BlockView, so the imports stay acyclic. */
export function BlockView({ block, lang }: { block: Block; lang: Lang }) {
  const t = strings(lang);
  switch (block.t) {
    case "p":
      return (
        <p className={block.style}>
          <RichText runs={block.c} />
        </p>
      );
    case "date":
      return (
        <p className="date">
          <RichText runs={block.c} />
        </p>
      );
    case "break":
      return (
        <div className="scene-break" role="separator">
          ◇◆◇◆◇◆
        </div>
      );
    case "chat":
      return (
        <div className="chat">
          <div className="label">{t.liveChat}</div>
          {block.msgs.map((msg, index) => (
            <ChatMessage key={index} msg={msg} />
          ))}
        </div>
      );
    case "stream": {
      const total = (block.likes ?? 0) + (block.dislikes ?? 0);
      return (
        <div className="stream">
          <div className="thumb">
            <RichText runs={block.title} />
          </div>
          {block.stats.length > 0 && (
            <div className="stats">
              {block.stats.map((stat, index) => (
                <span key={index}>
                  {stat.label} <b>{stat.value}</b>
                </span>
              ))}
            </div>
          )}
          {total > 0 && (
            <div className="ratio" aria-hidden="true">
              <span style={{ width: `${((100 * (block.likes ?? 0)) / total).toFixed(1)}%` }} />
            </div>
          )}
        </div>
      );
    }
    case "stats":
      return (
        <div className="statline">
          <Lines lines={block.lines} />
        </div>
      );
    case "thread":
      return (
        <div className="thread">
          <h3>
            <RichText runs={block.title} />
          </h3>
          {block.posts.map((post, index) => (
            <div className={post.mark ? `post ${post.mark}` : "post"} key={index}>
              <div className="ph">
                <span className="no">{post.no}</span>
                <span className="nm">{post.name}</span>
                <span className="id">{post.id}</span>
              </div>
              {post.parts.map((part, partIndex) =>
                part.k === "text" ? (
                  <div className="body" key={partIndex}>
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
        <div className="notes">
          {block.items.map((item, index) => (
            <div key={index}>
              {item.n !== undefined && <b>{item.n}</b>}
              <span>
                <RichText runs={item.c} />
              </span>
            </div>
          ))}
        </div>
      );
    case "panel": {
      const style = { "--panel-bg": block.bg, "--panel-fg": block.fg } as CSSProperties;
      return (
        <div className="panel" style={style}>
          {block.title && (
            <div className="panel-title">
              <RichText runs={block.title} />
            </div>
          )}
          {block.lines.length > 0 && (
            <div className="panel-body">
              <Lines lines={block.lines} />
            </div>
          )}
        </div>
      );
    }
    case "poll":
      return (
        <div className="poll">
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
