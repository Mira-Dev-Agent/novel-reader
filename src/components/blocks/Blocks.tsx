/**
 * Renders a chapter's content blocks. With `section`, each block is marked with its place among the section's
 * reading units (shared/units.ts), which reading positions are found by (src/lib/readingUnits.ts).
 */
import type { Block, Lang } from "@/shared/schema.ts";
import type { Section } from "@/shared/units.ts";
import { BlockView } from "@/src/components/blocks/BlockView.tsx";

export function Blocks({
  blocks,
  lang,
  section,
}: {
  blocks: readonly Block[];
  lang: Lang;
  section?: Section;
}) {
  return (
    <>
      {blocks.map((block, index) => (
        <BlockView
          key={index}
          block={block}
          lang={lang}
          {...(section ? { unit: { section, block: index } } : {})}
        />
      ))}
    </>
  );
}
