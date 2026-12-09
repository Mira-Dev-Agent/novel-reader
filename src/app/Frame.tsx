import type { ReactNode } from "react";
import type { Lang } from "@/shared/schema.ts";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { strings } from "@/src/lib/i18n.ts";

/** Page shell for the load and error states shown before a page's data is available. */
export function Frame({ lang, children }: { lang: Lang; children: ReactNode }) {
  return (
    <>
      <TopBar title={strings(lang).library} home />
      <section className="page">{children}</section>
    </>
  );
}
