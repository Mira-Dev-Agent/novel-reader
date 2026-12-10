/**
 * The sticky "this account is refused" flag. When the Worker refuses the signed-in account (its owner denial:
 * a 403 whose body is `{ "error": "forbidden" }`), the app stops showing anything, downloaded copies
 * included, until the server confirms the account is allowed again.
 *
 * One authoritative record, `{ generation, denied }` in the downloads database's `state` store, is shared by
 * every tab and the service worker; each reads and writes only that record:
 * - every owner denial runs one transaction that moves `generation` on and sets `denied`, even when it was set
 *   already (`OfflineDb.recordDenial`);
 * - a clear runs one transaction that unsets `denied` only if `generation` still equals the generation this
 *   page knew when it sent the request that was then authorised (`OfflineDb.clearDenial`). A response to a
 *   request sent before a denial therefore never clears it, however late it arrives, and a denial recorded
 *   by another tab or the worker while a request was out wins over that request's success. The generation is
 *   never reset, so it only moves forward.
 * IndexedDB runs those transactions atomically across tabs and the worker, so no lock or second copy is needed.
 *
 * Each page keeps a mirror of the record for rendering, filled from the record before any content is shown
 * (`ready`). After a page writes the record it posts on the `novel-reader-state` BroadcastChannel, and the
 * service worker posts DENIAL_MESSAGE to its pages; either way the other pages read the record again. A record
 * read back never replaces a mirror with a newer generation, since generations only grow.
 *
 * The page's view has three parts besides the mirror:
 * - Unknown: until the record has been read once, the page doesn't know whether the account was refused
 *   earlier (a failed read is not "allowed"). `isBlocked` is then true, so stored copies and sync are held
 *   back; network loads still go ahead, since the server decides those itself. The read is retried with a
 *   growing delay until it succeeds. An authorised answer to a request sent while unknown also unblocks the
 *   page: the server has just accepted the account. If the record then turns out to hold a denial, that
 *   denial may be newer than the answer, so the page shows it and probes once more.
 * - An unpersisted denial: a denial this page saw while the record couldn't be written. It counts as denied
 *   for this page, kept apart from the record's generation (which this page can't move on without the
 *   database), and is written with `recordDenial` once the database works again, so other tabs see it too.
 * - An unpersisted clear: an authorised answer for the record's current generation that couldn't be written.
 *   It hides that one generation's denial for this page, and is written with `clearDenial` (which checks the
 *   generation in its own transaction) once the database works again. A newer denial in the record ends it.
 * Requests capture a `DenialStamp` (the record's generation and the count of unpersisted denials) when sent;
 * only a stamp taken after every denial this page knows of can clear them.
 *
 * Only a 2xx from `/api` clears the flag; 503s, expired sessions, timeouts and network errors leave it as it
 * is. While denied the app sends no content or sync requests, so recovery comes from `probe` (`GET /api/me`),
 * which runs on load while online and from the denial screen's Try again. Offline, a denial stays until a
 * probe succeeds.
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
 * What a page knew about denials when it sent a request: the record's generation (null while the record
 * hasn't been read) and how many denials it had seen without being able to record them.
 */
export interface DenialStamp {
  generation: number | null;
  local: number;
}

export type ProbeResult = "ok" | "denied" | "session" | "offline" | "failed";

/** Whether the browser reports a network connection; true where there is no `navigator`. */
const browserOnline = (): boolean => typeof navigator === "undefined" || navigator.onLine;

