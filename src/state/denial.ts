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
 * Each page keeps a mirror of the record for rendering. It is filled from the record before any content is
 * shown (`ready`), so a reload while denied starts denied. After a page writes the record it posts on the
 * `novel-reader-state` BroadcastChannel, and the service worker posts DENIAL_MESSAGE to its pages; either way
 * the other pages read the record again. A record read back never replaces a mirror with a newer generation,
 * since generations only grow.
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

export type ProbeResult = "ok" | "denied" | "session" | "offline" | "failed";

export class Denial {
  private mirror: DenialRecord = { generation: 0, denied: false };
  private loading: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly backend: DenialBackend,
    private readonly channel: DenialChannel | null = null,
  ) {
    channel?.listen(() => void this.refresh());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  isDenied = (): boolean => this.mirror.denied;

  /** The generation this page knows; requests capture it when they are sent. */
  generation(): number {
    return this.mirror.generation;
  }

  /** Settles once the mirror has been filled from the record; content waits for this before it loads. */
  ready(): Promise<void> {
    return (this.loading ??= this.refresh());
  }

  /** Reads the record again (another tab or the service worker changed it). */
  async refresh(): Promise<void> {
    try {
      this.set(await this.backend.getDenial());
    } catch (error) {
      // Without the database the mirror is all there is; it stays as it was.
      console.warn("Couldn't read the access state", error);
    }
  }

  /** Records an owner denial seen by this page and tells the other tabs. */
  async reportDenied(): Promise<void> {
    let next: DenialRecord;
    try {
      next = await this.backend.recordDenial();
    } catch {
      // No database: the denial is still kept for this page.
      next = { generation: this.mirror.generation + 1, denied: true };
    }
    this.set(next);
    this.post();
  }

  /**
   * Clears the flag after a 2xx from `/api`, if no denial was recorded since `seen`, the generation this page
   * knew when it sent that request. Nothing to do while not denied.
   */
  async confirmAuthorised(seen: number): Promise<void> {
    if (!this.mirror.denied) return;
    let next: DenialRecord;
    try {
      next = await this.backend.clearDenial(seen);
    } catch {
      next = this.mirror.generation === seen ? { generation: seen, denied: false } : this.mirror;
    }
    // Read through a call: the mirror may have changed while the transaction ran.
    const cleared = this.isDenied() && !next.denied;
    this.set(next);
    if (cleared) this.post();
  }

  /**
   * Asks the server whether the account is allowed (`GET /api/me`, never answered by the service worker). A
   * 200 clears the flag in every tab, unless a newer denial came in meanwhile; the Worker's 403 records the
   * denial again; anything else leaves it.
   */
  async probe(): Promise<ProbeResult> {
    const seen = this.generation();
    try {
      const response = await withDeadline(PROBE_TIMEOUT_MS, undefined, (signal) =>
        fetch(PROBE_PATH, {
          headers: { accept: "application/json" },
          credentials: "same-origin",
          redirect: "manual",
          cache: "no-store",
          signal,
        }),
      );
      const refusal = await refusalOf(response);
      if (refusal === "denied") {
        await this.reportDenied();
        return "denied";
      }
      if (refusal === "session") {
        reportConnection("session");
        return "session";
      }
      reportConnection("online");
      if (refusal !== null || !response.ok) return "failed";
      await this.confirmAuthorised(seen);
      return "ok";
    } catch (error) {
      if (isNetworkFailure(error) || error instanceof DeadlineError) reportConnection("offline");
      return "offline";
    }
  }

  /**
   * Takes a record read or written just now, unless the mirror already knows a newer state. A denial always
   * moves the generation on and a clear keeps it, so a record is newer when its generation is higher, or
   * equal and cleared.
   */
  private set(next: DenialRecord): void {
    if (next.generation < this.mirror.generation) return;
    if (next.generation === this.mirror.generation && (next.denied || !this.mirror.denied)) return;
    this.mirror = next;
    for (const listener of this.listeners) listener();
  }

  private post(): void {
    try {
      this.channel?.post();
    } catch {
      // A closed channel: other tabs read the record on their next load.
    }
  }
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
