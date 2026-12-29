import type { Lang, LibraryEntry } from "@/shared/schema.ts";
import { Status } from "@/src/components/Status/Status.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadManifest } from "@/src/lib/content.ts";
import { interfaceLang, originalTag } from "@/src/lib/original.ts";
import { OriginalContext } from "@/src/state/original.ts";
import { useDocumentLang } from "@/src/app/useApplySettings.ts";
import type { Route } from "@/src/lib/router.tsx";
import { ChapterPage } from "@/src/pages/ChapterPage/ChapterPage.tsx";
import { NovelPage } from "@/src/pages/NovelPage/NovelPage.tsx";
import { Frame } from "@/src/app/Frame.tsx";

/**
 * Loads a novel's manifest, then shows its contents page or the requested chapter. The novel's original language
 * comes from the manifest once it has loaded (the library entry until then), so the page's interface language,
 * `<html lang>` and its content always agree with the text shown, even when a cached library entry is older.
 */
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
  const original = originalTag(manifest.status === "ok" ? manifest.value : entry);
  const ui = interfaceLang(lang, original);
  useDocumentLang(ui, original);
  return <OriginalContext value={original}>{page()}</OriginalContext>;

  function page() {
    if (manifest.status !== "ok")
      return (
        <Frame>
          <Status
            lang={ui}
            {...(manifest.status === "error" ? { error: manifest.error, retry: manifest.retry } : {})}
          />
        </Frame>
      );
    if (route.page === "novel") return <NovelPage entry={entry} novel={manifest.value} />;
    return <ChapterPage novel={manifest.value} id={route.id} />;
  }
}