export class Denial {
  /** The record as last read or written; null until it has been read once. */
  private record: DenialRecord | null = null;
  /** Denials this page saw but couldn't record; `count` moves on with each one and is never reset. */
  private readonly unpersisted = { denied: false, count: 0 };
  /** A generation this page found authorised but couldn't clear in the database. */
  private unpersistedClear: number | null = null;
  /** An authorised answer to a request sent while the record was unknown arrived while it still was. */
  private authorisedUnknown = false;
  private loading: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = RETRY_MIN_MS;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly backend: DenialBackend,
    private readonly channel: DenialChannel | null = null,
    private readonly online: () => boolean = browserOnline,
  ) {
    channel?.listen(() => void this.refresh());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Whether this page knows the account is refused; the denial screen shows while it is. */
  isDenied = (): boolean => {
    if (this.unpersisted.denied) return true;
    const record = this.record;
    return record !== null && record.denied && record.generation !== this.unpersistedClear;
  };

  /**
   * Whether downloaded copies and sync must be held back: while denied, and while the record is unknown
   * (not read yet, or unreadable) unless the server has authorised a request sent meanwhile.
   */
  isBlocked = (): boolean => this.isDenied() || (this.record === null && !this.authorisedUnknown);

  /** The record's generation as this page knows it; null while unknown. */
  generation(): number | null {
    return this.record?.generation ?? null;
  }

  /** What a request sent now knows about denials; passed back to `confirmAuthorised` with its answer. */
  stamp(): DenialStamp {
    return { generation: this.generation(), local: this.unpersisted.count };
  }

  /**
   * Settles once the first read of the record has finished, successfully or not; content waits for this
   * before it loads. After a failed read the page stays blocked (`isBlocked`) and the read is retried.
   */
  ready(): Promise<void> {
    return (this.loading ??= this.refresh());
  }

  /**
   * Reads the record again (on load, when another tab or the service worker changed it, and on each retry),
   * then writes any denial or clear this page couldn't write before.
   */
  async refresh(): Promise<void> {
    let read: DenialRecord;
    try {
      read = await this.backend.getDenial();
    } catch (error) {
      console.warn("Couldn't read the access state", error);
      this.scheduleRetry();
      return;
    }
    this.change(() => {
      const wasAuthorisedUnknown = this.record === null && this.authorisedUnknown;
      this.take(read);
      this.authorisedUnknown = false;
      // An authorised answer while unknown can't be ordered against a denial found now; ask again.
      if (wasAuthorisedUnknown && this.isDenied() && this.online()) void this.probe();
    });
    await this.persist();
  }

  /** Records an owner denial seen by this page and tells the other tabs. */
  async reportDenied(): Promise<void> {
    try {
      const next = await this.backend.recordDenial();
      this.change(() => {
        this.take(next);
      });
      this.post();
    } catch {
      // The database can't take it now: the denial counts for this page and is written once it can.
      this.change(() => {
        this.unpersisted.denied = true;
        this.unpersisted.count += 1;
      });
      this.scheduleRetry();
    }
  }

  /**
   * Clears what an authorised answer (a 2xx from `/api`) proves, given `stamp`, what this page knew when it
   * sent that request:
   * - an unpersisted denial, if none was seen after the request was sent;
   * - the record's denial, if the record still has the stamp's generation (checked in the clearing
   *   transaction, so a denial recorded meanwhile by any tab or the worker wins);
   * - an unknown record, if it still is unknown and was when the request was sent.
   */
  async confirmAuthorised(stamp: DenialStamp): Promise<void> {
    this.change(() => {
      if (this.unpersisted.denied && stamp.local === this.unpersisted.count) this.unpersisted.denied = false;
      if (this.record === null && stamp.generation === null) this.authorisedUnknown = true;
    });
    const record = this.record;
    if (record === null || !record.denied || stamp.generation !== record.generation) return;
    if (this.unpersistedClear === record.generation) return;
    try {
      const next = await this.backend.clearDenial(stamp.generation);
      this.change(() => {
        this.take(next);
      });
      if (!next.denied) this.post();
    } catch {
      // Hidden for this page now and written once the database works; a newer denial still shows.
      const generation = stamp.generation;
      this.change(() => {
        if (this.record?.generation === generation) this.unpersistedClear = generation;
      });
      this.scheduleRetry();
    }
  }

  /**
   * Asks the server whether the account is allowed (`GET /api/me`, never answered by the service worker).
   * The request, its classification and the body check all run under one deadline, so a response whose body
   * stalls fails like a dropped connection instead of leaving the check pending. Only a 200 whose body is
   * exactly the Worker's `{ "ok": true }` clears the flag (in every tab, unless a newer denial came in
   * meanwhile); the Worker's 403 records the denial again; anything else leaves it.
   */
  async probe(): Promise<ProbeResult> {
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
      await this.reportDenied();
      return "denied";
    }
    if (answer === "session") {
      reportConnection("session");
      return "session";
    }
    reportConnection("online");
    if (answer === "failed") return "failed";
    await this.confirmAuthorised(stamp);
    return "ok";
  }

  /**
   * Writes an unpersisted denial or clear now that the database answered a read. Each goes through the
   * record's own transaction, so it is ordered against every other tab's and the worker's writes. On failure
   * it stays pending and is tried again later.
   */
  private async persist(): Promise<void> {
    try {
      if (this.unpersisted.denied) {
        const count = this.unpersisted.count;
        const next = await this.backend.recordDenial();
        this.change(() => {
          this.take(next);
          // A denial seen while this write ran is newer than it and stays pending.
          if (this.unpersisted.count === count) this.unpersisted.denied = false;
        });
        this.post();
      }
      const clear = this.unpersistedClear;
      if (clear !== null) {
        const next = await this.backend.clearDenial(clear);
        this.change(() => {
          this.take(next);
          if (this.unpersistedClear === clear) this.unpersistedClear = null;
        });
        if (!next.denied) this.post();
      }
    } catch (error) {
      console.warn("Couldn't save the access state", error);
      this.scheduleRetry();
      return;
    }
    if (this.unpersisted.denied || this.unpersistedClear !== null) this.scheduleRetry();
    else this.retryDelay = RETRY_MIN_MS;
  }

  /**
   * Takes a record read or written just now, unless the mirror already knows a newer state. A denial always
   * moves the generation on and a clear keeps it, so a record is newer when its generation is higher, or
   * equal and cleared. An unpersisted clear ends once the record has moved past its generation or is clear.
   */
  private take(next: DenialRecord): void {
    const current = this.record;
    if (current !== null) {
      if (next.generation < current.generation) return;
      if (next.generation === current.generation && (next.denied || !current.denied)) return;
    }
    this.record = next;
    if (this.unpersistedClear !== null && (next.generation !== this.unpersistedClear || !next.denied))
      this.unpersistedClear = null;
  }

  /** Runs `update` and tells the listeners if what the page shows (denied or blocked) changed. */
  private change(update: () => void): void {
    const before = [this.isDenied(), this.isBlocked()];
    update();
    if (before[0] !== this.isDenied() || before[1] !== this.isBlocked())
      for (const listener of this.listeners) listener();
  }

  /** Tries the database again later while the record is unknown or a write is pending. */
  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(delay * 2, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.refresh();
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

/** Re-reads the record when the service worker says it recorded a denial. */
export function watchServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (typeof data === "object" && data !== null && (data as { type?: unknown }).type === DENIAL_MESSAGE)
      void current.refresh();
  });
}

/** Whether the account is refused, re-rendering when that changes. */
export function useDenied(): boolean {
  return useSyncExternalStore(current.subscribe, current.isDenied);
}
