import { log } from "@/src/lib/diagnostics.ts";
/**
 * Quiet renewal of the Cloudflare Access sign-in.
 *
 * The Access token for the reader expires after a while, and from then on Access refuses the app's API requests
 * (a 401, or a redirect to its sign-in page; see connection.ts). While the account's session at the Access team
 * domain is still valid, a navigation to the reader gets a fresh token without any sign-in screen: Access
 * redirects it to the team domain, which redirects straight back with the new token. `fetch` can't follow that
 * chain, but a frame can. So `renew`:
 * 1. installs a `message` listener, then adds a hidden iframe navigated to `/api/auth/renew?attempt=<id>`
 *    (shared/renew.ts). When the chain ends at the Worker, the page there posts `{ type, attempt }` to its
 *    parent;
 * 2. accepts only a message whose `origin` is the reader's, whose `source` is that iframe's window, and whose
 *    type and attempt id are this attempt's, so no other frame, window or earlier attempt can pass for it;
 * 3. waits at most `MESSAGE_TIMEOUT_MS` for it, then confirms with a bounded, uncached `GET /api/me`, which must
 *    answer 200 with exactly `{ "ok": true }`. Without the message the attempt can't succeed; a silent frame
 *    is checked once more only to catch a lost connection or an owner denial (`silentFrame`).
 * The frame, the timer and the listener are removed on every way out.
 *
 * Denials (denial.ts): renewal never clears one. Its requests don't go through `Denial.probe` or
 * `confirmAuthorised`: a success only says the session is back. A Worker `403 forbidden` it receives is
 * latched through `reportDenied`. It doesn't start while the page is denied or blocked (the denial record not
 * known), and a success that arrives after a denial was latched during the attempt is discarded.
 *
 * Across tabs:
 * - one attempt per page at a time; calls made while one runs share it;
 * - the attempt runs holding the Web Lock `RENEW_LOCK`, acquired within `LOCK_TIMEOUT_MS`. A tab that had to
 *   wait for it (another tab was renewing) first checks `/api/me` again, and renews only if the session is
 *   still expired;
 * - a failed attempt starts an "expiry episode", stored in localStorage (`EPISODE_KEY`, with an in-memory flag
 *   that covers storage that fails), during which no tab starts another attempt, so the tabs don't each open a
 *   frame that is bound to fail the same way. The episode ends with a successful renewal, a 2xx answer to an
 *   authenticated request (`reportAuthenticated`), or "Sign in again". So there is at most one
 *   automatic attempt per episode.
 * Renewal's own requests never report `session` through `reportConnection`, so they can't trigger renewal.
 *
 * Triggers: a request that reports an expired session (`observeReports`); the browser coming back online
 * while the session is known to be expired; and the page becoming visible after at least `HIDDEN_RECHECK_MS`
 * hidden, which checks `/api/me` once and renews only if that says expired. Nothing starts while offline. An
 * attempt during which the browser went offline (even briefly) never starts a cooldown; once it ends, one
 * fresh attempt replaces it if the page is online again with the session still expired.
 *
 * On success the connection state returns to online and the `onRenewed` handlers run, so work that failed on
 * the expired session and is still wanted is retried (the page on screen, sync, stopped downloads). On any
 * failure the connection state stays `session`, which keeps the "Sign in again" notice.
 */
import { useSyncExternalStore } from "react";
import { RENEW_PATH, RENEWED_MESSAGE } from "@/shared/renew.ts";
import { DeadlineError, withDeadline } from "@/src/lib/deadline.ts";
import { API_HEADERS, refusalOf } from "@/src/lib/refusal.ts";
import { getConnection, isNetworkFailure, observeReports, showConnection } from "@/src/state/connection.ts";
import { getDenial, PROBE_PATH } from "@/src/state/denial.ts";

