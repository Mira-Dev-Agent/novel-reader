import type { CSSProperties } from "react";
import type { SuperChat as SuperChatMsg } from "@/shared/schema.ts";
import { Lines } from "@/src/components/blocks/Lines.tsx";
import { safeColor } from "@/src/lib/safe.ts";
import styles from "@/src/components/blocks/blocks.module.css";

/** A Super Chat: name and amount on a header in the tier's colour, the message on a lighter tint of it. */
/** A super chat; `part` is its index in the chat when the chat is a marked block (unitAttrs.ts). */
export function SuperChat({ msg, part }: { msg: SuperChatMsg; part?: number }) {
  // Only #rrggbb colours reach the CSS variables; without one the stylesheet's defaults apply.
  const style = { "--sc": safeColor(msg.color), "--sc-text": safeColor(msg.textColor) } as CSSProperties;
  return (
    <div className={styles.sc} style={style} data-p={part}>
      <div className={styles.scHead}>
        <span>{msg.name}</span>
        <span>{msg.amount}</span>
      </div>
      {msg.text && (
        <div className={styles.scBody}>
          <Lines lines={msg.text} />
        </div>
      )}
    </div>
  );
}
