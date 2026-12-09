/**
 * Renders a chapter's content blocks and inline runs as React elements. Content is only ever rendered as
 * text and React elements, never as HTML, and links are limited by the schema to absolute https URLs.
 */
import { Fragment, createContext, useContext, type CSSProperties, type ReactNode } from "react";
import type { Block, ChatMsg, Lang, Rich, Run, SocialPost, SuperChat, TlNote } from "../shared/schema.ts";
import { strings } from "./i18n.ts";

/**
 * The run objects that carry the page's element id for their translator's note. A note can be referenced
 * from several places; only its first anchor gets `id="tlref-<n>"`, the target of the note's back link.
 */
const FirstAnchors = createContext<ReadonlySet<Run>>(new Set());

export function firstAnchors(lines: readonly Rich[]): Set<Run> {
  const seen = new Set<number>();
  const first = new Set<Run>();
  for (const line of lines)
    for (const run of line)
      if (run.k === "tl" && !seen.has(run.n)) {
        seen.add(run.n);
        first.add(run);
      }
  return first;
}

export function AnchorScope({ anchors, children }: { anchors: ReadonlySet<Run>; children: ReactNode }) {
  return <FirstAnchors.Provider value={anchors}>{children}</FirstAnchors.Provider>;
}

function styled(node: ReactNode, run: { b?: true | undefined; i?: true | undefined }): ReactNode {
  let out = node;
  if (run.i) out = <i>{out}</i>;
  if (run.b) out = <b>{out}</b>;
  return out;
}

function RunView({ run }: { run: Run }) {
  const anchors = useContext(FirstAnchors);
  switch (run.k) {
    case "t":
      return styled(run.text, run);
    case "fn":
      return <sup className="fn">{run.n}</sup>;
    case "a":
      return (
        <a href={run.href} target="_blank" rel="noopener noreferrer">
          {run.i ? <i>{run.text}</i> : run.text}
        </a>
      );
    case "tl":
      // Focusable so keyboard users can open the note tip; the number links to the compiled note.
      return (
        <span
          className="tl"
          tabIndex={0}
          data-tl={run.n}
          id={anchors.has(run) ? `tlref-${String(run.n)}` : undefined}
        >
          {styled(run.text, run)}
          <sup>
            <a href={`#tl-${String(run.n)}`} tabIndex={-1}>
              {run.n}
            </a>
          </sup>
        </span>
      );
  }
}

export function RichText({ runs }: { runs: readonly Run[] }) {
  return (
    <>
      {runs.map((run, index) => (
        <RunView key={index} run={run} />
      ))}
    </>
  );
}

/** Several lines of inline text separated by line breaks. */
function Lines({ lines }: { lines: readonly Rich[] }) {
  return (
    <>
      {lines.map((line, index) => (
        <Fragment key={index}>
          {index > 0 && <br />}
          <RichText runs={line} />
        </Fragment>
      ))}
    </>
  );
}

function Social({ posts }: { posts: readonly SocialPost[] }) {
  return (
    <div className="social">
      {posts.map((post, index) => (
        <div className="sp" key={index}>
          <div className="av" aria-hidden="true">
            {Array.from(post.name.trim())[0] ?? "?"}
          </div>
          <div className="who">
            <b>{post.name}</b>
            {post.handle && <span>{post.handle}</span>}
          </div>
          {post.replyTo && (
            <div className="re">
              {post.replyTo.label} <span>{post.replyTo.handle}</span>
              {post.replyTo.rest}
            </div>
          )}
          {post.lines.length > 0 && (
            <div className="tx">
              <Lines lines={post.lines} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** A Super Chat: name and amount on a header in the tier's colour, the message on a lighter tint of it. */
function SuperChatView({ msg }: { msg: SuperChat }) {
  const style = { "--sc": msg.color, "--sc-text": msg.textColor } as CSSProperties;
  return (
    <div className="sc" style={style}>
      <div className="sc-head">
        <span className="sc-name">{msg.name}</span>
        <span className="sc-amount">{msg.amount}</span>
      </div>
      {msg.text && (
        <div className="sc-body">
          <Lines lines={msg.text} />
        </div>
      )}
    </div>
  );
}

function ChatMessage({ msg }: { msg: ChatMsg }) {
  if (Array.isArray(msg))
    return (
      <div className="msg">
        <RichText runs={msg} />
      </div>
    );
  return <SuperChatView msg={msg} />;
}

function BlockView({ block, lang }: { block: Block; lang: Lang }) {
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

export function Blocks({ blocks, lang }: { blocks: readonly Block[]; lang: Lang }) {
  return (
    <>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} lang={lang} />
      ))}
    </>
  );
}

/** The chapter's translator's notes as a numbered list, each with a link back to where it first appears. */
export function TlNotes({ notes, lang }: { notes: readonly TlNote[]; lang: Lang }) {
  const t = strings(lang);
  if (!notes.length) return null;
  return (
    <section className="tl-notes" aria-label={t.tlNotes}>
      <h2>{t.tlNotes}</h2>
      <ol>
        {notes.map((note) => (
          <li id={`tl-${String(note.n)}`} key={note.n}>
            <span className="term">
              <RichText runs={note.term} />
            </span>
            {" — "}
            <RichText runs={note.note} />
            <a className="back" href={`#tlref-${String(note.n)}`} aria-label={t.backToText}>
              ↩
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}
