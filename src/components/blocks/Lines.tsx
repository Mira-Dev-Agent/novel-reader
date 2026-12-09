import { Fragment } from "react";
import type { Rich } from "@/shared/schema.ts";
import { RichText } from "@/src/components/blocks/RichText.tsx";

/** Several lines of inline text separated by line breaks. */
export function Lines({ lines }: { lines: readonly Rich[] }) {
  return (
    <>
      {lines.map((line, index) => (
        <Fragment key={index}>
          {index > 0 && <br />}
          <RichText runs={line} />
        </Fragment>
      ))}
    </>
  );
}
