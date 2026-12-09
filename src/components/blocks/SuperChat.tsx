import type { CSSProperties } from "react";
import type { SuperChat as SuperChatMsg } from "../../../shared/schema.ts";
import { Lines } from "./Lines.tsx";

/** A Super Chat: name and amount on a header in the tier's colour, the message on a lighter tint of it. */
export function SuperChat({ msg }: { msg: SuperChatMsg }) {
  const style = { "--sc": msg.color, "--sc-text": msg.textColor } as CSSProperties;
  return (
    <div className="sc" style={style}>
      <div className="sc-head">
        <span className="sc-name">{msg.name}</span>
        <span className="sc-amount">{msg.amount}</span>
      </div>
      {msg.text && (
        <div className="sc-body">
          <Lines lines={msg.text} />
        </div>
      )}
    </div>
  );
}
