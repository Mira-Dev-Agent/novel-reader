/**
 * Root component: applies the reading settings to the document, starts syncing, and picks the page for the
 * current address. Novel slugs are resolved through the library, so an alias or an unknown slug is replaced
 * in the address bar by the novel's own slug or by the library.
 */
import { useEffect } from "react";
import { findNovel } from "@/shared/content.ts";
import { Status } from "@/src/components/Status/Status.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadLibrary } from "@/src/lib/content.ts";
import { parseRoute, usePath } from "@/src/lib/router.tsx";
import { LibraryPage } from "@/src/pages/LibraryPage/LibraryPage.tsx";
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
      <Frame lang={lang}>
        <Status
          lang={lang}
          {...(library.status === "error" ? { error: library.error, retry: library.retry } : {})}
        />
      </Frame>
    );
  if (route.page === "library") return <LibraryPage library={library.value} />;

  const found = findNovel(library.value, route.slug);
  if (!found) return <Redirect to={{ page: "library" }} />;
  if (!found.canonical) return <Redirect to={{ ...route, slug: found.entry.slug }} />;
  return <NovelRoute route={route} entry={found.entry} lang={lang} />;
}
