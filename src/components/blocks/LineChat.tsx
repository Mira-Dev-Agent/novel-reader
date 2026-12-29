import type { UnitAttrs } from "@/src/components/blocks/unitAttrs.ts";
import type { Block, Lang } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { Lines } from "@/src/components/blocks/Lines.tsx";
import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/components/blocks/blocks.module.css";

/**
 * A LINE-style phone chat screen: the correspondent's name in the header bar, their bubbles on the left,
 * the phone owner's bubbles on the right with any read mark beside them, and the input bar when the screen
 * shows one. Bubble lines go through `Lines`, so inline marks, translation notes and footnote markers work
 * as in any other block.
 */
export function LineChat({
  block,
  lang,
  attrs,
}: {
  block: Extract<Block, { t: "line" }>;
  lang: Lang;
  attrs?: UnitAttrs;
}) {
  const t = strings(lang);
  return (
    <div className={styles.line} {...attrs}>
      {block.title && <div className={styles.lnHead}>{block.title}</div>}
      <div className={styles.lnBody}>
        {block.items.map((item, index) => (
          <div className={cx(styles.lnRow, item.side === "out" && styles.lnOut)} key={index} data-p={index}>
            {item.side === "out" && item.read && <span className={styles.lnRead}>{item.read}</span>}
            <div className={styles.lnBubble}>
              {/* Names the sender for screen readers, which can't see which side a bubble sits on. A chat title is
                  the chapter's own text, so only the generic "Me" and "Them" carry the interface language. */}
              <span className={styles.srOnly} lang={item.side === "out" || !block.title ? lang : undefined}>
                {item.side === "out" ? t.lineMine : t.lineFrom(block.title)}
              </span>
              <Lines lines={item.lines} />
            </div>
          </div>
        ))}
      </div>
      {/* The input bar is shown as a picture of the app, not a control. */}
      {block.bar && (
        <div className={styles.lnBar} aria-hidden="true">
          <span>＋</span>
          <span className={styles.lnField} />
        </div>
      )}
    </div>
  );
}
