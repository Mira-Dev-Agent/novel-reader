/**
 * Root component: applies the reading settings to the document, starts syncing, and picks the page for the
 * current address. Novel slugs are resolved through the library, so an alias or an unknown slug is replaced
 * in the address bar by the novel's own slug or by the library.
 */
import { useEffect, useLayoutEffect } from "react";
import { findNovel } from "../shared/content.ts";
import type { Lang } from "../shared/schema.ts";
import type { Settings } from "../shared/sync.ts";
import { loadLibrary, loadManifest } from "./content.ts";
import { strings } from "./i18n.ts";
import { ChapterPage } from "./pages/ChapterPage.tsx";
import { LibraryPage } from "./pages/LibraryPage.tsx";
import { NovelPage } from "./pages/NovelPage.tsx";
import { navigate, parseRoute, routePath, usePath, type Route } from "./router.tsx";
import { store, useView } from "./store.ts";
import { Status, TopBar } from "./ui.tsx";
import { useResource } from "./useResource.ts";

function useApplySettings(settings: Settings): void {
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (settings.theme === "system") delete root.dataset.theme;
    else root.dataset.theme = settings.theme;
    root.dataset.font = settings.font;
    root.style.setProperty("--size", `${String(settings.size)}px`);
    root.style.setProperty("--leading", settings.leading);
    root.lang = settings.lang;
  }, [settings]);
}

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

function NovelRoute({
  route,
  entry,
  lang,
}: {
  route: Extract<Route, { page: "novel" | "chapter" }>;
  entry: Parameters<typeof NovelPage>[0]["entry"];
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

/** Replaces the address with the given route; used for aliases and unknown novels. */
function Redirect({ to }: { to: Route }) {
  const path = routePath(to);
  useEffect(() => {
    navigate(path, true);
  }, [path]);
  return null;
}

function Frame({ lang, children }: { lang: Lang; children: React.ReactNode }) {
  return (
    <>
      <TopBar title={strings(lang).library} home />
      <section className="page">{children}</section>
    </>
  );
}
