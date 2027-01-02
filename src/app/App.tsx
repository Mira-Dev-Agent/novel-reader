/**
 * Root component: applies the reading settings to the document, starts syncing, and picks the page for the
 * current address.
 *
 * The library (library.json) only lists novels for the library page and the site menu, and maps old slugs
 * (aliases) to current ones. Nothing else waits for it: the Downloads page and a novel's pages render whether it
 * has loaded, failed or is still loading, and a novel's pages load the novel from the slug in the address
 * (NovelRoute). Once the library has loaded, an alias in the address is replaced by the novel's own slug. Each
 * page renders inside an error boundary (Contain), so a content file that breaks the format stops only the page
 * showing it, never the app around it.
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
import { useEffect, useMemo, type ReactNode } from "react";
import type { Lang } from "@/shared/schema.ts";
import { LIBRARY_KEY, findNovel, manifestKey, usableLibrary } from "@/shared/content.ts";
import { checkDaily } from "@/src/appUpdate/state.ts";
import { CantShow, Contain } from "@/src/components/Contain/Contain.tsx";
import { SessionAnnouncer } from "@/src/components/SessionNotice/SessionNotice.tsx";
import { Status } from "@/src/components/Status/Status.tsx";
import { useResource } from "@/src/hooks/useResource.ts";
import { forgetContent, keepSnapshot, loadLibrary } from "@/src/lib/content.ts";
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
  // The expiry announcer sits above both branches, so it stays mounted (and starts empty) whichever one shows:
  // the denial screen's top bar also offers Sign in again.
  return (
    <>
      <SessionAnnouncer />
      {denied ? <Denied lang={view.settings.lang} /> : <Reader lang={view.settings.lang} />}
    </>
  );
}

/** The pages, once the account isn't refused. */
function Reader({ lang }: { lang: Lang }) {
  const path = usePath();
  const route = parseRoute(path);
  const library = useResource("library", loadLibrary);
  // Only entries the app can list and link to (usableLibrary), so a broken entry hides only itself.
  const loaded = library.status === "ok" ? library.value : null;
  const listed = useMemo(() => (loaded ? usableLibrary(loaded) : null), [loaded]);
  // Routes resolve against the library as loaded (findNovel passes over broken entries itself), not the display
  // list, so an exact slug whose entry can't be listed still wins over another entry's alias.
  const found =
    loaded && (route.page === "novel" || route.page === "chapter") ? findNovel(loaded, route.slug) : null;
  const alias = found !== null && !found.canonical;
  // The library's entries are shown one by one inside their own boundaries, so a library that reads at all is kept
  // as the offline snapshot once the app has rendered with it.
  useEffect(() => {
    if (listed) keepSnapshot(LIBRARY_KEY);
  }, [listed]);
  // A novel's pages set the page language themselves (NovelRoute), from the manifest once it has loaded.
  const novelPage = (route.page === "novel" || route.page === "chapter") && !alias;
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

  // The library is shared through context so the site menu in every page's top bar can list the novels.
  return (
    <LibraryContext value={listed ?? (library.status === "error" ? "error" : "loading")}>
      <Contain
        area="page"
        resetKey={path}
        onRetry={() => {
          if (route.page === "novel" || route.page === "chapter") forgetContent(manifestKey(route.slug));
        }}
        fallback={(retry) => (
          <Frame>
            <CantShow lang={lang} retry={retry} />
          </Frame>
        )}
      >
        {page()}
      </Contain>
    </LibraryContext>
  );

  function libraryPage(): ReactNode {
    if (listed) return <LibraryPage library={listed} />;
    return (
      <Frame>
        <Status
          lang={lang}
          {...(library.status === "error" ? { error: library.error, retry: library.retry } : {})}
        />
      </Frame>
    );
  }

  function page(): ReactNode {
    if (route.page === "library") return libraryPage();
    // Outside the Android app there are no downloads to manage, so the address shows the library.
    if (route.page === "downloads")
      return downloadsEnabled() ? <DownloadsPage library={listed} /> : libraryPage();
    if (found && alias) return <Redirect to={{ ...route, slug: found.entry.slug }} />;
    return (
      <NovelRoute
        route={route}
        entry={listed?.novels.find((novel) => novel.slug === found?.entry.slug)}
        libraryPending={library.status === "loading"}
        lang={lang}
      />
    );
  }
}
