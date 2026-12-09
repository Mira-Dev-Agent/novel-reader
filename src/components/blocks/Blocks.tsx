/** Renders a chapter's content blocks. */
import type { Block, Lang } from "@/shared/schema.ts";
import { BlockView } from "@/src/components/blocks/BlockView.tsx";

export function Blocks({ blocks, lang }: { blocks: readonly Block[]; lang: Lang }) {
  return (
    <>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} lang={lang} />
      ))}
    </>
  );
}
