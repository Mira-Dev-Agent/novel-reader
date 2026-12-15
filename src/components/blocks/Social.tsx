import type { UnitAttrs } from "@/src/components/blocks/unitAttrs.ts";
import type { SocialPost } from "@/shared/schema.ts";
import { Discord } from "@/src/components/blocks/Discord.tsx";
import { Lines } from "@/src/components/blocks/Lines.tsx";
import styles from "@/src/components/blocks/blocks.module.css";

/**
 * Social-media post cards; several cards in one block form a reply chain. A card shows, in order, any
 * repost or follower line above it, the avatar, name, handle and follow button, the reply line, the text,
 * a quoted post, an embedded card or chat, and a profile's tab row. A card with an empty name (an embedded card quoted on
 * its own) has no avatar or name row.
 */
export function Social({ posts, attrs }: { posts: readonly SocialPost[]; attrs?: UnitAttrs }) {
  return (
    <div className={styles.social} {...attrs}>
      {posts.map((post, index) => {
        const named = post.name.trim() !== "";
        return (
          <div className={named ? styles.sp : styles.spBare} key={index} data-p={index}>
            {post.attribution && <div className={styles.above}>{post.attribution}</div>}
            {post.context && <div className={styles.above}>{post.context}</div>}
            {named && (
              // The avatar is placed against the name row, so lines above the name never run under it.
              <div className={styles.ident}>
                <div className={styles.av} aria-hidden="true">
                  {Array.from(post.name.trim())[0] ?? "?"}
                </div>
                <div className={styles.who}>
                  <b>{post.name}</b>
                  {post.handle && <span>{post.handle}</span>}
                  {/* Drawn as a label, not a control: the story shows the button, the reader has no action for it. */}
                  {post.button && <em className={styles.follow}>{post.button}</em>}
                </div>
              </div>
            )}
            {post.replyTo && (
              <div className={styles.re}>
                {post.replyTo.label} <span>{post.replyTo.handle}</span>
                {post.replyTo.rest}
              </div>
            )}
            {post.lines.length > 0 && (
              <div className={styles.tx}>
                <Lines lines={post.lines} />
              </div>
            )}
            {post.quote && (
              <div className={styles.quote}>
                <div className={styles.who}>
                  <b>{post.quote.name}</b>
                  {post.quote.handle && <span>{post.quote.handle}</span>}
                </div>
                {post.quote.replyTo && (
                  <div className={styles.re}>
                    {post.quote.replyTo.label} <span>{post.quote.replyTo.handle}</span>
                    {post.quote.replyTo.rest}
                  </div>
                )}
                {post.quote.lines.length > 0 && (
                  <div className={styles.tx}>
                    <Lines lines={post.quote.lines} />
                  </div>
                )}
              </div>
            )}
            {post.card && (
              <div className={styles.card}>
                <Lines lines={post.card.lines} />
              </div>
            )}
            {post.chat && <Discord chat={post.chat} />}
            {post.tabs && (
              <div className={styles.tabs}>
                {post.tabs.map((tab, tabIndex) => (
                  <span key={tabIndex}>{tab}</span>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
