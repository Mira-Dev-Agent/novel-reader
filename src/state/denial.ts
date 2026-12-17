import { log, errorName } from "@/src/lib/diagnostics.ts";
/**
 * The sticky "this account is refused" flag. When the Worker refuses the signed-in account (its owner denial:
 * a 403 whose body is `{ "error": "forbidden" }`), the app stops showing anything, downloaded copies
 * included, until the server confirms the account is allowed again.
 *
 * Each owner 403 is an observation with an id made where the 403 was classified: `<origin>:<sequence>`, a random
 * origin per context (a page load, or a run of the service worker) and a sequence counting up within it
 * (`observationSource` in db.ts). Every context that hears of an observation, each page and the service
 * worker, latches it in memory at once and writes it.
 *
 * One authoritative record, `{ generation, denied, last, recorded }` in the downloads database's `state` store,
 * is shared by every tab and the service worker:
 * - recording an observation runs one transaction that moves `generation` on, sets `denied` and remembers the
 *   observation (`last`, and its origin's highest sequence in `recorded`), unless the record already accounts
 *   for it, in which case nothing changes (`recordDenialIn` in db.ts). So writing the same observation from
 *   several contexts, or retrying it at any later time after a recovery cleared it, never makes a second
 *   generation;
 * - a clear runs one transaction that unsets `denied` only if `generation` is still the one the clearing page
 *   names (`OfflineDb.clearDenial`), so a denial recorded meanwhile by any tab or the worker wins.
 * IndexedDB runs those transactions atomically across tabs and the worker. The generation is never reset.
 *
 * Messages between contexts (BroadcastChannel `novel-reader-state` from pages to the other pages; a direct
 * message from a page to the controlling worker, for its observations; DENIAL_MESSAGE from the worker to
 * pages):
 * - an observation, sent as soon as it is classified, before any write. Receivers latch it; one already
 *   latched, or already accounted for by the record, is ignored, so it is never counted twice or sent on;
 * - "changed", sent after a write that changed the record (a new generation, or a clear that wrote).
 *   Receivers re-read.
 *
 * Each page keeps a mirror of the record and a little state of its own, all changed synchronously:
 * - `record`: the newest record this page has read or written. A record read back never replaces a newer one
 *   (higher generation, or the same generation cleared), so it also orders what arrives late.
 * - `verified`: whether `record` is known to be current. It is false until the first read, and becomes false
 *   again the moment another tab or the worker announces a change (BroadcastChannel `novel-reader-state`, or
 *   the worker's DENIAL_MESSAGE). The generation is kept for ordering, but nothing stored is served on it
 *   until a fresh read or write of the record makes it current again.
 * - `epoch`: a counter that moves on with every announced change and every observation this page latches.
 *   Requests take a `DenialStamp` (the epoch and the record's generation) when sent. Only an authorised
 *   answer whose stamp has the current epoch counts: nothing this page heard of happened after that request
 *   was sent, so the server accepted the account after every denial the page knows about.
 * - `latched`: observations this page heard of that it hasn't seen in the record yet, each with the epoch it
 *   was latched at. One is added synchronously when it is heard of, before anything is awaited, so no stored
 *   copy is served while its write is pending or keeps failing. It leaves once a read or write of the record
 *   accounts for it (`isRecorded`; the record then decides), or once an authorised answer supersedes it.
 * - `cleared`: a record generation whose denial an authorised answer superseded; the page treats it as clear
 *   while the clearing write is pending or failing. A newer record ends it.
 *
 * Denied (the denial screen) is a latched observation, or a record denial that isn't cleared. Blocked (no stored
 * content, no sync) is denied, or the record not verified, unless an authorised answer arrived for the
 * current epoch: the server has just accepted the account after everything this page heard of, so the
 * possibly stale mirror doesn't matter. Network loads still go ahead while only blocked; the server decides
 * those itself.
 *
 * All database work runs in one serialised loop (`reconcile`): write the latched observations, write a
 * superseded denial's clear, and read the record while it isn't verified. Each step re-checks the state when
 * its write returns, so an authorised answer that arrives while an observation is being written (here or in
 * any other context) is carried over to exactly the generation that observation produced (`supersedes`). A
 * failure leaves the state as it is (fail closed) and retries with a growing delay.
 *
 * Only a 2xx from `/api` clears anything; 503s, expired sessions, timeouts and network errors don't. While
 * denied the app sends no content or sync requests, so recovery comes from `probe` (`GET /api/me`), which runs
 * on load and on reconnecting while blocked and online, and from the denial screen's Try again. Offline, a
 * denial stays until a probe succeeds.
 */
import { useSyncExternalStore } from "react";
import { DeadlineError, withDeadline } from "@/src/lib/deadline.ts";
import { DENIAL_CHANNEL, DENIAL_MESSAGE, denialMessageOf, refusalOf } from "@/src/lib/refusal.ts";
import {
  clearDenialIn,
  isRecorded,
  observationSource,
  offlineDb,
  recordDenialIn,
  type DenialClear,
  type DenialRecord,
  type DenialWrite,
} from "@/src/offline/db.ts";
import { isNetworkFailure, reportConnection } from "@/src/state/connection.ts";

