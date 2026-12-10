/**
 * The sticky "this account is refused" flag. When the Worker refuses the signed-in account (its owner denial:
 * a 403 whose body is `{ "error": "forbidden" }`), the app stops showing anything, downloaded copies
 * included, until the server confirms the account is allowed again.
 *
 * One authoritative record, `{ generation, denied }` in the downloads database's `state` store, is shared by
 * every tab and the service worker:
 * - every owner denial runs one transaction that moves `generation` on and sets `denied`, even when it was set
 *   already (`OfflineDb.recordDenial`);
 * - a clear runs one transaction that unsets `denied` only if `generation` is still the one the clearing page
 *   names (`OfflineDb.clearDenial`), so a denial recorded meanwhile by any tab or the worker wins.
 * IndexedDB runs those transactions atomically across tabs and the worker. The generation is never reset.
 *
 * Each page keeps a mirror of the record and a little state of its own, all changed synchronously:
 * - `record`: the newest record this page has read or written. A record read back never replaces a newer one
 *   (higher generation, or the same generation cleared), so it also orders what arrives late.
 * - `verified`: whether `record` is known to be current. It is false until the first read, and becomes false
 *   again the moment another tab or the worker announces a change (BroadcastChannel `novel-reader-state`, or
 *   the worker's DENIAL_MESSAGE). The generation is kept for ordering, but nothing stored is served on it
 *   until a fresh read or write of the record makes it current again.
 * - `epoch`: a counter that moves on with every announced change and every denial this page observes.
 *   Requests take a `DenialStamp` (the epoch and the record's generation) when sent. Only an authorised
 *   answer whose stamp has the current epoch counts: nothing this page heard of happened after that request
 *   was sent, so the server accepted the account after every denial the page knows about.
 * - `latched`: a denial this page observed that isn't in the record yet. It is set synchronously when the
 *   denial is classified, before anything is awaited, so no stored copy can be served while the database
 *   write is still pending or keeps failing.
 * - `cleared`: a record generation whose denial an authorised answer superseded; the page treats it as clear
 *   while the clearing write is pending or failing. A newer record ends it.
 *
 * Denied (the denial screen) is a latched denial, or a record denial that isn't cleared. Blocked (no stored
 * content, no sync) is denied, or the record not verified, unless an authorised answer arrived for the
 * current epoch: the server has just accepted the account after everything this page heard of, so the
 * possibly stale mirror doesn't matter. Network loads still go ahead while only blocked; the server decides
 * those itself.
 *
 * All database work runs in one serialised loop (`reconcile`): write a latched denial, write a superseded
 * denial's clear, and read the record while it isn't verified. Each step re-checks the state when its write
 * returns, so an authorised answer that arrives while a latched denial is being written is carried over to
 * exactly the generation that write produced (`supersedes`). A failure leaves the state as it is (fail
 * closed) and retries with a growing delay.
 *
 * Only a 2xx from `/api` clears anything; 503s, expired sessions, timeouts and network errors don't. While
 * denied the app sends no content or sync requests, so recovery comes from `probe` (`GET /api/me`), which runs
 * on load and on reconnecting while blocked and online, and from the denial screen's Try again. Offline, a
 * denial stays until a probe succeeds.
 */
import { useSyncExternalStore } from "react";
import { DeadlineError, withDeadline } from "@/src/lib/deadline.ts";
import { DENIAL_MESSAGE, refusalOf } from "@/src/lib/refusal.ts";
import { offlineDb, type DenialRecord } from "@/src/offline/db.ts";
import { isNetworkFailure, reportConnection } from "@/src/state/connection.ts";

/** The network-only check that the signed-in account is allowed; the Worker answers `{ "ok": true }`. */
export const PROBE_PATH = "/api/me";
const PROBE_TIMEOUT_MS = 10_000;
const CHANNEL_NAME = "novel-reader-state";
/** Delays between attempts to read or write the record while the database fails. */
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** Where the authoritative record lives (the downloads database). */
export interface DenialBackend {
  getDenial: () => Promise<DenialRecord>;
  recordDenial: () => Promise<DenialRecord>;
  clearDenial: (generation: number) => Promise<DenialRecord>;
}

/** A channel to the app's other tabs: `post` reaches every other tab, never this one. */
export interface DenialChannel {
  post: () => void;
  listen: (handler: () => void) => void;
}

