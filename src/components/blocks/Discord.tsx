import type { UnitAttrs } from "@/src/components/blocks/unitAttrs.ts";
import type { DiscordChat } from "@/shared/schema.ts";
import { Lines } from "@/src/components/blocks/Lines.tsx";
import { cx } from "@/src/lib/cx.ts";
import { RichText } from "@/src/components/blocks/RichText.tsx";
import styles from "@/src/components/blocks/blocks.module.css";

/** Name and avatar colour classes; an author's colour is picked from these by a hash of the name. */
const NAME_COLOURS = [
  styles.dc0,
  styles.dc1,
  styles.dc2,
  styles.dc3,
  styles.dc4,
  styles.dc5,
  styles.dc6,
  styles.dc7,
] as const;

/** A stable colour class for a name, so one author keeps one colour wherever they appear. */
function colourOf(name: string): string | undefined {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return NAME_COLOURS[hash % NAME_COLOURS.length];
}

/**
 * A Discord-style chat: the channel header as written, each author's run of messages under one round
 * avatar and coloured name, system lines, and the input bar's placeholder as static text. Message and
 * system lines go through `Lines`/`RichText`, so inline marks, translation notes and footnote markers work
 * as in any other block. Used for the `discord` block and for chats inside forum posts and social posts.
 */
export function Discord({ chat, attrs }: { chat: DiscordChat; attrs?: UnitAttrs }) {
  return (
    <div className={styles.discord} {...attrs}>
      {chat.title && <div className={styles.dcHead}>{chat.title}</div>}
      {chat.items.map((item, index) =>
        item.k === "msg" ? (
          // The colour class sets the colour the avatar and the name both use.
          <div className={cx(styles.dcMsg, colourOf(item.name))} key={index} data-p={index}>
            <div className={styles.dcAv} aria-hidden="true">
              {Array.from(item.name.trim())[0] ?? "?"}
            </div>
            <div className={styles.dcName}>
              <b>{item.name}</b>
            </div>
            <div className={styles.dcText}>
              <Lines lines={item.lines} />
            </div>
          </div>
        ) : (
          <div className={styles.dcSys} key={index} data-p={index}>
            <RichText runs={item.c} />
          </div>
        ),
      )}
      {chat.input && <div className={styles.dcInput}>{chat.input}</div>}
    </div>
  );
}
