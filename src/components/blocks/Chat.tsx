import type { ChatMsg } from "@/shared/schema.ts";
import { RichText } from "@/src/components/blocks/RichText.tsx";
import { SuperChat } from "@/src/components/blocks/SuperChat.tsx";
import styles from "@/src/components/blocks/blocks.module.css";

/** One live-chat message: plain inline text or a Super Chat. */
/** One chat message; `part` is its index in the chat when the chat is a marked block (unitAttrs.ts). */
export function ChatMessage({ msg, part }: { msg: ChatMsg; part?: number }) {
  if (Array.isArray(msg))
    return (
      <div className={styles.msg} data-p={part}>
        <RichText runs={msg} />
      </div>
    );
  return <SuperChat msg={msg} {...(part === undefined ? {} : { part })} />;
}