/** Web Lock held by the tab whose attempt runs. */
export const RENEW_LOCK = "novel-reader-session-renew";
/** localStorage key present while an expiry episode is in force; its value is the time it started. */
export const EPISODE_KEY = "novel-reader-session-episode";
/** How long the frame may take to post its message. */
export const MESSAGE_TIMEOUT_MS = 15_000;
/** How long one `/api/me` check may take, body included. */
export const CHECK_TIMEOUT_MS = 10_000;
/**
 * How long a tab waits for another tab's attempt to release the lock. Longer than one whole attempt (a check,
 * the frame and the confirming check), so a tab only gives up on a holder that is stuck.
 */
export const LOCK_TIMEOUT_MS = 45_000;
/** How long the page must have been hidden for becoming visible to check the session. */
export const HIDDEN_RECHECK_MS = 30 * 60_000;

/**
 * How an attempt ended:
 * - `renewed`: the session is valid again;
 * - `failed`: no valid message, or the confirming check didn't say ok; starts an expiry episode;
 * - `denied`: the server refused the account, or a denial was latched during the attempt;
 * - `offline`: a check couldn't reach the server;
 * - `busy`: another tab held the lock for longer than `LOCK_TIMEOUT_MS`;
 * - `skipped`: not started (offline, denied or blocked, or an episode in force).
 */
export type RenewOutcome = "renewed" | "failed" | "denied" | "offline" | "busy" | "skipped";

/** What one `/api/me` check found. */
type Check = "ok" | "session" | "denied" | "offline" | "failed";

/** The subset of the Web Locks API renewal uses. */
export interface RenewLocks {
  request: <T>(
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    task: (lock: unknown) => Promise<T>,
  ) => Promise<T>;
}

/** The hidden frame of one attempt. */
export interface RenewFrame {
  /** The frame's window, which the renewal page's message must come from. */
  source: MessageEventSource | null;
  remove: () => void;
}

/** Everything renewal touches outside itself, so tests can stand in for it. */
export interface SessionEnv {
  fetch: typeof fetch;
  locks: RenewLocks | null;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  /** The reader's origin, which the renewal page's message must come from. */
  origin: string;
  online: () => boolean;
  now: () => number;
  /** A fresh attempt id matching ATTEMPT_PATTERN in shared/renew.ts. */
  newAttempt: () => string;
  /** Adds the hidden frame navigated to `src`. */
  openFrame: (src: string) => RenewFrame;
  /** Listens to the page's `message` events; returns the unsubscribe. */
  listenMessages: (handler: (event: MessageEvent) => void) => () => void;
}

export class SessionRenewal {
  /** The attempt running in this page, shared by every call made meanwhile. */
  private running: Promise<RenewOutcome> | null = null;
  /** How many renewals succeeded in this page; work started before the newest one may be retried. */
  private renewals = 0;
  /** The episode flag used when localStorage fails (and kept alongside it, so a failed write still counts). */
  private memoryEpisode = false;
  /** When the page was last hidden; null while visible. */
  private hiddenAt: number | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly renewedHandlers = new Set<() => void>();
  /** The running attempt's flags; null between attempts. */
  private current: AttemptFlags | null = null;
  /**
   * Whether the session is known to have expired and not yet known to work again. Kept apart from the
   * connection state, which a request timing out or the browser's online event can change to `offline` or
   * `online` while the session is still expired. Set by a `session` report, an attempt starting, or a check
   * that finds the session expired; cleared by a renewal, an authenticated answer, or a check that says ok.
   */
  private expired = false;

  constructor(private readonly env: SessionEnv) {}

  /** Whether an attempt is running in this page. */
  isRenewing = (): boolean => this.running !== null;

  /** How many renewals have succeeded in this page. */
  renewalCount = (): number => this.renewals;

  /** Calls `listener` when an attempt starts or ends; returns the unsubscribe. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Calls `handler` after every successful renewal; returns the unsubscribe. */
  onRenewed(handler: () => void): () => void {
    this.renewedHandlers.add(handler);
    return () => this.renewedHandlers.delete(handler);
  }

  /** Whether an expiry episode is in force (in any tab, while localStorage works). */
  episodeActive(): boolean {
    if (this.memoryEpisode) return true;
    try {
      return this.env.storage?.getItem(EPISODE_KEY) != null;
    } catch {
      return false;
    }
  }

