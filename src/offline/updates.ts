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
let requested = false;
let forced = false;
let checking = false;
let registered: Promise<ServiceWorkerRegistration> | null = null;
const listeners = new Set<() => void>();

function setReady(): void {
  if (ready) return;
  ready = true;
  for (const listener of listeners) listener();
  if (forced) applyUpdate();
}

/** Starts the service worker. Safe to call once at startup; does nothing without service worker support. */
export function startServiceWorker(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  const container = navigator.serviceWorker;
  // Pages loaded before any worker existed have no controller; their first controller is not an update.
  let hadController = container.controller !== null;

  container.addEventListener("controllerchange", () => {
    if (requested) {
      location.reload();
      return;
    }
    if (hadController) setReady();
    hadController = true;
  });

  registered = container.register("/sw.js", { scope: "/", updateViaCache: "none" });
  void registered.then(
    (registration) => {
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
        registration.update().catch(() => undefined);
      });
    },
    (error: unknown) => {
      console.warn("Service worker registration failed", error);
    },
  );
}

/** Switches to the waiting build and reloads; with nothing waiting (another page already switched), reloads. */
export function applyUpdate(): void {
  if (waiting && waiting.state === "installed") {
    requested = true;
    waiting.postMessage({ type: SKIP_WAITING });
    setTimeout(() => {
      location.reload();
    }, TAKEOVER_TIMEOUT_MS);
  } else location.reload();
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
    applyUpdate();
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
  try {
    const last = Number(sessionStorage.getItem(FORCED_RELOAD_KEY) ?? 0);
    if (Date.now() - last < FORCED_RELOAD_INTERVAL_MS) return;
    sessionStorage.setItem(FORCED_RELOAD_KEY, String(Date.now()));
  } catch {
    return;
  }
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
