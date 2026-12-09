import type { SocialPost } from "@/shared/schema.ts";
import { Lines } from "@/src/components/blocks/Lines.tsx";
import styles from "@/src/components/blocks/blocks.module.css";

/** Social-media post cards; several cards in one block form a reply chain. */
export function Social({ posts }: { posts: readonly SocialPost[] }) {
  return (
    <div className={styles.social}>
      {posts.map((post, index) => (
        <div className={styles.sp} key={index}>
          <div className={styles.av} aria-hidden="true">
            {Array.from(post.name.trim())[0] ?? "?"}
          </div>
          <div className={styles.who}>
            <b>{post.name}</b>
            {post.handle && <span>{post.handle}</span>}
          </div>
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
        </div>
      ))}
    </div>
  );
}