  /** Ends the expiry episode, in every tab while localStorage works. */
  endEpisode(): void {
    this.memoryEpisode = false;
    try {
      this.env.storage?.removeItem(EPISODE_KEY);
    } catch {
      // Storage unavailable: the in-memory flag is all there is.
    }
  }

  /**
   * Renews the session if it may: one attempt per page at a time, under the cross-tab lock. Resolves with how
   * it ended; never rejects.
   */
  renew(): Promise<RenewOutcome> {
    // Renewal is only asked for when the session has expired (a report, a check, or a caller that knows).
    // Recorded before joining a running attempt too: an authenticated answer may have cleared it meanwhile,
    // and the attempt's retry after an interruption reads it.
    this.expired = true;
    if (this.running) return this.running;
    if (!this.mayStart()) {
      log("session", "renewal skipped");
      return Promise.resolve("skipped");
    }
    log("session", "renewal start");
    const flags: AttemptFlags = { interrupted: false };
    this.current = flags;
    const running = this.attempt(flags)
      .catch((error: unknown) => {
        console.warn("Couldn't renew the sign-in", error);
        // Interrupted by going offline: the failure may be the lost connection's (a lock request rejecting
        // after it), so it counts as offline with no cooldown, like an interrupted attempt's own failure.
        if (flags.interrupted) return "offline" as const;
        // An unexpected failure (the lock API itself failing) counts like any other, so it isn't retried on
        // every request that reports the expiry.
        this.startEpisode();
        return "failed" as const;
      })
      .then((outcome) => {
        this.running = null;
        this.current = null;
        log("session", "renewal result", { status: outcome }, outcome === "renewed" ? "info" : "warn");
        this.settle(outcome);
        // The connection dropped during this attempt, so its failure says nothing about the sign-in and left no
        // cooldown. Requests that reconnected meanwhile joined it; one fresh attempt now replaces it. If the
        // page is still offline, the `online` event starts that attempt instead. `expired` rather than the
        // connection state decides, since a timeout or the online event may have replaced `session` there.
        if (flags.interrupted && outcome === "offline" && this.env.online() && this.expired)
          void this.renew();
        return outcome;
      });
    this.running = running;
    this.emit();
    return running;
  }

  /**
   * Starts following the triggers (see the file comment). Returns the function that stops following them.
   */
  start(target: EventTarget & { document?: Document } = window): () => void {
    const unobserve = observeReports((reported) => {
      if (reported === "session") void this.renew();
      // A 2xx to an authenticated request: the session works, so a failed renewal's cooldown is over. Merely
      // reaching the server (`online`: a 404, or a 503 before the token was checked) doesn't end it, or
      // alternating 503s and expiries would open a frame each time.
      else if (reported === "authenticated") {
        this.expired = false;
        if (this.episodeActive()) this.endEpisode();
      }
    });
    const onOnline = () => {
      if (this.expired || getConnection() === "session") void this.renew();
    };
    // Marks the running attempt as interrupted: its frame navigation or checks may have failed for want of a
    // connection, so its outcome can't count as a failed renewal.
    const onOffline = () => {
      if (this.current) this.current.interrupted = true;
    };
    const onStorage = (event: Event) => {
      // Another tab ended the episode; this tab's fallback flag ends with it.
      const { key, newValue } = event as StorageEvent;
      if ((key === EPISODE_KEY && newValue === null) || key === null) this.memoryEpisode = false;
    };
    const doc = target.document;
    const onVisibility = () => {
      if (!doc) return;
      void this.visibilityChanged(doc.visibilityState === "visible");
    };
    target.addEventListener("online", onOnline);
    target.addEventListener("offline", onOffline);
    target.addEventListener("storage", onStorage);
    doc?.addEventListener("visibilitychange", onVisibility);
    if (doc && doc.visibilityState !== "visible") this.hiddenAt = this.env.now();
    return () => {
      unobserve();
      target.removeEventListener("online", onOnline);
      target.removeEventListener("offline", onOffline);
      target.removeEventListener("storage", onStorage);
      doc?.removeEventListener("visibilitychange", onVisibility);
    };
  }