/** The network-only check that the signed-in account is allowed; the Worker answers `{ "ok": true }`. */
export const PROBE_PATH = "/api/me";
const PROBE_TIMEOUT_MS = 10_000;
/** How many observations' latch epochs a page remembers for `supersedes`; only recent ones matter there. */
const HEARD_KEPT = 64;
/** Delays between attempts to read or write the record while the database fails. */
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** Where the authoritative record lives (the downloads database). */
export interface DenialBackend {
  getDenial: () => Promise<DenialRecord>;
  recordDenial: (observation: string) => Promise<DenialWrite>;
  clearDenial: (generation: number) => Promise<DenialClear>;
}

/**
 * A channel to the app's other tabs: `post` reaches every other tab, never this one. A message carries an
 * observation id, or none for "changed".
 */
export interface DenialChannel {
  post: (observation?: string) => void;
  listen: (handler: (observation: string | undefined) => void) => void;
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
  /** Moves on with every announced change and every observation this page latches. */
  private epoch = 0;
  /** Observations not yet seen in the record, by id, with the epoch each was latched at. */
  private readonly latched = new Map<string, number>();
  /** The epoch each recent observation was latched at here, kept after it leaves `latched` (`supersedes`). */
  private readonly heardAt = new Map<string, number>();
  /** Ids for the observations this page makes. */
  private readonly nextObservation = observationSource();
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
    private readonly toWorker: (observation: string) => void = () => undefined,
  ) {
    channel?.listen((observation) => {
      if (observation === undefined) void this.changed();
      else void this.heard(observation);
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Whether this page knows the account is refused; the denial screen shows while it is. */
  isDenied = (): boolean => {
    if (this.latched.size > 0) return true;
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
   * An owner denial this page classified. It becomes a new observation, latched synchronously (the page is
   * denied from that moment) and sent to the other tabs at once, before any database write; the returned
   * promise settles once the database work that follows has run (written, or left for a retry). Callers that
   * must not wait on the database don't await it.
   */
  reportDenied(observation: string = this.nextObservation()): Promise<void> {
    log("session", "denied", {}, "warn");
    const done = this.heard(observation);
    this.post(observation);
    return done;
  }

  /**
   * An observation heard of from another tab or the worker (or made here by `reportDenied`). Latched
   * synchronously and written; one already latched, or already in the record, changes nothing.
   */
  heard(observation: string): Promise<void> {
    if (this.latched.has(observation) || (this.record !== null && isRecorded(this.record, observation)))
      return Promise.resolve();
    this.change(() => {
      this.epoch += 1;
      this.latched.set(observation, this.epoch);
      this.heardAt.set(observation, this.epoch);
      if (this.heardAt.size > HEARD_KEPT) this.heardAt.delete(this.heardAt.keys().next().value as string);
    });
    return this.reconcile();
  }

  /**
   * An authorised answer (a 2xx from `/api`) to a request sent with `stamp`. It counts only if the epoch hasn't
   * moved since the request was sent. Then, synchronously: latched observations are dropped (each was
   * latched before the request was sent), the page is unblocked even if the record isn't verified, and the record's
   * denial is treated as clear if the answer supersedes it; the database clear follows in `reconcile`.
   */
  confirmAuthorised(stamp: DenialStamp): Promise<void> {
    if (stamp.epoch !== this.epoch) return Promise.resolve();
    this.change(() => {
      this.authorised = stamp;
      this.latched.clear();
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
      log("session", "probe failure", { error: errorName(error) }, "warn");
      if (isNetworkFailure(error) || error instanceof DeadlineError) {
        reportConnection("offline");
        return "offline";
      }
      // The server answered, but with a body that isn't JSON (cut short, or not the Worker's).
      reportConnection("online");
      return "failed";
    }
    log("session", "probe", { status: answer }, answer === "ok" ? "info" : "warn");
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
   * Each pass: (1) writes the latched observations, (2) writes the clear of a superseded denial, (3) reads the record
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
    for (const observation of [...this.latched.keys()]) {
      const start = this.epoch;
      const { record: next, advanced } = await this.backend.recordDenial(observation);
      this.change(() => {
        // The observation is in the record now (`take` drops it from `latched`). If an authorised answer
        // dropped it while this write ran, `settleAuthorised` carries that answer to the generation just
        // written. A write that found the id recorded already changes nothing: the record decides.
        this.take(next, start);
        this.settleAuthorised();
      });
      if (advanced) this.post();
    }
    if (this.latched.size > 0) this.again = true;
    const cleared = this.cleared;
    if (cleared !== null && this.record?.denied === true && this.record.generation === cleared) {
      const start = this.epoch;
      const { record: next, changed } = await this.backend.clearDenial(cleared);
      this.change(() => {
        this.take(next, start);
      });
      // Only a clear that wrote is announced: a redundant one would needlessly move the other pages' epochs
      // and void the answers they are waiting for.
      if (changed) this.post();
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
   * the request knew that generation, or if that generation was made by an observation latched here before
   * the request was sent and nothing else was recorded in between (`supersedes`). Otherwise the
   * denial may be newer than the answer, so it shows; if the answer counted for the current epoch, the
   * server is asked once more (at most once per epoch) with a stamp that knows the generation.
   */
  private settleAuthorised(): void {
    const stamp = this.authorised;
    const record = this.record;
    if (stamp === null || this.latched.size > 0 || record === null || !record.denied) return;
    if (record.generation === this.cleared) return;
    if (this.supersedes(stamp, record)) {
      this.cleared = record.generation;
      this.again = true;
    } else if (stamp.epoch === this.epoch) this.recheck();
  }

  /**
   * Whether an authorised answer to a request sent with `stamp` came after the denial `record` shows: the
   * request knew that generation, or the generation is the only one recorded since the request's and the
   * observation that made it (the record's last id, since each new generation appends exactly one) was
   * latched here no later than the request was sent. That second case covers a denial whose write, by this
   * page or any other context, landed after the request went out.
   */
  private supersedes(stamp: DenialStamp, record: DenialRecord): boolean {
    if (record.generation === stamp.generation) return true;
    if (stamp.generation === null || record.generation !== stamp.generation + 1) return false;
    const last = record.last;
    const heard = last === null ? undefined : this.heardAt.get(last);
    return heard !== undefined && heard <= stamp.epoch;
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
   * unless a change was announced (or an observation latched) after it started. Latched observations the
   * answer accounts for are settled by the record, so they leave `latched` whichever record is newer.
   */
  private take(next: DenialRecord, start: number): void {
    for (const observation of [...this.latched.keys()])
      if (isRecorded(next, observation)) this.latched.delete(observation);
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

  /**
   * Tells the other tabs, and for an observation the service worker too. The two are sent independently, so
   * a channel that is missing or throws doesn't keep the worker from being woken by the direct message.
   */
  private post(observation?: string): void {
    try {
      this.channel?.post(observation);
    } catch {
      // A closed channel: other tabs read the record on their next load.
    }
    if (observation === undefined) return;
    try {
      this.toWorker(observation);
    } catch {
      // No worker reachable: this page's own write still records the observation.
    }
  }
}

/** Whether a probe's body is the Worker's confirmation, `{ "ok": true }`. */
function isConfirmation(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { ok?: unknown }).ok === true;
}

/** A record kept in memory with the same rules as the database's; for tests. */
export function memoryDenialBackend(
  start: Partial<DenialRecord> = {},
): DenialBackend & { record: () => DenialRecord } {
  let record: DenialRecord = { generation: 0, denied: false, last: null, recorded: {}, ...start };
  return {
    record: () => ({ ...record }),
    getDenial: () => Promise.resolve({ ...record }),
    recordDenial: (observation) => {
      const write = recordDenialIn(record, observation);
      record = write.record;
      return Promise.resolve({ record: { ...record }, advanced: write.advanced });
    },
    clearDenial: (generation) => {
      const clear = clearDenialIn(record, generation);
      record = clear.record;
      return Promise.resolve({ record: { ...record }, changed: clear.changed });
    },
  };
}

/** The BroadcastChannel to the app's other tabs, or null where there is none or it can't be opened. */
function broadcastChannel(): DenialChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(DENIAL_CHANNEL);
  } catch {
    return null;
  }
  return {
    post: (observation) => {
      channel.postMessage({ type: DENIAL_MESSAGE, ...(observation === undefined ? {} : { observation }) });
    },
    listen: (handler) => {
      channel.addEventListener("message", (event: MessageEvent<unknown>) => {
        const observation = denialMessageOf(event.data);
        if (observation !== null) handler(observation);
      });
    },
  };
}

/**
 * Sends one of this page's observations to the controlling service worker, which hears pages only this way
 * (it doesn't listen on the pages' channel). The message wakes a stopped worker, and it writes the observation
 * under the message event's `waitUntil`. This page keeps writing the observation itself until the record has
 * it, either way.
 */
export function postToWorker(observation: string): void {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.controller?.postMessage({ type: DENIAL_MESSAGE, observation });
  } catch {
    // No controlling worker reachable: the page's own write still records the observation.
  }
}

let current = new Denial(offlineDb, broadcastChannel(), browserOnline, postToWorker);

/** The app's denial state. */
export function getDenial(): Denial {
  return current;
}

/** Replaces the denial state; used by tests. */
export function setDenial(next: Denial): void {
  current = next;
}

/** Follows the service worker's messages (see `handleWorkerMessage`). */
export function watchServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<unknown>) => {
    handleWorkerMessage(event.data);
  });
}

/**
 * Applies one service worker message to the denial state; exported for tests. The worker sends an
 * observation as soon as it classifies an owner 403, before (and whether or not) it records it, and
 * "changed" after its write adds a generation. Pages don't send the worker's observations on to each other:
 * every page hears them from the worker itself.
 */
export function handleWorkerMessage(data: unknown): void {
  const observation = denialMessageOf(data);
  if (observation === null) return;
  if (observation === undefined) void current.changed();
  else void current.heard(observation);
}

/** Whether the account is refused, re-rendering when that changes. */
export function useDenied(): boolean {
  return useSyncExternalStore(current.subscribe, current.isDenied);
}
