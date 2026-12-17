import { log, errorName } from "@/src/lib/diagnostics.ts";
/**
 * Registers the service worker (production builds only) and tracks whether a newer build is waiting.
 *
 * A new build's worker installs in the background and then waits, so a page that is open never switches to new
 * code underneath the reader. Once one is waiting, `useUpdateReady` turns true and the page offers Reload:
 * `applyUpdate` tells the waiting worker to take over (SKIP_WAITING) and the page reloads when it does
 * (`controllerchange`), so the reload runs the new build from the new worker's cache.
 *
 * Other open pages of the app see the same `controllerchange` without having asked for it; they are now
 * served by the new worker while running the old code, so they offer Reload as well instead of reloading
 * under the reader. The first install also takes control of the open page (the worker claims it), which is
 * not an update and is ignored.
 *
 * While the app stays open (an installed app can run for days), the worker script is checked for updates
 * whenever the page becomes visible again, at most once an hour.
 *
 * When the Worker refuses this build as too old, `requireUpdate` checks for a newer build at once and switches
 * to it as soon as it is ready, without waiting for the reader to press Reload.
 */
import { useSyncExternalStore } from "react";
import { SKIP_WAITING } from "@/src/sw/routing.ts";

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** If the waiting worker hasn't taken over by then (it was replaced or failed), the page reloads anyway. */
const TAKEOVER_TIMEOUT_MS = 5_000;
/** Session key and spacing of the plain reloads `requireUpdate` falls back to, so they can't repeat in a loop. */
const FORCED_RELOAD_KEY = "novel-reader:forced-reload";
const FORCED_RELOAD_INTERVAL_MS = 10 * 60 * 1000;

let ready = false;
let waiting: ServiceWorker | null = null;
/** A build switch in progress: the waiting worker was told to take over; `forced` when requireUpdate started it. */
let takeover: { forced: boolean } | null = null;
let forced = false;
let checking = false;
let registered: Promise<ServiceWorkerRegistration> | null = null;
const listeners = new Set<() => void>();

function setReady(): void {
  log("updates", "worker ready");
  if (ready) return;
  ready = true;
  for (const listener of listeners) listener();
  if (forced) startUpdate(true);
}

/** Checks for changes that exist only in this page, by the name of the store that registered each. */
const unsavedChecks = new Map<string, () => boolean>();
const unsaved = () => [...unsavedChecks.values()].some((check) => check());

/**
 * Registers a store's check for changes that exist only in this page. Reloads that `requireUpdate` starts wait while
 * any registered check returns true (the next refusal asks again); the reader's own Reload doesn't. A later call with
 * the same `name` replaces that store's check; other stores' checks stay.
 */
export function holdForcedReloadWhile(check: () => boolean, name = "sync"): void {
  unsavedChecks.set(name, check);
}

/** Reloads, unless a forced reload would lose unsaved changes; true when it reloaded. */
function reload(forcedCall: boolean): boolean {
  if (forcedCall && unsaved()) return false;
  log("updates", "worker reload", {}, "info", true);
  location.reload();
  return true;
}

/** Starts the service worker. Safe to call once at startup; does nothing without service worker support. */
export function startServiceWorker(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  log("updates", "register worker");
  const container = navigator.serviceWorker;
  // Pages loaded before any worker existed have no controller; their first controller is not an update.
  let hadController = container.controller !== null;

  container.addEventListener("controllerchange", () => {
    if (takeover) {
      const started = takeover;
      takeover = null;
      // The new worker controls the page now; if the reload is held, the page offers Reload like any other.
      if (!reload(started.forced)) setReady();
      return;
    }
    if (hadController) setReady();
    hadController = true;
  });

  registered = container.register("/sw.js", { scope: "/", updateViaCache: "none" });
  void registered.then(
    (registration) => {
      log("updates", "registered");
      const watch = (worker: ServiceWorker | null) => {
        if (!worker) return;
        const check = () => {
          // "installed" with a controller present means it is waiting behind the build serving this page.
          if (worker.state === "installed" && container.controller) {
            waiting = worker;
            setReady();
          }
        };
        check();
        worker.addEventListener("statechange", check);
      };
      watch(registration.waiting);
      watch(registration.installing);
      registration.addEventListener("updatefound", () => {
        watch(registration.installing);
      });

      let lastCheck = Date.now();
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible" || Date.now() - lastCheck < UPDATE_CHECK_INTERVAL_MS)
          return;
        lastCheck = Date.now();
        // A failed check (offline, signed out) is retried on a later visit.
        log("updates", "worker check");
        void registration.update().then(
          () => {
            log("updates", "worker checked");
          },
          (error: unknown) => {
            log("updates", "worker check failed", { error: errorName(error) }, "warn");
          },
        );
      });
    },
    (error: unknown) => {
      // requireUpdate falls back to a plain reload without a registration.
      log("updates", "registration failed", { error: errorName(error) }, "warn");
      registered = null;
      console.warn("Service worker registration failed", error);
    },
  );
}

/** Switches to the waiting build and reloads; with nothing waiting (another page already switched), reloads. */
export function applyUpdate(): void {
  startUpdate(false);
}

function startUpdate(forcedCall: boolean): void {
  // One switch at a time: a second request while one is in progress would post again and arm another timer.
  if (takeover) return;
  if (waiting && waiting.state === "installed") {
    if (forcedCall && unsaved()) return;
    const started = (takeover = { forced: forcedCall });
    waiting.postMessage({ type: SKIP_WAITING });
    setTimeout(() => {
      if (takeover !== started) return;
      takeover = null;
      reload(started.forced);
    }, TAKEOVER_TIMEOUT_MS);
  } else reload(forcedCall);
}

/**
 * The server refused this build as too old: switches to a newer build as soon as one is ready, checking for
 * it now. Without a service worker, or when the check finds none, the page reloads (at most once per
 * FORCED_RELOAD_INTERVAL_MS per session, so an unchanged build can't reload in a loop). Callers ask again on
 * each refusal, so a failed check or a reload held back by that spacing is retried by a later one.
 */
export function requireUpdate(): void {
  forced = true;
  if (ready) {
    startUpdate(true);
    return;
  }
  if (!registered) {
    reloadOnce();
    return;
  }
  if (checking) return;
  checking = true;
  registered
    .then((registration) => registration.update().then(() => registration))
    .then(
      // A worker still installing calls setReady, which switches to it, once it is ready.
      (registration) => {
        if (!ready && !registration.installing && !registration.waiting) reloadOnce();
      },
      // Offline, signed out or not registered: the next refusal checks again.
      () => undefined,
    )
    .finally(() => {
      checking = false;
    });
}

function reloadOnce(): void {
  // Checked before the spacing is used up, so a held reload doesn't delay the next attempt.
  if (unsaved()) return;
  try {
    const last = Number(sessionStorage.getItem(FORCED_RELOAD_KEY) ?? 0);
    if (Date.now() - last < FORCED_RELOAD_INTERVAL_MS) return;
    sessionStorage.setItem(FORCED_RELOAD_KEY, String(Date.now()));
  } catch {
    return;
  }
  log("updates", "forced reload", {}, "info", true);
  location.reload();
}

/** True once a newer build is ready to use. */
export function useUpdateReady(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => ready,
  );
}