/**
 * What a page knew about denials when it sent a request: its epoch (see the file comment) and the record's
 * generation (null while no record has been read).
 */
export interface DenialStamp {
  epoch: number;
  generation: number | null;
}

export type ProbeResult = "ok" | "denied" | "session" | "offline" | "failed";

/** Whether the browser reports a network connection; true where there is no `navigator`. */
const browserOnline = (): boolean => typeof navigator === "undefined" || navigator.onLine;

export class Denial {
  /** The newest record read or written; null until one has been. */
  private record: DenialRecord | null = null;
  /** Whether `record` was read or written since the last announced change. */
  private verified = false;
  /** Moves on with every announced change and every denial this page observes. */
  private epoch = 0;
  /** The epoch at which this page observed a denial that isn't in the record yet; null when there is none. */
  private latched: number | null = null;
  /** The generation this page's last latched-denial write produced, and the epoch that denial was latched at. */
  private own: { generation: number; latched: number } | null = null;
  /** A record generation whose denial an authorised answer superseded, until the record is cleared or moves on. */
  private cleared: number | null = null;
  /** The stamp of the newest authorised answer that counted (its epoch was current when it arrived). */
  private authorised: DenialStamp | null = null;
  /** The epoch at which a probe was last started automatically, so each epoch gets at most one. */
  private recheckedAt: number | null = null;
  private loading: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private probing: Promise<ProbeResult> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = RETRY_MIN_MS;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly backend: DenialBackend,
    private readonly channel: DenialChannel | null = null,
    private readonly online: () => boolean = browserOnline,
  ) {
    channel?.listen(() => void this.changed());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Whether this page knows the account is refused; the denial screen shows while it is. */
  isDenied = (): boolean => {
    if (this.latched !== null) return true;
    const record = this.record;
    return record !== null && record.denied && record.generation !== this.cleared;
  };

  /**
   * Whether downloaded copies and sync must be held back: while denied, and while the record isn't verified
   * unless an authorised answer counted for the current epoch.
   */
  isBlocked = (): boolean => this.isDenied() || (!this.verified && this.authorised?.epoch !== this.epoch);

  /** The record's generation as this page knows it; null before any record was read. */
  generation(): number | null {
    return this.record?.generation ?? null;
  }

  /** What a request sent now knows about denials; passed back to `confirmAuthorised` with its answer. */
  stamp(): DenialStamp {
    return { epoch: this.epoch, generation: this.generation() };
  }

  /**
   * Settles once the first read of the record has finished, successfully or not; content waits for this
   * before it loads. After a failed read the page stays blocked and the read is retried.
   */
  ready(): Promise<void> {
    return (this.loading ??= this.reconcile());
  }

  /**
   * Another tab or the worker changed the record. The mirror stops counting as current at once (synchronously,
   * so no stored copy is served on it from now on), answers to requests already out no longer count, and the
   * record is read again.
   */
  changed(): Promise<void> {
    this.change(() => {
      this.epoch += 1;
      this.verified = false;
    });
    return this.reconcile();
  }

  /**
   * An owner denial this page (or the worker, through its message) observed. It is latched synchronously,
   * before this returns, so the page is denied from that moment; the returned promise settles once the
   * database work that follows has run (written, or left for a retry). Callers that must not wait on the
   * database don't await it.
   */
  reportDenied(): Promise<void> {
    this.change(() => {
      this.epoch += 1;
      this.latched = this.epoch;
    });
    return this.reconcile();
  }

  /**
   * An authorised answer (a 2xx from `/api`) to a request sent with `stamp`. It counts only if the epoch hasn't
   * moved since the request was sent. Then, synchronously: a latched denial is dropped (it was observed
   * before the request was sent), the page is unblocked even if the record isn't verified, and the record's
   * denial is treated as clear if the answer supersedes it; the database clear follows in `reconcile`.
   */
  confirmAuthorised(stamp: DenialStamp): Promise<void> {
    if (stamp.epoch !== this.epoch) return Promise.resolve();
    this.change(() => {
      this.authorised = stamp;
      this.latched = null;
      this.settleAuthorised();
    });
    return this.reconcile();
  }

  /**
   * Asks the server whether the account is allowed (`GET /api/me`, never answered by the service worker).
   * Calls made while one is running share it. The request, its classification and the body check all run
   * under one deadline, so a response whose body stalls fails like a dropped connection. Only a 200 whose
   * body is exactly the Worker's `{ "ok": true }` clears the flag (in every tab, unless a newer denial came
   * in meanwhile); the Worker's 403 latches the denial again; anything else leaves it.
   */
  probe(): Promise<ProbeResult> {
    if (this.probing) return this.probing;
    const probing = this.runProbe().finally(() => {
      if (this.probing === probing) this.probing = null;
    });
    this.probing = probing;
    return probing;
  }

  private async runProbe(): Promise<ProbeResult> {
    const stamp = this.stamp();
    let answer: "ok" | "denied" | "session" | "failed";
    try {
      answer = await withDeadline(PROBE_TIMEOUT_MS, undefined, async (signal) => {
        const response = await fetch(PROBE_PATH, {
          headers: { accept: "application/json" },
          credentials: "same-origin",
          redirect: "manual",
          cache: "no-store",
          signal,
        });
        const refusal = await refusalOf(response);
        if (refusal === "denied" || refusal === "session") return refusal;
        if (refusal !== null || !response.ok) return "failed";
        return isConfirmation(await response.json()) ? "ok" : "failed";
      });
    } catch (error) {
      if (isNetworkFailure(error) || error instanceof DeadlineError) {
        reportConnection("offline");
        return "offline";
      }
      // The server answered, but with a body that isn't JSON (cut short, or not the Worker's).
      reportConnection("online");
      return "failed";
    }
    if (answer === "denied") {
      // Latched synchronously; the database write is not waited for.
      void this.reportDenied();
      return "denied";
    }
    if (answer === "session") {
      reportConnection("session");
      return "session";
    }
    reportConnection("online");
    if (answer === "failed") return "failed";
    void this.confirmAuthorised(stamp);
    return "ok";
  }

  /**
   * Runs the database work one pass at a time; a call while a pass runs makes it run another pass afterwards.
   * Each pass: (1) writes a latched denial, (2) writes the clear of a superseded denial, (3) reads the record
   * if it isn't verified. A failure stops the loop, keeps the state (fail closed), and retries later.
   */
  private reconcile(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const running = (async () => {
      try {
        this.again = false;
        do await this.pass();
        while (this.takeAgain());
        this.retryDelay = RETRY_MIN_MS;
      } catch (error) {
        console.warn("Couldn't read or save the access state", error);
        this.scheduleRetry();
      } finally {
        this.running = null;
      }
    })();
    this.running = running;
    return running;
  }

  /** Whether another pass was asked for during the last one; resets the request. */
  private takeAgain(): boolean {
    const again = this.again;
    this.again = false;
    return again;
  }

  private async pass(): Promise<void> {
    const latch = this.latched;
    if (latch !== null) {
      const start = this.epoch;
      const next = await this.backend.recordDenial();
      this.own = { generation: next.generation, latched: latch };
      this.change(() => {
        this.take(next, start);
        // The latched denial is in the record now. If the latch was dropped meanwhile, an authorised answer
        // superseded it while this write ran; `settleAuthorised` carries that to the generation just written.
        // A newer latch still needs a write of its own.
        if (this.latched === latch) this.latched = null;
        else if (this.latched !== null) this.again = true;
        this.settleAuthorised();
      });
      this.post();
    }
    const cleared = this.cleared;
    if (cleared !== null && this.record?.denied === true && this.record.generation === cleared) {
      const start = this.epoch;
      const next = await this.backend.clearDenial(cleared);
      this.change(() => {
        this.take(next, start);
      });
      if (!next.denied) this.post();
    }
    if (!this.verified) {
      const start = this.epoch;
      const next = await this.backend.getDenial();
      this.change(() => {
        this.take(next, start);
        this.settleAuthorised();
      });
    }
  }

  /**
   * Applies the newest authorised answer to the record's denial, if it shows one. The answer supersedes it if
   * the request knew that generation, or if the generation is this page's own write of a denial latched
   * before the request was sent and nothing else was recorded in between (`supersedes`). Otherwise the
   * denial may be newer than the answer, so it shows; if the answer counted for the current epoch, the
   * server is asked once more (at most once per epoch) with a stamp that knows the generation.
   */
  private settleAuthorised(): void {
    const stamp = this.authorised;
    const record = this.record;
    if (stamp === null || this.latched !== null || record === null || !record.denied) return;
    if (record.generation === this.cleared) return;
    if (this.supersedes(stamp, record.generation)) {
      this.cleared = record.generation;
      this.again = true;
    } else if (stamp.epoch === this.epoch) this.recheck();
  }

  /** Whether an authorised answer to a request sent with `stamp` came after the denial at `generation`. */
  private supersedes(stamp: DenialStamp, generation: number): boolean {
    if (generation === stamp.generation) return true;
    // This page's own write, of a denial latched no later than the request was sent, and the only
    // generation recorded since the request's (so no other tab's denial is folded in).
    const own = this.own;
    return (
      own !== null &&
      own.generation === generation &&
      own.latched <= stamp.epoch &&
      stamp.generation !== null &&
      generation === stamp.generation + 1
    );
  }

  /**
   * Starts one fresh probe, after any probe already running: that one's stamp predates what this page just
   * learnt, so joining it wouldn't help.
   */
  private recheck(): void {
    if (this.recheckedAt === this.epoch || !this.online()) return;
    this.recheckedAt = this.epoch;
    void (this.probing ?? Promise.resolve()).finally(() => void this.probe());
  }

  /**
   * Takes a record read or written just now, unless the mirror already knows a newer state. A denial always
   * moves the generation on and a clear keeps it, so a record is newer when its generation is higher, or
   * equal and cleared. The answer reflects the database as of its transaction, so it verifies the mirror
   * unless a change was announced (or a denial latched) after it started.
   */
  private take(next: DenialRecord, start: number): void {
    const current = this.record;
    const newer =
      current === null ||
      next.generation > current.generation ||
      (next.generation === current.generation && current.denied && !next.denied);
    if (newer) {
      this.record = next;
      if (this.cleared !== null && (next.generation !== this.cleared || !next.denied)) this.cleared = null;
    }
    if (this.epoch === start) this.verified = true;
  }

  /** Runs `update` and tells the listeners if what the page shows (denied or blocked) changed. */
  private change(update: () => void): void {
    const before = [this.isDenied(), this.isBlocked()];
    update();
    if (before[0] !== this.isDenied() || before[1] !== this.isBlocked())
      for (const listener of this.listeners) listener();
  }

  /** Runs the database work again later, after a failure. */
  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(delay * 2, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.reconcile();
    }, delay);
  }

  private post(): void {
    try {
      this.channel?.post();
    } catch {
      // A closed channel: other tabs read the record on their next load.
    }
  }
}

