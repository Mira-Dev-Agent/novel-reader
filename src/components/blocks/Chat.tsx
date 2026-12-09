import type { ChatMsg } from "@shared/schema.ts";
import { RichText } from "@/components/blocks/RichText.tsx";
import { SuperChat } from "@/components/blocks/SuperChat.tsx";
import styles from "@/components/blocks/blocks.module.css";

/** One live-chat message: plain inline text or a Super Chat. */
export function ChatMessage({ msg }: { msg: ChatMsg }) {
  if (Array.isArray(msg))
    return (
      <div className={styles.msg}>
        <RichText runs={msg} />
      </div>
    );
  return <SuperChat msg={msg} />;
}
