import type { ReactNode } from "react";
import { PageShell } from "@/src/components/PageShell/PageShell.tsx";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";
import { APP_NAME } from "@/src/lib/i18n.ts";

/** Page shell for the load and error states shown before a page's data is available. */
export function Frame({ children }: { children: ReactNode }) {
  return (
    <PageShell bar={<TopBar title={APP_NAME} />}>
      <section className="page">{children}</section>
    </PageShell>
  );
}
