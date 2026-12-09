import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { Status } from "@/src/components/Status/Status.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadManifest } from "@/src/lib/content.ts";
import type { Route } from "@/src/lib/router.tsx";
import { ChapterPage } from "@/src/pages/ChapterPage/ChapterPage.tsx";
import { NovelPage } from "@/src/pages/NovelPage/NovelPage.tsx";
import { Frame } from "@/src/app/Frame.tsx";

/** Loads a novel's manifest, then shows its contents page or the requested chapter. */
export function NovelRoute({
  route,
  entry,
  lang,
}: {
  route: Extract<Route, { page: "novel" | "chapter" }>;
  entry: LibraryEntry;
  lang: Lang;
}) {
  const manifest = useResource(entry.slug, () => loadManifest(entry.slug));
  if (manifest.status !== "ok")
    return (
      <Frame lang={lang}>
        <Status
          lang={lang}
          {...(manifest.status === "error" ? { error: manifest.error, retry: manifest.retry } : {})}
        />
      </Frame>
    );
  if (route.page === "novel") return <NovelPage entry={entry} novel={manifest.value} />;
  return <ChapterPage novel={manifest.value} id={route.id} />;
}