  /**
   * The page became hidden or visible. Becoming visible after at least `HIDDEN_RECHECK_MS` hidden checks the
   * session once (not the denial probe) and renews only if it has expired.
   */
  visibilityChanged(visible: boolean): Promise<void> {
    if (!visible) {
      this.hiddenAt ??= this.env.now();
      return Promise.resolve();
    }
    const hiddenAt = this.hiddenAt;
    this.hiddenAt = null;
    if (hiddenAt === null || this.env.now() - hiddenAt < HIDDEN_RECHECK_MS) return Promise.resolve();
    return this.recheck();
  }

  private async recheck(): Promise<void> {
    if (this.running || !this.allowedNow()) return;
    // The same guard as an attempt's: a denial latched while the check is out, even one cleared again
    // before it returns, voids its success, before either of the success's side effects.
    const watch = watchDenials();
    let check: Check;
    try {
      check = await this.check();
    } finally {
      watch.stop();
    }
    if (check === "ok") {
      if (watch.deniedSince()) return;
      // The session works. If the page was showing it as expired, that is over now.
      this.endEpisode();
      const wasExpired = this.expired || getConnection() === "session";
      this.expired = false;
      if (wasExpired) this.succeeded();
    } else if (check === "session") {
      showConnection("session");
      await this.renew();
    }
  }

  /** Online, not denied or blocked: renewal's preconditions apart from the episode. */
  private allowedNow(): boolean {
    const denial = getDenial();
    return this.env.online() && !denial.isDenied() && !denial.isBlocked();
  }

  private mayStart(): boolean {
    return this.allowedNow() && !this.episodeActive();
  }

  private async attempt(flags: AttemptFlags): Promise<RenewOutcome> {
    // Any denial latched while the attempt runs voids its success (see the file comment).
    const watch = watchDenials();
    try {
      const outcome = await this.underLock(async (waited) => {
        const result = await this.locked(waited);
        if (result !== "failed") return result;
        // Interrupted by going offline: not a failed renewal, so no cooldown (see `renew`).
        if (flags.interrupted) return "offline";
        // Recorded before the lock is released, so a tab waiting for it finds the episode when it gets it.
        this.startEpisode();
        return result;
      });
      if (outcome === "renewed" && watch.deniedSince()) return "denied";
      return outcome;
    } finally {
      watch.stop();
    }
  }

  /** The part of an attempt that runs holding the lock; `waited` says another holder had it first. */
  private async locked(waited: boolean): Promise<RenewOutcome> {
    // Checked again under the lock: another tab's attempt may have failed (an episode) or a denial come in
    // while this one waited.
    if (!this.mayStart()) return "skipped";
    if (waited) {
      // Another tab was renewing: its renewal may already cover this tab too (the cookie is shared).
      const now = await this.check();
      if (now === "ok") return "renewed";
      if (now !== "session") return now;
    }
    if (!(await this.frameMessage())) return this.silentFrame();
    const confirmed = await this.check();
    return confirmed === "ok" ? "renewed" : confirmed === "session" ? "failed" : confirmed;
  }

  /**
   * What a frame that never posted its message means. Its message is the only proof of success, so the
   * outcome is never `renewed`, but the silence has causes that aren't a failed renewal:
   * - the browser is offline: `offline`, which starts no episode, so coming back online can try again;
   * - Access signed the frame in as an account that isn't an owner, and the Worker answered it with its JSON
   *   403 instead of the page: the bounded `/api/me` check below gets the same 403 and latches it, so stored
   *   content stops showing at once instead of waiting for the next request.
   */
  private async silentFrame(): Promise<RenewOutcome> {
    // Only the browser's own signal decides that the check is pointless. The connection state may say offline
    // because an unrelated request timed out, and skipping the check then would leave an owner denial
    // unlatched; the bounded check itself tells a denial from a network failure (`offline`, no cooldown).
    if (!this.env.online()) return "offline";
    const after = await this.check();
    if (after === "denied" || after === "offline") return after;
    return "failed";
  }

