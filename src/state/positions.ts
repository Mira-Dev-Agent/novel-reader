import { log, errorName } from "@/src/lib/diagnostics.ts";
/**
 * Reading positions on this device (shared/positions.ts): one slot per account and novel, kept in IndexedDB and synced
 * with the Worker's positions API. Separate from the reading-state store (store.ts): its own database, queue and
 * schema, so nothing here can damage settings, current chapters or read marks. It follows the same account lifecycle
 * as that store: the owner-denial gate, refusal classification, connection reports, account switches and forced
 * updates.
 *
 * Where an event lives:
 * - *held*: in this page's memory, from the reader action that made it until it is committed to IndexedDB;
 * - *stored*: the slot record in IndexedDB, `pending` until the server answered it. IndexedDB is the authority shared
 *   by tabs; a `BroadcastChannel` tells other tabs a slot changed.
 * The novel's winner is the higher of the held and the stored event (`compareEvents`), whatever chapters they are for.
 *
 * Sending: one request in flight per novel (a Web Lock per slot when available). Retries resend the same event, so
 * the server recognises a repeat. A failed send backs off, and the backoff is stored with the slot, so replacing the
 * pending event with a newer one, or flushing on leaving the page, never sends early. Committed events are sent at
 * most every `SEND_INTERVAL_MS` per novel; flushes (leaving the chapter, the page hiding) send at once unless the slot
 * is backing off.
 *
 * Refusals: an expired session pauses sending until `wake` (session renewal); an owner denial is recorded with the
 * gate, which pauses sending until it clears; any other refusal, a network failure, a 404 (a Worker without the
 * route), 409 (another account signed in; the reading-state store reconciles the account), 426 (app too old), 429 and
 * 5xx keep the event and back off. Only a validation failure (400, 413, 422) stops sending an event. When the account
 * changes, the previous account's slots and held events are dropped.
 *
 * When IndexedDB can't be used, slots live in this page's memory, are sent directly, and count as unsaved for the
 * forced-update reload guard.
 */
import { z } from "zod";
import { CLIENT_VERSION_HEADER } from "arcanum-accounts/version";
import type { Refusal, SyncConnection, SyncGate } from "arcanum-accounts/store";
import {
  PositionAnswer,
  PositionEvent as PositionEventSchema,
  PositionSlot,
  compareEvents,
  higherEvent,
  positionPath,
  type Position,
  type PositionEvent,
} from "@/shared/positions.ts";
import { SYNC_SCOPE_HEADER } from "@/shared/sync.ts";
import { DeadlineError, withDeadline } from "@/src/lib/deadline.ts";

export const POSITIONS_DB = "novel-reader-positions";
const SLOTS = "slots";
const CHANNEL = "novel-reader-positions";

/** Shortest gap between automatic sends of one novel's committed events. */
export const SEND_INTERVAL_MS = 30_000;
/** First and longest wait after a failed send. */
export const MIN_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
/** Deadline for one request, body included. */
export const POSITION_TIMEOUT_MS = 15_000;
/** Wait before trying again when another tab holds a slot's send lock. */
export const LOCK_RETRY_MS = 1_000;

/** A slot as stored: the winning event of one account's novel, and its sending state. */
export interface StoredSlot extends PositionEvent {
  scope: string;
  slug: string;
  /** The event still has to be sent. */
  pending: boolean;
  /** Earliest time of the next send after a failure; 0 or absent when not backing off. */
  retryAt?: number;
  /** The last backoff wait, doubled on each further failure. */
  retryDelay?: number;
  /** When this novel's last automatic send went out. */
  sentAt?: number;
}

/**
 * What a slot change means for a reader showing the novel: `corrected` may move the winner back in time; `account`
 * (with an empty slug) means another account signed in and every slot must be read again.
 */
export type SlotChange = "changed" | "corrected" | "account";

/** Slot storage: IndexedDB, or this page's memory. `update` reads and writes one slot atomically. */
export interface SlotStorage {
  readonly durable: boolean;
  get(scope: string, slug: string): Promise<StoredSlot | undefined>;
  list(scope: string): Promise<StoredSlot[]>;
  /** Runs `change` on the slot in one transaction; it returns the new record, or undefined to leave it as it is. */
  update(
    scope: string,
    slug: string,
    change: (current: StoredSlot | undefined) => StoredSlot | undefined,
  ): Promise<StoredSlot | undefined>;
  /** Deletes every slot of other accounts. */
  keepOnly(scope: string): Promise<void>;
  /** Whether a pending event exists only in this page (memory storage). */
  hasPagePending(): boolean;
}