/** Whether a probe's body is the Worker's confirmation, `{ "ok": true }`. */
function isConfirmation(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { ok?: unknown }).ok === true;
}

/** A record kept in memory with the same rules as the database's; for tests. */
export function memoryDenialBackend(start: DenialRecord = { generation: 0, denied: false }): DenialBackend {
  let record = { ...start };
  return {
    getDenial: () => Promise.resolve({ ...record }),
    recordDenial: () => {
      record = { generation: record.generation + 1, denied: true };
      return Promise.resolve({ ...record });
    },
    clearDenial: (generation) => {
      if (record.denied && record.generation === generation) record = { generation, denied: false };
      return Promise.resolve({ ...record });
    },
  };
}

/** The BroadcastChannel to the app's other tabs, or null where there is none. */
function broadcastChannel(): DenialChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  return {
    post: () => {
      channel.postMessage({ type: DENIAL_MESSAGE });
    },
    listen: (handler) => {
      channel.addEventListener("message", handler);
    },
  };
}

let current = new Denial(offlineDb, broadcastChannel());

/** The app's denial state. */
export function getDenial(): Denial {
  return current;
}

/** Replaces the denial state; used by tests. */
export function setDenial(next: Denial): void {
  current = next;
}

/**
 * Follows the service worker's messages. The worker posts DENIAL_MESSAGE with `denied: true` as soon as it
 * observes an owner denial, before (and whether or not) it manages to record it, so each page latches the
 * denial itself and writes it too; any other DENIAL_MESSAGE just announces a change.
 */
export function watchServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<unknown>) => {
    handleWorkerMessage(event.data);
  });
}

/** Applies one service worker message to the denial state; exported for tests. */
export function handleWorkerMessage(data: unknown): void {
  if (typeof data !== "object" || data === null) return;
  const message = data as { type?: unknown; denied?: unknown };
  if (message.type !== DENIAL_MESSAGE) return;
  if (message.denied === true) void current.reportDenied();
  else void current.changed();
}

/** Whether the account is refused, re-rendering when that changes. */
export function useDenied(): boolean {
  return useSyncExternalStore(current.subscribe, current.isDenied);
}
