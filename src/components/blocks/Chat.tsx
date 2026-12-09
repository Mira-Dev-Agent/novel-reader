import type { ChatMsg } from "../../../shared/schema.ts";
import { RichText } from "./RichText.tsx";
import { SuperChat } from "./SuperChat.tsx";

/** One live-chat message: plain inline text or a Super Chat. */
export function ChatMessage({ msg }: { msg: ChatMsg }) {
  if (Array.isArray(msg))
    return (
      <div className="msg">
        <RichText runs={msg} />
      </div>
    );
  return <SuperChat msg={msg} />;
}