/** The reading-state store's part in the account lifecycle (store.ts). */
export interface Account {
  scope(): string | null;
  subscribe(listener: () => void): () => void;
  /** Runs the store's sync, which reconciles the signed-in account after a 409. */
  sync(): Promise<void>;
}

export interface PositionOptions {
  account: Account;
  storage?: SlotStorage;
  fetch?: typeof fetch;
  gate: () => SyncGate;
  refusalOf: (response: Response) => Promise<Refusal>;
  connection: SyncConnection;
  /** Asked when the Worker refuses this app version (426) and no position exists only in this page. */
  onUpdateRequired: () => void;
  headers: Record<string, string>;
  appVersion: string;
  newId?: () => string;
  now?: () => number;
  channel?: Pick<BroadcastChannel, "postMessage" | "close"> & {
    onmessage: ((event: MessageEvent) => void) | null;
  };
  /** Runs `task` holding the named cross-tab lock; false (without running it) when another tab holds the lock. */
  withLock?: (name: string, task: () => Promise<void>) => Promise<boolean>;
  timeoutMs?: number;
}

/** A clock correction: the event `eventId` dated `from` now has the earlier time `to`. */
export interface Correction {
  eventId: string;
  from: number;
  to: number;
}

interface Broadcast {
  scope: string;
  slug: string;
  change: SlotChange;
  correction?: Correction;
}

type Listener = (slug: string, change: SlotChange, correction?: Correction) => void;

/** How a request ended when it gave no usable answer. */
type Failure = "retry" | "drop" | "stop";

