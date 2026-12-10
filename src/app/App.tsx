/**
 * Root component: applies the reading settings to the document, starts syncing, and picks the page for the
 * current address. Novel slugs are resolved through the library, so an alias or an unknown slug is replaced
 * in the address bar by the novel's own slug or by the library.
 */
import { useEffect, type ReactNode } from "react";
import type { Library } from "@/shared/schema.ts";
import { findNovel } from "@/shared/content.ts";
import { Status } from "@/src/components/Status/Status.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadLibrary } from "@/src/lib/content.ts";
import { parseRoute, usePath } from "@/src/lib/router.tsx";
import { DownloadsPage } from "@/src/pages/DownloadsPage/DownloadsPage.tsx";
import { LibraryPage } from "@/src/pages/LibraryPage/LibraryPage.tsx";
import { LibraryContext } from "@/src/state/library.ts";
import { store, useView } from "@/src/state/store.ts";
import { Frame } from "@/src/app/Frame.tsx";
import { NovelRoute } from "@/src/app/NovelRoute.tsx";
import { Redirect } from "@/src/app/Redirect.tsx";
import { useApplySettings } from "@/src/app/useApplySettings.ts";

export function App() {
  const view = useView();
  useApplySettings(view.settings);
  useEffect(() => store.start(), []);
  const route = parseRoute(usePath());
  const library = useResource("library", loadLibrary);
  const lang = view.settings.lang;

  if (library.status !== "ok")
    return (
      <LibraryContext value={library.status}>
        <Frame>
          <Status
            lang={lang}
            {...(library.status === "error" ? { error: library.error, retry: library.retry } : {})}
          />
        </Frame>
      </LibraryContext>
    );
  // The library is shared through context so the site menu in every page's top bar can list the novels.
  return <LibraryContext value={library.value}>{page(library.value)}</LibraryContext>;

  function page(value: Library): ReactNode {
    if (route.page === "library") return <LibraryPage library={value} />;
    if (route.page === "downloads") return <DownloadsPage library={value} />;
    const found = findNovel(value, route.slug);
    if (!found) return <Redirect to={{ page: "library" }} />;
    if (!found.canonical) return <Redirect to={{ ...route, slug: found.entry.slug }} />;
    return <NovelRoute route={route} entry={found.entry} lang={lang} />;
  }
}
