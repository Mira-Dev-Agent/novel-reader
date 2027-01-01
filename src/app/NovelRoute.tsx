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
import { Redirect } from "@/src/app/Redirect.tsx";

/**
 * Loads a novel's manifest for the slug in the address, then shows its contents page or the requested chapter.
 * The library isn't needed: `entry`, the novel's library entry when the library has loaded and lists it, only
 * supplies the original language and tagline until the manifest arrives. The novel's original language comes
 * from the manifest once it has loaded, so the page's interface language, `<html lang>` and its content always
 * agree with the text shown, even when a cached library entry is older.
 *
 * A slug with no manifest (404) that the library doesn't list may be an alias the library hasn't mapped yet, so
 * while the library is still loading (`libraryPending`) it shows as loading; after that the address is replaced
 * by the library page's. A novel the library lists whose manifest is missing shows the load error.
 */
export function NovelRoute({
  route,
  entry,
  libraryPending,
  lang,
}: {
  route: Extract<Route, { page: "novel" | "chapter" }>;
  entry: LibraryEntry | undefined;
  libraryPending: boolean;
  lang: Lang;
}) {
  const manifest = useResource(route.slug, () => loadManifest(route.slug));
  const original = originalTag(manifest.status === "ok" ? manifest.value : entry);
  const ui = interfaceLang(lang, original);
  useDocumentLang(ui, original);
  return <OriginalContext value={original}>{page()}</OriginalContext>;

  function page() {
    const unknown = manifest.status === "error" && manifest.error.kind === "missing" && !entry;
    if (unknown && !libraryPending) return <Redirect to={{ page: "library" }} />;
    if (manifest.status !== "ok")
      return (
        <Frame>
          <Status
            lang={ui}
            {...(manifest.status === "error" && !unknown
              ? { error: manifest.error, retry: manifest.retry }
              : {})}
          />
        </Frame>
      );
    if (route.page === "novel") return <NovelPage entry={entry} novel={manifest.value} />;
    return <ChapterPage novel={manifest.value} id={route.id} />;
  }
}