export class PositionStore {
  /** Events not committed yet, by slug, for `heldScope`. */
  private readonly held = new Map<string, PositionEvent>();
  private heldScope: string | null = null;
  private readonly inFlight = new Set<string>();
  private readonly listeners = new Set<Listener>();
  /** Set by an expired session: nothing is sent until `wake`. */
  private sessionPaused = false;
  /**
   * Set by a 409: the Worker named another account than this copy's. Nothing is sent until the reading-state store,
   * which reconciles the account, reports its next change: a switch (handled by `checkScope`) or a refresh of the same
   * account. The notifications don't say why they fire, so a local edit can end the pause early; the send then gets
   * another 409 and the slot's backoff doubles. That costs a refused request, never a wrong write: the Worker refuses
   * a mismatched scope.
   */
  private reconciling = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When `timer` fires (milliseconds of `now`). */
  private timerAt = Infinity;
  /** Set by `start`'s cleanup: no timer is set until `start` runs again. */
  private stopped = false;
  private lastScope: string | null;
  private storage: SlotStorage;
  private readonly options: PositionOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: PositionOptions) {
    this.options = options;
    this.storage = options.storage ?? indexedDbStorage() ?? memoryStorage();
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.lastScope = options.account.scope();
    // Followed for the store's whole life (the app keeps one), so an account switch drops the previous account's
    // slots even before `start`.
    options.account.subscribe(() => {
      const wasReconciling = this.reconciling;
      this.reconciling = false;
      void this.checkScope();
      if (wasReconciling) this.schedule(0);
    });
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A new event for a reader action happening now. */
  newEvent(chapter: string, position: Position | null): PositionEvent {
    return { chapter, position, savedAt: this.now(), eventId: this.newId() };
  }

  /**
   * Holds an event in memory as the novel's newest, if it beats the one already held. Nothing is held while the account
   * isn't known. Returns whether it was held.
   */
  hold(slug: string, event: PositionEvent): boolean {
    const scope = this.scopeNow();
    if (scope === null) return false;
    const current = this.held.get(slug);
    if (current && compareEvents(event, current) <= 0) return false;
    this.held.set(slug, event);
    this.notify(slug, "changed");
    return true;
  }

  /** The novel's winner: the higher of the held and the stored event, or null when the account isn't known. */
  async winner(slug: string): Promise<PositionEvent | null> {
    const scope = this.scopeNow();
    if (scope === null) return null;
    const stored = await this.readSlot(scope, slug);
    // Another account signed in while the slot was read: its result belongs to the previous account.
    if (!this.isCurrent(scope)) return null;
    return higherEvent(this.held.get(slug) ?? null, stored ? eventOf(stored) : null);
  }

  /**
   * Commits the novel's held event to storage as pending (if it beats the stored one) and schedules its send, at most
   * every `SEND_INTERVAL_MS`. The event stays held until the write committed.
   */
  async commit(slug: string): Promise<void> {
    const scope = this.scopeNow();
    const event = this.held.get(slug);
    if (scope === null || !event) return;
    await this.write(scope, slug, (current) =>
      current && compareEvents(event, current) <= 0
        ? undefined
        : { ...backoffOf(current), ...event, scope, slug, pending: true },
    );
    log("positions", "commit", {
      slug,
      id: event.chapter,
      source: this.storage.durable ? "database" : "memory",
    });
    // A newer event held meanwhile stays held for the next commit.
    if (this.held.get(slug) === event && this.heldScope === scope) this.held.delete(slug);
    if (!this.isCurrent(scope)) return;
    this.broadcast({ scope, slug, change: "changed" });
    this.schedule(0);
  }

  /**
   * Commits held events (one novel's, or all) and sends due pending events now, unless backing off; used when leaving
   * a chapter and when the page hides. `keepalive` lets the request outlive the page.
   */
  async flush(slug?: string, keepalive = false): Promise<void> {
    const slugs = slug === undefined ? [...this.held.keys()] : [slug];
    for (const s of slugs) await this.commit(s);
    try {
      await this.drain({ throttle: false, keepalive, only: slug });
      log("positions", "flush settled", { slug, count: slugs.length });
    } catch (error) {
      log("positions", "flush failed", { slug, error: errorName(error) }, "warn");
      throw error;
    }
  }

  /**
   * Fetches the novel's slot from the account and stores its winner if it beats the stored one. Returns the novel's
   * winner afterwards, or null when the account couldn't be asked (the local winner stays).
   */
  async pull(slug: string): Promise<PositionEvent | null> {
    const scope = this.scopeNow();
    if (scope === null || !(await this.mayRequest())) {
      log("positions", "pull skipped", { slug });
      return null;
    }
    const answer = await this.request(scope, positionPath(slug), { method: "GET" });
    if (isFailure(answer) || !this.isCurrent(scope)) {
      log("positions", "pull stopped", { slug, reason: isFailure(answer) ? answer : "account" }, "warn");
      return null;
    }
    const parsed = PositionSlot.safeParse(answer.body);
    if (!parsed.success) {
      log("positions", "invalid pull", { slug }, "warn");
      return null;
    }
    log("positions", "pull", { slug, id: parsed.data.winner?.chapter });
    if (parsed.data.winner) await this.adopt(scope, slug, parsed.data.winner);
    if (!this.isCurrent(scope)) return null;
    return this.winner(slug);
  }

  /**
   * Whether a position exists only in this page: held, or pending in memory storage. The forced-update reload waits
   * while this is true; pending events in IndexedDB survive the reload and are sent by the new build.
   */
  hasPageOnly(): boolean {
    return this.held.size > 0 || this.storage.hasPagePending();
  }

  /** Sends due pending events now; used once the sign-in session was renewed. */
  wake(): Promise<void> {
    this.sessionPaused = false;
    return this.drain({ throttle: false });
  }

  /**
   * Ends a pause from an expired session once an authenticated answer shows the session works again (renewed in
   * another tab, for example); does nothing otherwise.
   */
  resume(): void {
    if (this.sessionPaused) void this.wake();
  }

  /**
   * Sends pending events now and whenever the page becomes visible, the device comes back online or the gate clears;
   * follows other tabs' slot changes and account switches. The cleanup removes the listeners and the timer.
   */
  start(): () => void {
    const wake = () => {
      if (document.visibilityState === "visible") void this.drain({ throttle: false });
    };
    const hide = () => {
      if (document.visibilityState === "hidden") void this.flush(undefined, true);
    };
    const pagehide = () => void this.flush(undefined, true);
    const gate = this.options.gate();
    let wasBlocked = gate.isBlocked();
    const unsubscribeGate = gate.subscribe(() => {
      const blocked = gate.isBlocked();
      if (wasBlocked && !blocked) void this.drain({ throttle: false });
      wasBlocked = blocked;
    });
    this.stopped = false;
    const channel = this.options.channel ?? openChannel();
    if (channel)
      channel.onmessage = (message: MessageEvent) => {
        const data = message.data as Partial<Broadcast> | null;
        if (!data || typeof data.slug !== "string" || data.scope !== this.scopeNow()) return;
        if (data.change === "corrected" && data.correction) {
          this.dropCorrected(data.slug, data.correction);
          this.notify(data.slug, "corrected", data.correction);
        } else this.notify(data.slug, "changed");
      };
    this.channel = channel;
    document.addEventListener("visibilitychange", wake);
    document.addEventListener("visibilitychange", hide);
    addEventListener("online", wake);
    addEventListener("pagehide", pagehide);
    void this.drain({ throttle: false });
    return () => {
      document.removeEventListener("visibilitychange", wake);
      document.removeEventListener("visibilitychange", hide);
      removeEventListener("online", wake);
      removeEventListener("pagehide", pagehide);
      unsubscribeGate();
      if (channel) {
        channel.onmessage = null;
        channel.close();
      }
      this.channel = null;
      this.stopped = true;
      this.clearTimer();
    };
  }

  private channel: PositionOptions["channel"] | null = null;

  // ---------------------------------------------------------------------------------------------------------------
  // Account

  /** The signed-in account, dropping held events first if it changed. */
  private scopeNow(): string | null {
    const scope = this.options.account.scope();
    if (scope !== this.heldScope) {
      this.held.clear();
      this.heldScope = scope;
    }
    return scope;
  }

  /** Whether `scope` is still the signed-in account (checked after every wait, before using a result). */
  private isCurrent(scope: string): boolean {
    return this.options.account.scope() === scope;
  }

  /** Drops a held copy of an event's version that a clock correction replaced. */
  private dropCorrected(slug: string, correction: Correction): void {
    const held = this.held.get(slug);
    if (held?.eventId === correction.eventId && held.savedAt === correction.from) this.held.delete(slug);
  }

  /** On an account switch, drops the previous account's slots (their pending events are never sent). */
  private async checkScope(): Promise<void> {
    const scope = this.scopeNow();
    if (scope === this.lastScope) return;
    log("positions", "account changed");
    const previous = this.lastScope;
    this.lastScope = scope;
    if (scope === null) return;
    if (previous !== null) await this.storage.keepOnly(scope).catch(() => undefined);
    this.notify("", "account");
    void this.drain({ throttle: false });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Storage

  private async readSlot(scope: string, slug: string): Promise<StoredSlot | undefined> {
    try {
      return await this.storage.get(scope, slug);
    } catch {
      this.fallBackToMemory();
      return this.storage.get(scope, slug);
    }
  }

  /**
   * Writes a slot; when IndexedDB fails, slots move to this page's memory for the rest of its life. Nothing is written
   * once `scope` is no longer the signed-in account: the check runs inside the transaction, so a write can't land
   * after the switch's `keepOnly` and bring back the previous account's slot.
   */
  private async write(
    scope: string,
    slug: string,
    write: (current: StoredSlot | undefined) => StoredSlot | undefined,
  ): Promise<StoredSlot | undefined> {
    const change = (current: StoredSlot | undefined) => (this.isCurrent(scope) ? write(current) : undefined);
    try {
      return await this.storage.update(scope, slug, change);
    } catch (error) {
      log("positions", "write failed", { slug, error: errorName(error) }, "warn");
      if (!this.storage.durable) throw error;
      console.warn("Reading positions can't be stored; keeping them in this page", error);
      this.fallBackToMemory();
      return this.storage.update(scope, slug, change);
    }
  }

  private fallBackToMemory(): void {
    if (this.storage.durable) this.storage = memoryStorage();
  }

  /** Stores a server winner if it beats the stored event; a stored pending event it beats is not sent any more. */
  private async adopt(scope: string, slug: string, winner: PositionEvent): Promise<void> {
    // An object, so the check after the await isn't narrowed to its starting value.
    const result = { adopted: false };
    await this.write(scope, slug, (current) => {
      if (current && compareEvents(winner, current) <= 0) return undefined;
      result.adopted = true;
      return {
        ...winner,
        scope,
        slug,
        pending: false,
        // The novel's backoff stays: a reachable GET says nothing about a rate limit or outage on sends.
        ...backoffOf(current),
      };
    });
    if (result.adopted && this.isCurrent(scope)) {
      this.notify(slug, "changed");
      this.broadcast({ scope, slug, change: "changed" });
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Sending

  private async mayRequest(): Promise<boolean> {
    if (this.sessionPaused || this.reconciling) return false;
    const gate = this.options.gate();
    await gate.ready();
    return this.mayRequestNow();
  }

  /** The same check without waiting for the gate, made right before each request is dispatched. */
  private mayRequestNow(): boolean {
    return !this.sessionPaused && !this.reconciling && !this.options.gate().isBlocked();
  }

  /**
   * Sends due pending events of the signed-in account. `throttle` also waits for `SEND_INTERVAL_MS` since the novel's
   * last send; backoff always applies. Schedules the next attempt for slots not due yet.
   */
  private async drain(options: {
    throttle: boolean;
    keepalive?: boolean;
    only?: string | undefined;
  }): Promise<void> {
    const scope = this.scopeNow();
    if (scope === null || !(await this.mayRequest())) return;
    let slots: StoredSlot[];
    try {
      slots = await this.storage.list(scope);
    } catch {
      this.fallBackToMemory();
      slots = await this.storage.list(scope);
    }
    for (const slot of slots) {
      if (!slot.pending || (options.only !== undefined && slot.slug !== options.only)) continue;
      const due = dueAt(slot, options.throttle);
      if (due > this.now()) {
        this.schedule(due - this.now());
        continue;
      }
      // Reserved before any wait, so two drains in this tab never send the same novel at once.
      // Keyed by account too, so a request still out for the previous account never blocks the new one's send.
      const reservation = slotKey(scope, slot.slug);
      if (this.inFlight.has(reservation)) continue;
      this.inFlight.add(reservation);
      let sent: "stop" | "done" | "resend";
      try {
        // Checked before every request: an earlier one may have found the session expired, the account denied or
        // another account signed in.
        if (!this.isCurrent(scope) || !(await this.mayRequest())) return;
        sent = await this.sendSlot(scope, slot, options.keepalive ?? false);
      } finally {
        this.inFlight.delete(reservation);
      }
      if (sent === "stop") {
        // The pause that stopped this send may already have cleared while the slot was still reserved here, in which
        // case the drain that cleared it skipped the slot: try again now. A pause still in force schedules nothing.
        if (this.isCurrent(scope) && this.mayRequestNow()) this.schedule(0);
        return;
      }
      // A re-dated event is sent again at once, past the send interval: it was never accepted.
      if (sent === "resend")
        await this.drain({ throttle: false, keepalive: options.keepalive ?? false, only: slot.slug });
    }
  }

  /**
   * Makes sure an automatic drain runs within `delay`. The timer keeps the earliest deadline asked for, so a later,
   * longer wait (another novel's backoff) never postpones an earlier one.
   */
  private schedule(delay: number): void {
    if (this.stopped) return;
    const at = this.now() + Math.max(0, delay);
    if (this.timer !== null && this.timerAt <= at) return;
    this.clearTimer();
    this.timerAt = at;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.timerAt = Infinity;
        void this.drain({ throttle: true });
      },
      Math.max(0, delay),
    );
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.timerAt = Infinity;
  }

  /**
   * Sends the slot's pending event under its cross-tab lock; the caller has reserved the slot in `inFlight`. Returns
   * `"stop"` when the drain must stop (an expired session, a denial, another account), `"resend"` when a clock
   * correction left the re-dated event to send again, else `"done"`.
   */
  private async sendSlot(
    scope: string,
    slot: StoredSlot,
    keepalive: boolean,
  ): Promise<"stop" | "done" | "resend"> {
    const slug = slot.slug;
    // Objects, so the checks after the awaits aren't narrowed to their starting values.
    const result: { resend: boolean; stop: boolean; sent: PositionEvent | null } = {
      resend: false,
      stop: false,
      sent: null,
    };
    const acquired = await (this.options.withLock ?? slotLock)(`${CHANNEL}:${scope}:${slug}`, async () => {
      // Read again under the lock: another tab may have sent or replaced the event.
      const current = await this.readSlot(scope, slug);
      if (!current?.pending || (current.retryAt ?? 0) > this.now()) return;
      const sent = eventOf(current);
      const sentAt = this.now();
      await this.write(scope, slug, (s) => (s ? { ...s, sentAt } : undefined));
      // Checked again right before dispatch: a request elsewhere may have been refused, or the account switched,
      // while the lock and storage were awaited. A send that doesn't go out gives its send time back, so it doesn't
      // hold the next automatic send for the send interval.
      if (!this.isCurrent(scope) || !this.mayRequestNow()) {
        await this.write(scope, slug, (s) => {
          if (s?.sentAt !== sentAt) return undefined;
          const restored = { ...s };
          if (current.sentAt === undefined) delete restored.sentAt;
          else restored.sentAt = current.sentAt;
          return restored;
        });
        result.stop = true;
        return;
      }
      result.sent = sent;
      const answer = await this.request(scope, positionPath(slug), {
        method: "PUT",
        body: JSON.stringify(sent),
        keepalive,
      });
      if (answer === "stop") {
        result.stop = true;
        return;
      }
      if (answer === "drop") return this.retire(scope, slug, sent);
      const parsed = answer === "retry" ? null : PositionAnswer.safeParse(answer.body);
      // An answer about another event than the one sent is not applied to it.
      if (!parsed?.success || parsed.data.eventId !== sent.eventId) return this.backoff(scope, slug);
      result.resend = await this.apply(scope, slug, sent, parsed.data);
    });
    // Another tab is sending this novel: try again shortly, in case it finishes with an older event than the one
    // stored by then.
    if (!acquired) {
      this.schedule(LOCK_RETRY_MS);
      return "done";
    }
    if (result.stop) return "stop";
    if (result.resend) return "resend";
    // A newer event stored while this one was out is sent at its own time.
    const after = await this.readSlot(scope, slug);
    if (after?.pending && result.sent && after.eventId !== result.sent.eventId)
      this.schedule(dueAt(after, true) - this.now());
    return "done";
  }

  /**
   * One request with the account checks applied to its answer. Returns the parsed JSON body of a 2xx for the asked
   * account; `"drop"` for a validation failure; `"stop"` when nothing more may be sent for now (an expired session or a
   * denial, both of which pause sending, or another account signed in, after its reconciliation ran), with the event
   * kept; or `"retry"` for anything to try again later.
   */
  private async request(
    scope: string,
    path: string,
    init: { method: string; body?: string; keepalive?: boolean },
  ): Promise<{ body: unknown } | Failure> {
    const gate = this.options.gate();
    const seen = gate.stamp();
    let answer: { status: number; ok: boolean; refusal: Refusal; scope: string | null; body: unknown };
    try {
      answer = await withDeadline(
        this.options.timeoutMs ?? POSITION_TIMEOUT_MS,
        undefined,
        async (signal) => {
          const response = await this.fetchImpl(path, {
            method: init.method,
            headers: {
              ...this.options.headers,
              [CLIENT_VERSION_HEADER]: this.options.appVersion,
              [SYNC_SCOPE_HEADER]: scope,
              ...(init.body === undefined
                ? { accept: "application/json" }
                : { "content-type": "application/json" }),
            },
            ...(init.body === undefined ? {} : { body: init.body }),
            credentials: "same-origin",
            redirect: "manual",
            keepalive: init.keepalive ?? false,
            signal,
          });
          log(
            "positions",
            "http",
            { source: init.method, status: response.status },
            response.ok ? "info" : "warn",
          );
          const refusal = await this.options.refusalOf(response);
          const body: unknown = refusal === null && response.ok ? await response.json() : undefined;
          return {
            status: response.status,
            ok: response.ok,
            refusal,
            scope: response.headers.get(SYNC_SCOPE_HEADER),
            body,
          };
        },
      );
    } catch (error) {
      log("positions", "request failed", { source: init.method, error: errorName(error) }, "warn");
      if (this.options.connection.isNetworkFailure(error) || error instanceof DeadlineError)
        this.options.connection.report("offline");
      return "retry";
    }
    const { connection } = this.options;
    if (answer.refusal === "session") {
      connection.report("session");
      this.sessionPaused = true;
      return "stop";
    }
    if (answer.refusal === "denied") {
      await gate.reportDenied();
      return "stop";
    }
    connection.report("online");
    if (answer.refusal !== null) return "retry";
    if (answer.ok) {
      connection.authenticated();
      void gate.confirmAuthorised(seen);
      // Accepted only when the answer names the account the request was for.
      return answer.scope === scope ? { body: answer.body } : "retry";
    }
    if (answer.status === 426) {
      if (!this.hasPageOnly()) this.options.onUpdateRequired();
      return "retry";
    }
    if (answer.status === 409) {
      // Another account may be signed in: the reading-state store's sync reconciles the account, and `checkScope`
      // drops this one's slots if it switched. The event is kept until then, and retried if the account stayed.
      this.reconciling = true;
      await this.backoff(scope, slugOfPath(path));
      void this.options.account.sync().catch(() => undefined);
      return "stop";
    }
    return [400, 413, 422].includes(answer.status) ? "drop" : "retry";
  }

  /** Records a failed send: the slot's next attempt waits, whatever event it holds by then. */
  private async backoff(scope: string, slug: string): Promise<void> {
    const now = this.now();
    const written = await this.write(scope, slug, (s) => {
      if (!s) return undefined;
      const retryDelay = Math.min(Math.max((s.retryDelay ?? 0) * 2, MIN_BACKOFF_MS), MAX_BACKOFF_MS);
      return { ...s, retryDelay, retryAt: now + retryDelay };
    });
    if (written && !this.sessionPaused) this.schedule((written.retryAt ?? now) - now);
  }

  /** Stops sending an event the server refused as invalid; it stays the local winner. */
  private async retire(scope: string, slug: string, sent: PositionEvent): Promise<void> {
    console.warn("Reading position rejected and not sent again", sent);
    await this.write(scope, slug, (s) =>
      s && sameEvent(s, sent) ? { ...withoutBackoff(s), pending: false } : undefined,
    );
  }

  /**
   * Applies the server's answer to the slot in one transaction, then tells readers and other tabs. Returns whether a
   * clock correction left the re-dated event to send again.
   */
  private async apply(
    scope: string,
    slug: string,
    sent: PositionEvent,
    answer: PositionAnswer,
  ): Promise<boolean> {
    // An object, so the checks after the await aren't narrowed to their starting values.
    const outcome: { change: SlotChange; resend: boolean; correction?: Correction } = {
      change: "changed",
      resend: false,
    };
    await this.write(scope, slug, (current) => {
      if (!current) return undefined;
      if (answer.result === "clock") {
        // Corrected only if the slot still holds the event exactly as sent; a newer event replaced it otherwise.
        if (!current.pending || !sameEvent(current, sent)) return undefined;
        outcome.change = "corrected";
        outcome.correction = { eventId: sent.eventId, from: sent.savedAt, to: answer.serverTime };
        const corrected: StoredSlot = { ...withoutBackoff(current), savedAt: answer.serverTime };
        if (answer.winner && compareEvents(answer.winner, corrected) > 0)
          return { ...answer.winner, scope, slug, pending: false, ...sentAtOf(current) };
        outcome.resend = true;
        return { ...corrected, pending: true, retryAt: 0 };
      }
      let next: StoredSlot = withoutBackoff(current);
      if (current.eventId === sent.eventId) next = { ...next, pending: false };
      if (compareEvents(answer.winner, next) > 0)
        next = { ...answer.winner, scope, slug, pending: false, ...sentAtOf(current) };
      return next;
    });
    if (!this.isCurrent(scope)) return false;
    if (outcome.correction) this.dropCorrected(slug, outcome.correction);
    this.notify(slug, outcome.change, outcome.correction);
    this.broadcast({
      scope,
      slug,
      change: outcome.change,
      ...(outcome.correction ? { correction: outcome.correction } : {}),
    });
    return outcome.resend;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Notifications

  private notify(slug: string, change: SlotChange, correction?: Correction): void {
    if (change === "corrected") log("positions", "corrected", { slug }, "warn");
    for (const listener of this.listeners) listener(slug, change, correction);
  }

  private broadcast(message: Broadcast): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      // Other tabs pick the change up on their next read.
    }
  }
}

