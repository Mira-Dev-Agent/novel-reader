/**
 * Root component: applies the reading settings to the document, starts syncing, and picks the page for the
 * current address. Novel slugs are resolved through the library, so an alias or an unknown slug is replaced
 * in the address bar by the novel's own slug or by the library.
 *
 * While the account is refused (src/state/denial.ts) only the denial screen renders, never a page or a
 * downloaded copy. On load in that state, or while the denial state is unsure, the server is asked whether
 * the account is allowed, and again on reconnecting while that still holds. The pages are mounted afresh once
 * the refusal clears, so they load everything again rather than keep the refusal they got.
 *
 * While the pages show, the Android app's daily update check runs on load and whenever the page becomes
 * visible again (checkDaily itself limits it to once a day, inside the app only).
 *
 * It also follows the sign-in session (src/state/session.ts): an expired session is renewed quietly when it
 * can be, and once it is, the outbox is drained and downloads stopped by the expiry start again (pages retry
 * their own loads through `useResource`).
 */
import { useEffect, type ReactNode } from "react";
import type { Lang, Library } from "@/shared/schema.ts";
import { findNovel } from "@/shared/content.ts";
import { checkDaily } from "@/src/appUpdate/state.ts";
import { Status } from "@/src/components/Status/Status.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { loadLibrary } from "@/src/lib/content.ts";
import { parseRoute, usePath } from "@/src/lib/router.tsx";
import { DownloadsPage } from "@/src/pages/DownloadsPage/DownloadsPage.tsx";
import { LibraryPage } from "@/src/pages/LibraryPage/LibraryPage.tsx";
import { downloads } from "@/src/offline/downloads.ts";
import { downloadsEnabled } from "@/src/offline/enabled.ts";
import { getDenial, useDenied } from "@/src/state/denial.ts";
import { LibraryContext } from "@/src/state/library.ts";
import { getSession } from "@/src/state/session.ts";
import { positions } from "@/src/state/readingPositions.ts";
import { store, useView } from "@/src/state/store.ts";
import { Denied } from "@/src/app/Denied.tsx";
import { Frame } from "@/src/app/Frame.tsx";
import { NovelRoute } from "@/src/app/NovelRoute.tsx";
import { Redirect } from "@/src/app/Redirect.tsx";
import { useApplySettings, useDocumentLang } from "@/src/app/useApplySettings.ts";

export function App() {
  const view = useView();
  useApplySettings(view.settings);
  useEffect(() => store.start(), []);
  useEffect(() => positions.start(), []);
  useEffect(() => {
    const session = getSession();
    const stop = session.start();
    const unsubscribe = session.onRenewed(() => {
      void store.wake();
      void positions.wake();
      // Download jobs only ever run inside the Android app.
      if (downloadsEnabled()) downloads.resumeSessionStops();
    });
    return () => {
      unsubscribe();
      stop();
    };
  }, []);
  const denied = useDenied();
  useEffect(() => {
    // Also while the denial state is unsure (the record unread or unreadable): an authorised answer unblocks
    // downloaded copies and sync. Checked again on reconnecting, since a page opened offline can't check on
    // load; `probe` shares a check already running, so repeated events send one request.
    const check = () => {
      if (getDenial().isBlocked() && navigator.onLine) void getDenial().probe();
    };
    check();
    addEventListener("online", check);
    return () => {
      removeEventListener("online", check);
    };
  }, []);
  if (denied) return <Denied lang={view.settings.lang} />;
  return <Reader lang={view.settings.lang} />;
}

/** The pages, once the account isn't refused. */
function Reader({ lang }: { lang: Lang }) {
  const route = parseRoute(usePath());
  const library = useResource("library", loadLibrary);
  // A novel's pages set the page language themselves (NovelRoute), from the manifest once it has loaded.
  const novelPage =
    library.status === "ok" &&
    route.page !== "library" &&
    route.page !== "downloads" &&
    findNovel(library.value, route.slug)?.canonical === true;
  useDocumentLang(lang, "ja", !novelPage);
  useEffect(() => {
    void checkDaily();
    const onVisible = () => {
      if (document.visibilityState === "visible") void checkDaily();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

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
    // Outside the Android app there are no downloads to manage, so the address shows the library.
    if (route.page === "downloads")
      return downloadsEnabled() ? <DownloadsPage library={value} /> : <LibraryPage library={value} />;
    const found = findNovel(value, route.slug);
    if (!found) return <Redirect to={{ page: "library" }} />;
    if (!found.canonical) return <Redirect to={{ ...route, slug: found.entry.slug }} />;
    return <NovelRoute route={route} entry={found.entry} lang={lang} />;
  }
}
