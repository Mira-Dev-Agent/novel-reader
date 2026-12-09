import type { CSSProperties } from "react";
import type { SuperChat as SuperChatMsg } from "@/shared/schema.ts";
import { Lines } from "@/src/components/blocks/Lines.tsx";
import styles from "@/src/components/blocks/blocks.module.css";

/** A Super Chat: name and amount on a header in the tier's colour, the message on a lighter tint of it. */
export function SuperChat({ msg }: { msg: SuperChatMsg }) {
  const style = { "--sc": msg.color, "--sc-text": msg.textColor } as CSSProperties;
  return (
    <div className={styles.sc} style={style}>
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