function isFailure(answer: { body: unknown } | Failure): answer is Failure {
  return typeof answer === "string";
}

/** The novel slug of a positions request path. */
function slugOfPath(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** When a pending slot may be sent: after its backoff, and with `throttle` after the send interval too. */
function dueAt(slot: StoredSlot, throttle: boolean): number {
  return Math.max(slot.retryAt ?? 0, throttle && slot.sentAt ? slot.sentAt + SEND_INTERVAL_MS : 0);
}

function eventOf(slot: PositionEvent): PositionEvent {
  return { chapter: slot.chapter, position: slot.position, savedAt: slot.savedAt, eventId: slot.eventId };
}

function sameEvent(a: PositionEvent, b: PositionEvent): boolean {
  return a.eventId === b.eventId && a.savedAt === b.savedAt;
}

function backoffOf(slot: StoredSlot | undefined): Pick<StoredSlot, "retryAt" | "retryDelay" | "sentAt"> {
  if (!slot) return {};
  return {
    ...(slot.retryAt === undefined ? {} : { retryAt: slot.retryAt }),
    ...(slot.retryDelay === undefined ? {} : { retryDelay: slot.retryDelay }),
    ...sentAtOf(slot),
  };
}

function sentAtOf(slot: StoredSlot): Pick<StoredSlot, "sentAt"> {
  return slot.sentAt === undefined ? {} : { sentAt: slot.sentAt };
}

function withoutBackoff(slot: StoredSlot): StoredSlot {
  const rest = { ...slot };
  delete rest.retryAt;
  delete rest.retryDelay;
  return rest;
}

function openChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
}