  /** Applies an attempt's outcome to the connection state and the retry handlers. */
  private settle(outcome: RenewOutcome): void {
    if (outcome === "renewed") this.succeeded();
    else if (outcome === "failed" || outcome === "busy") showConnection("session");
    // `denied` shows the denial screen; `offline` and `skipped` leave the state as the requests reported it.
    this.emit();
  }

  private succeeded(): void {
    this.expired = false;
    this.endEpisode();
    this.renewals += 1;
    showConnection("online");
    this.emit();
    for (const handler of [...this.renewedHandlers]) {
      try {
        handler();
      } catch (error) {
        console.warn("Couldn't resume work after renewing the sign-in", error);
      }
    }
  }

  private startEpisode(): void {
    this.memoryEpisode = true;
    try {
      this.env.storage?.setItem(EPISODE_KEY, String(this.env.now()));
    } catch {
      // Storage unavailable: the in-memory flag keeps this tab from trying again.
    }
  }

  /**
   * Runs `task` holding `RENEW_LOCK`. `waited` tells the task whether another holder had it first. Without Web
   * Locks the task runs at once (single flight still holds within the page).
   */
  private async underLock(task: (waited: boolean) => Promise<RenewOutcome>): Promise<RenewOutcome> {
    const locks = this.env.locks;
    if (!locks) return task(false);
    const first = await locks.request(RENEW_LOCK, { ifAvailable: true }, async (lock) =>
      lock === null ? null : { outcome: await task(false) },
    );
    if (first !== null) return first.outcome;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, LOCK_TIMEOUT_MS);
    try {
      return await locks.request(RENEW_LOCK, { signal: controller.signal }, () => {
        clearTimeout(timer);
        return task(true);
      });
    } catch (error) {
      if (controller.signal.aborted) return "busy";
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Opens the hidden frame and waits for its message. Resolves true for this attempt's message, false on the
   * timeout or if the frame couldn't be added. The listener is installed before the frame exists, and the
   * listener, timer and frame are all removed whichever way it ends.
   */
  private frameMessage(): Promise<boolean> {
    const attempt = this.env.newAttempt();
    return new Promise<boolean>((resolve) => {
      let frame: RenewFrame | null = null;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unlisten: () => void = () => undefined;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        unlisten();
        frame?.remove();
        resolve(ok);
      };
      unlisten = this.env.listenMessages((event) => {
        if (frame !== null && this.isRenewed(event, frame, attempt)) finish(true);
      });
      timer = setTimeout(() => {
        finish(false);
      }, MESSAGE_TIMEOUT_MS);
      try {
        frame = this.env.openFrame(`${RENEW_PATH}?attempt=${encodeURIComponent(attempt)}`);
      } catch (error) {
        console.warn("Couldn't open the sign-in renewal frame", error);
        finish(false);
      }
    });
  }

