import type { SocialPost } from "../../../shared/schema.ts";
import { Lines } from "./Lines.tsx";

/** Social-media post cards; several cards in one block form a reply chain. */
export function Social({ posts }: { posts: readonly SocialPost[] }) {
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