/**
 * Runs `task` holding the slot's Web Lock and returns true, or returns false without running it when another tab
 * holds the lock; runs it directly where Web Locks don't exist.
 */
async function slotLock(name: string, task: () => Promise<void>): Promise<boolean> {
  if (typeof navigator === "undefined" || !("locks" in navigator)) {
    await task();
    return true;
  }
  return navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await task();
    return true;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Storage implementations

const slotKey = (scope: string, slug: string) => `${scope}\n${slug}`;

const Time = z.int().min(0).max(Number.MAX_SAFE_INTEGER);

/** A stored slot as written by this module; records from an older or damaged database are checked against it. */
const StoredSlotSchema = z.intersection(
  PositionEventSchema,
  z.object({
    scope: z.string().min(1),
    slug: z.string().min(1),
    pending: z.boolean(),
    retryAt: Time.optional(),
    retryDelay: Time.optional(),
    sentAt: Time.optional(),
  }),
);

/** The record if it is a valid slot, else undefined (it is then overwritten by the next write). */
function validSlot(record: unknown): StoredSlot | undefined {
  const parsed = StoredSlotSchema.safeParse(record);
  return parsed.success ? (record as StoredSlot) : undefined;
}

/** Slots in this page's memory. */
export function memoryStorage(): SlotStorage {
  const slots = new Map<string, StoredSlot>();
  return {
    durable: false,
    get: (scope, slug) => Promise.resolve(slots.get(slotKey(scope, slug))),
    list: (scope) => Promise.resolve([...slots.values()].filter((s) => s.scope === scope)),
    update(scope, slug, change) {
      const key = slotKey(scope, slug);
      const next = change(slots.get(key));
      if (next) slots.set(key, next);
      return Promise.resolve(next ?? slots.get(key));
    },
    keepOnly(scope) {
      for (const [key, slot] of slots) if (slot.scope !== scope) slots.delete(key);
      return Promise.resolve();
    },
    hasPagePending: () => [...slots.values()].some((s) => s.pending),
  };
}

/**
 * Slots in IndexedDB (`POSITIONS_DB`, object store `slots` keyed `[scope, slug]` with a `scope` index). Null when
 * IndexedDB doesn't exist; a database that fails to open fails each call, and the store falls back to memory.
 */
export function indexedDbStorage(name = POSITIONS_DB): SlotStorage | null {
  if (typeof indexedDB === "undefined") return null;
  let opened: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(SLOTS, { keyPath: ["scope", "slug"] });
        store.createIndex("scope", "scope");
      };
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(request.error ?? new Error("IndexedDB open failed"));
      };
    }).catch((error: unknown) => {
      opened = null;
      throw error;
    }));
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => T | Promise<T>) => {
    const db = await open();
    const tx = db.transaction(SLOTS, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => {
        resolve();
      };
      tx.onerror = () => {
        reject(tx.error ?? new Error("IndexedDB transaction failed"));
      };
      tx.onabort = () => {
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      };
    });
    // Observed at once, so a transaction that fails while `work` is failing too isn't reported as unhandled.
    done.catch(() => undefined);
    let result: T;
    try {
      result = await work(tx.objectStore(SLOTS));
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Already finished or aborted.
      }
      throw error;
    }
    await done;
    return result;
  };
  const ask = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(request.error ?? new Error("IndexedDB request failed"));
      };
    });
  return {
    durable: true,
    get: (scope, slug) => run("readonly", async (store) => validSlot(await ask(store.get([scope, slug])))),
    list: (scope) =>
      run("readonly", async (store) =>
        (await ask(store.index("scope").getAll(scope))).flatMap((r: unknown) => validSlot(r) ?? []),
      ),
    update: (scope, slug, change) =>
      run("readwrite", async (store) => {
        // Only IndexedDB requests are awaited inside the transaction, so it stays active until the put.
        const current = validSlot(await ask(store.get([scope, slug])));
        const next = change(current);
        if (next) store.put(next);
        return next ?? current;
      }),
    keepOnly: (scope) =>
      run("readwrite", async (store) => {
        const keys = (await ask(store.getAllKeys())) as unknown[];
        for (const key of keys) if (!Array.isArray(key) || key[0] !== scope) store.delete(key as IDBValidKey);
      }),
    hasPagePending: () => false,
  };
}