  /** Whether `event` is the renewal page's message for this attempt, from this attempt's frame. */
  private isRenewed(event: MessageEvent, frame: RenewFrame, attempt: string): boolean {
    if (event.origin !== this.env.origin || frame.source === null || event.source !== frame.source)
      return false;
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null) return false;
    const message = data as { type?: unknown; attempt?: unknown };
    return message.type === RENEWED_MESSAGE && message.attempt === attempt;
  }

  /**
   * `GET /api/me` under one deadline for the request and its body, never cached. Only a 200 whose body is
   * exactly `{ "ok": true }` is `ok`. The Worker's owner denial is latched (never cleared from here). Nothing is
   * reported through `reportConnection`, so this request can't start a renewal.
   */
  private async check(): Promise<Check> {
    try {
      return await withDeadline(CHECK_TIMEOUT_MS, undefined, async (signal) => {
        const response = await this.env.fetch(PROBE_PATH, {
          headers: { ...API_HEADERS, accept: "application/json" },
          credentials: "same-origin",
          redirect: "manual",
          cache: "no-store",
          signal,
        });
        const refusal = await refusalOf(response);
        if (refusal === "session") return "session";
        if (refusal === "denied") {
          void getDenial().reportDenied();
          return "denied";
        }
        if (refusal !== null || response.status !== 200) return "failed";
        return isExactConfirmation(await response.json()) ? "ok" : "failed";
      });
    } catch (error) {
      if (isNetworkFailure(error) || error instanceof DeadlineError) return "offline";
      return "failed";
    }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** What happened to one attempt while it ran. */
interface AttemptFlags {
  /** The browser went offline at some point during the attempt. */
  interrupted: boolean;
}

/**
 * Watches the denial state from now until `stop`: `deniedSince` is true if the page was denied at any moment in
 * between (including a denial latched and cleared again meanwhile) or is denied now.
 */
function watchDenials(): { deniedSince: () => boolean; stop: () => void } {
  const denial = getDenial();
  // An object, so a check after an await isn't narrowed to its starting value.
  const seen = { denied: denial.isDenied() };
  const stop = denial.subscribe(() => {
    if (denial.isDenied()) seen.denied = true;
  });
  return { deniedSince: () => seen.denied || denial.isDenied(), stop };
}

/** Whether a body is exactly the Worker's confirmation, `{ "ok": true }`, with no other field. */
function isExactConfirmation(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "ok" && (body as { ok?: unknown }).ok === true;
}

/** The hidden frame in the real page. */
export function openHiddenFrame(src: string): RenewFrame {
  const frame = document.createElement("iframe");
  // Zero size, out of the layout, the accessibility tree and the tab order; set through the CSSOM, which the
  // shell's style-src 'self' allows.
  frame.width = "0";
  frame.height = "0";
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  frame.title = "";
  frame.style.position = "absolute";
  frame.style.width = "0";
  frame.style.height = "0";
  frame.style.border = "0";
  frame.style.visibility = "hidden";
  frame.src = src;
  document.body.appendChild(frame);
  return {
    source: frame.contentWindow,
    remove: () => {
      frame.remove();
    },
  };
}

/** localStorage, or null where reading it throws (blocked storage). */
function defaultStorage(): SessionEnv["storage"] {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function browserEnv(): SessionEnv {
  const hasWindow = typeof window !== "undefined";
  return {
    fetch: (...args) => fetch(...args),
    locks: typeof navigator !== "undefined" && "locks" in navigator ? navigator.locks : null,
    storage: defaultStorage(),
    origin: hasWindow ? window.location.origin : "",
    online: () => typeof navigator === "undefined" || navigator.onLine,
    now: () => Date.now(),
    newAttempt: () => crypto.randomUUID(),
    openFrame: openHiddenFrame,
    listenMessages: (handler) => {
      if (!hasWindow) return () => undefined;
      window.addEventListener("message", handler);
      return () => {
        window.removeEventListener("message", handler);
      };
    },
  };
}

let current: SessionRenewal | null = null;

/** The app's session renewal, made on first use. */
export function getSession(): SessionRenewal {
  return (current ??= new SessionRenewal(browserEnv()));
}

/** Replaces the session renewal; used by tests. */
export function setSession(next: SessionRenewal | null): void {
  current = next;
}

/** "Sign in again": ends the expiry episode, then reloads the page through the Access sign-in. */
export function signInAgain(): void {
  getSession().endEpisode();
  log("session", "sign-in reload", {}, "info", true);
  location.reload();
}

/**
 * Whether a renewal is running and how many have succeeded, re-rendering when either changes. The snapshot is
 * a string so it compares by value.
 */
export function useRenewal(): { renewing: boolean; renewals: number } {
  const session = getSession();
  const snapshot = useSyncExternalStore(
    session.subscribe,
    () => `${session.isRenewing() ? "1" : "0"}:${String(session.renewalCount())}`,
  );
  const [renewing, renewals] = snapshot.split(":");
  return { renewing: renewing === "1", renewals: Number(renewals) };
}
