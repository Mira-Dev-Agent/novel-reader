/**
 * The downloads database (IndexedDB): downloaded chapter files, snapshots of the library and manifests for
 * browsing offline, which parts of each novel were downloaded as a whole, and the sizes of cached covers (the
 * images themselves are in the service worker's covers cache).
 *
 * Object stores (schema version 3):
 * - `chapterMeta` [slug, id, lang] → { slug, id, lang, rev, size, savedAt }: what is stored, read on its own
 *   so listing a novel's downloads never loads the chapter text;
 * - `chapterData` [slug, id, lang] → { slug, id, lang, data }: the chapter file as downloaded;
 * - `snapshots` key → { key, data, size, savedAt }: `library.json` and `novels/<slug>/novel.json`;
 * - `novels` slug → { slug, wholeNovel, wholeParts }: the novel or parts downloaded as a whole;
 * - `covers` [slug, key] → { slug, key, size };
 * - `epochs` slug → { slug, epoch }: the novel's download epoch (version 2; see below);
 * - `state` key → app-wide records (version 3): `denial` → { key, generation, denied }, the one authoritative
 *   record of whether the server refused this account (see src/state/denial.ts).
 * A chapter's meta and data records are always written and deleted together in one transaction.
 *
 * Download epochs: an explicit delete of a novel's downloads bumps its epoch first. A download or cover save
 * captures the epoch when it starts, and every write it makes (a chapter, a whole-download flag, a cover
 * record) checks the epoch inside the same readwrite transaction as the write and aborts without writing if
 * it changed (`EpochChangedError`). Because the check and the write share one transaction, a bump from
 * another tab can't slip in between, so nothing a download started before the delete can land after it. The
 * epoch record is never deleted, so the counter only moves forward.
 *
 * The schema changes only through MIGRATIONS: entry n upgrades a database at version n to version n + 1, and
 * opening runs every step from the stored version up, so a database from any earlier release is brought up
 * to date in order without losing what it holds. Steps already applied never run again.
 *
 * Every record is data from an earlier session (or an older app), so readers re-validate it with the shared
 * parsers before use (content.ts, downloads.ts); this module only stores and returns it.
 */
import type { Lang } from "@/shared/schema.ts";

export const DB_NAME = "novel-reader-offline";

export interface ChapterMeta {
  slug: string;
  id: string;
  lang: Lang;
  /** The manifest's version tag for this file when it was downloaded; null when the manifest had none. */
  rev: string | null;
  /** Size of the file as downloaded, in bytes. */
  size: number;
  savedAt: number;
}

export interface ChapterData {
  slug: string;
  id: string;
  lang: Lang;
  data: unknown;
}

export interface Snapshot {
  key: string;
  data: unknown;
  size: number;
  savedAt: number;
}

export interface NovelRecord {
  slug: string;
  /** The whole novel was downloaded, so chapters added later count as new. */
  wholeNovel: boolean;
  /** Parts downloaded as a whole, by the id of their first chapter ("" for chapters before the first part). */
  wholeParts: string[];
}

export interface CoverRecord {
  slug: string;
  key: string;
  size: number;
}

/**
 * What an automatic save must still find when it writes (`putChapterIfCurrent`), read in one transaction when
 * the save is scheduled (`captureChapterWrite`): the novel's epoch and whole-novel delete count, the chapter's
 * deletion counter, the denial record's generation, and the chapter's write counter (moved on by every write
 * or delete of its files).
 */
export interface ChapterWriteGuard {
  epoch: number;
  novelDeletes: number;
  chapterEpoch: number;
  denialGeneration: number;
  writes: number;
}

/** A chapter file to store, with the version tag and size it was downloaded with. */
export interface ChapterFileToStore {
  lang: Lang;
  data: unknown;
  rev: string | null;
  size: number;
}

export type Migration = (db: IDBDatabase, transaction: IDBTransaction) => void;

/** Schema steps; MIGRATIONS[n] takes version n to n + 1. Append new steps; never change released ones. */
export const MIGRATIONS: readonly Migration[] = [
  (db) => {
    const chapterKey = ["slug", "id", "lang"];
    db.createObjectStore("chapterMeta", { keyPath: chapterKey });
    db.createObjectStore("chapterData", { keyPath: chapterKey });
    db.createObjectStore("snapshots", { keyPath: "key" });
    db.createObjectStore("novels", { keyPath: "slug" });
    db.createObjectStore("covers", { keyPath: ["slug", "key"] });
  },
  (db) => {
    db.createObjectStore("epochs", { keyPath: "slug" });
  },
  (db) => {
    db.createObjectStore("state", { keyPath: "key" });
  },
  (db) => {
    // Per-chapter deletion counters (`bumpChapterEpochs`), keyed like the chapter stores without the language.
    db.createObjectStore("chapterEpochs", { keyPath: ["slug", "id"] });
  },
];

/**
 * The shared denial record: whether the server refused this account; the number of refusals ever recorded
 * (never reset); the observation that made the current generation; and, per observation origin, the highest
 * sequence number recorded (see `recordDenialIn`).
 */
export interface DenialRecord {
  generation: number;
  denied: boolean;
  last: string | null;
  recorded: Record<string, number>;
}

/** What recording an observation did: the record afterwards, and whether this write added a generation. */
export interface DenialWrite {
  record: DenialRecord;
  advanced: boolean;
}

/** What a clear did: the record afterwards, and whether this transaction changed it. */
export interface DenialClear {
  record: DenialRecord;
  changed: boolean;
}

/**
 * Makes observation ids for one context (a page load, or one run of the service worker): `<origin>:<sequence>`,
 * with a random origin for the context and a sequence that counts up from 1 in the order the context
 * observes denials.
 */
export function observationSource(): () => string {
  const origin = crypto.randomUUID();
  let sequence = 0;
  return () => {
    sequence += 1;
    return `${origin}:${String(sequence)}`;
  };
}

/** An observation id's origin and sequence; an id without a sequence counts as its origin's only one. */
export function parseObservation(id: string): { origin: string; sequence: number } {
  const at = id.lastIndexOf(":");
  const sequence = at < 0 ? NaN : Number(id.slice(at + 1));
  if (!Number.isSafeInteger(sequence) || sequence < 1) return { origin: id, sequence: 1 };
  return { origin: id.slice(0, at), sequence };
}

/**
 * Whether `record` already accounts for the observation `id`: its origin has a sequence at least as high
 * recorded. Either that id was recorded itself, or a later observation of the same context was; the context
 * observed this one first, so whatever cleared the later one came after this one as well.
 */
export function isRecorded(record: DenialRecord, id: string): boolean {
  const { origin, sequence } = parseObservation(id);
  return (record.recorded[origin] ?? 0) >= sequence;
}

const DENIAL_KEY = "denial";
/** The service worker's cover gate (`CoverGate`), kept beside the denial record. */
const COVER_GATE_KEY = "cover-gate";
/**
 * Where earlier builds of this store kept the worker's "unresolved" mark (`{ key, at }`, the time of a cover
 * 403 it couldn't classify). Read only to carry such a mark into the gate (`coverGateOf`); every gate write
 * deletes it.
 */
const LEGACY_UNRESOLVED_KEY = "cover-unresolved";

/**
 * One cover request in the service worker's cover gate. `generation` numbers the requests in the order they
 * began; `run` identifies the run of the worker that made it (a random id per start of the worker).
 * `clearedFrom` is null while the request is open (sent, its answer not yet settled), and otherwise the
 * first generation whose fresh cover ends the entry: a request that began after this one's 403 was found
 * unresolved.
 */
export interface CoverGateEntry {
  generation: number;
  run: string;
  clearedFrom: number | null;
}

/**
 * The service worker's durable record of cover requests that may have been answered with the owner denial
 * without that being recorded: requests still open, and 403s it couldn't classify. `next` is the generation
 * the next request gets. Each request is entered before it is sent (`beginCoverIn`), so a worker that stops
 * at any point after sending it leaves an entry behind. Other runs find it open under another run's id and
 * hold cached covers back on it (`coverGateBlocks`); once that run is known to have stopped, the entry waits
 * only for a fresh cover to a request that began afterwards (`beginCoverIn`).
 */
export interface CoverGate {
  next: number;
  entries: CoverGateEntry[];
}

/**
 * How a cover request ended: `settled` (its answer was anything but an unclassified 403, or its owner denial
 * is in the denial record), `fresh` (a fresh cover: the server accepted the account when it answered) or
 * `unresolved` (a 403 whose body couldn't be classified).
 */
export type CoverOutcome = "settled" | "fresh" | "unresolved";

/**
 * Reads a stored gate; none (a 1.4.0 database, or no cover requested yet) reads as empty. A legacy
 * "unresolved" mark becomes an entry that only a later request's fresh cover ends, as the mark was.
 */
export function coverGateOf(stored: unknown, legacy?: unknown): CoverGate {
  const r = (typeof stored === "object" && stored !== null ? stored : {}) as {
    next?: unknown;
    entries?: unknown;
  };
  const entries: CoverGateEntry[] = [];
  if (Array.isArray(r.entries))
    for (const e of r.entries as unknown[]) {
      const entry = (typeof e === "object" && e !== null ? e : {}) as Partial<
        Record<keyof CoverGateEntry, unknown>
      >;
      if (typeof entry.generation !== "number") continue;
      entries.push({
        generation: entry.generation,
        run: typeof entry.run === "string" ? entry.run : "",
        // An unreadable value is kept as unresolved from its own generation on, so it still holds covers back.
        clearedFrom:
          entry.clearedFrom === null
            ? null
            : typeof entry.clearedFrom === "number"
              ? entry.clearedFrom
              : entry.generation,
      });
    }
  let next = typeof r.next === "number" ? r.next : 1;
  for (const entry of entries) next = Math.max(next, entry.generation + 1);
  if (typeof legacy === "object" && legacy !== null && "at" in legacy) {
    entries.push({ generation: next, run: "", clearedFrom: next });
    next += 1;
  }
  return { next, entries };
}

/**
 * The gate after the run `run` begins a cover request, and that request's generation. Open entries of the
 * runs in `abandoned` (runs known to have stopped, so their answers will never be settled) become unresolved
 * from this request on, so its fresh cover, or a later one's, ends them. Open entries of any other run are
 * left open: that run may still be alive and receive a 403 for them, so they keep holding covers back until
 * it settles them itself, or until it is known to have stopped.
 */
export function beginCoverIn(
  gate: CoverGate,
  run: string,
  abandoned: ReadonlySet<string> = new Set(),
): { gate: CoverGate; generation: number } {
  const generation = gate.next;
  const entries = gate.entries.map((entry) =>
    entry.clearedFrom === null && entry.run !== run && abandoned.has(entry.run)
      ? { ...entry, clearedFrom: generation }
      : entry,
  );
  entries.push({ generation, run, clearedFrom: null });
  return { gate: { next: generation + 1, entries }, generation };
}

/**
 * The gate after the request `generation` ended with `outcome` (see `CoverOutcome`). A fresh cover also
 * ends every unresolved entry it comes after: the server accepted the account after those 403s. An
 * unresolved request is ended only by a request that begins from now on, which comes after its 403 arrived.
 */
export function settleCoverIn(gate: CoverGate, generation: number, outcome: CoverOutcome): CoverGate {
  if (outcome === "unresolved") {
    const found = gate.entries.some((entry) => entry.generation === generation);
    const entries = gate.entries.map((entry) =>
      entry.generation === generation ? { ...entry, clearedFrom: gate.next } : entry,
    );
    // An entry that is missing still records the 403, so it holds covers back like any other.
    if (!found) entries.push({ generation, run: "", clearedFrom: gate.next });
    return { next: gate.next, entries };
  }
  return {
    next: gate.next,
    entries: gate.entries.filter(
      (entry) =>
        entry.generation !== generation &&
        !(outcome === "fresh" && entry.clearedFrom !== null && entry.clearedFrom <= generation),
    ),
  };
}

/**
 * Whether the gate holds cached covers back from the run `run`: an unresolved entry, or an entry another
 * run left open. This run's own open requests don't count: it settles their answers itself, and tracks
 * their 403s in memory while it classifies them.
 */
export function coverGateBlocks(gate: CoverGate, run: string): boolean {
  return gate.entries.some((entry) => entry.clearedFrom !== null || entry.run !== run);
}

/**
 * Reads a stored record. 1.4.0 databases have no record, which reads as allowed. Records written by earlier
 * builds of this store kept a list of observation ids instead of per-origin sequences; each listed id is
 * parsed like any other (`parseObservation`): `<origin>:<sequence>` counts for that origin up to that
 * sequence, and an id without a sequence (a plain UUID) counts as sequence 1 of an origin of its own.
 */
export const denialOf = (stored: unknown): DenialRecord => {
  const r = (typeof stored === "object" && stored !== null ? stored : {}) as {
    generation?: unknown;
    denied?: unknown;
    last?: unknown;
    recorded?: unknown;
    observations?: unknown;
  };
  const recorded: Record<string, number> = {};
  if (typeof r.recorded === "object" && r.recorded !== null)
    for (const [origin, sequence] of Object.entries(r.recorded))
      if (typeof sequence === "number") recorded[origin] = sequence;
  const legacy = Array.isArray(r.observations)
    ? r.observations.filter((id): id is string => typeof id === "string")
    : [];
  for (const id of legacy) {
    const { origin, sequence } = parseObservation(id);
    recorded[origin] = Math.max(recorded[origin] ?? 0, sequence);
  }
  return {
    generation: typeof r.generation === "number" ? r.generation : 0,
    denied: r.denied === true,
    last: typeof r.last === "string" ? r.last : (legacy.at(-1) ?? null),
    recorded,
  };
};

/**
 * The record after recording the denial observation `observation`. An observation the record already
 * accounts for (`isRecorded`) changes nothing, even when its denial has since been cleared, so a page and the
 * service worker can both write the same observation, and a write retried any time later can't bring the
 * denial back as a newer generation. The per-origin sequences make that hold however many observations
 * come in between: the record grows by one entry per context that observed a denial, never per observation.
 * Any other observation moves the generation on and sets `denied`, even when it was set already.
 */
export function recordDenialIn(current: DenialRecord, observation: string): DenialWrite {
  if (isRecorded(current, observation)) return { record: current, advanced: false };
  const { origin, sequence } = parseObservation(observation);
  return {
    record: {
      generation: current.generation + 1,
      denied: true,
      last: observation,
      recorded: { ...current.recorded, [origin]: sequence },
    },
    advanced: true,
  };
}

/** The record after clearing the denial at `generation`: unchanged unless that is still the current denial. */
export function clearDenialIn(current: DenialRecord, generation: number): DenialClear {
  if (!current.denied || current.generation !== generation) return { record: current, changed: false };
  return { record: { ...current, denied: false }, changed: true };
}

interface EpochRecord {
  slug: string;
  epoch: number;
  /**
   * How many times the novel's chapters were all deleted (`deleteNovel`); absent counts as 0. Automatic saves
   * compare it, since the epoch itself moves on before a delete waits for its locks.
   */
  deletes?: number;
}

const deletesOf = (record: unknown): number =>
  typeof record === "object" && record !== null && typeof (record as EpochRecord).deletes === "number"
    ? ((record as EpochRecord).deletes ?? 0)
    : 0;

/** A novel's downloads were deleted after this write's download started, so the write was dropped. */
export class EpochChangedError extends Error {
  constructor() {
    super("The novel's downloads were deleted since this download started");
    this.name = "EpochChangedError";
  }
}

/** Moves each chapter's deletion counter on by one, inside the caller's readwrite transaction. */
function bumpIn(store: IDBObjectStore, slug: string, ids: readonly string[]): void {
  noteWritesIn(store, slug, ids, 1);
}

/** Moves each chapter's write counter on by one (and its deletion counter by `epoch`), in the caller's transaction. */
function noteWritesIn(store: IDBObjectStore, slug: string, ids: readonly string[], epoch: number): void {
  for (const id of ids) {
    const read = store.get([slug, id]);
    read.onsuccess = () => {
      store.put(counters(slug, id, read.result, { writes: 1, epoch }));
    };
  }
}

/**
 * A chapter's counters record (`chapterEpochs` store): `epoch`, its deletion counter, and `writes`, moved on
 * by every write or delete of its files. Returns `stored` moved on by `add`.
 */
function counters(
  slug: string,
  id: string,
  stored: unknown,
  add: { epoch?: number; writes?: number },
): { slug: string; id: string; epoch: number; writes: number } {
  return {
    slug,
    id,
    epoch: epochOf(stored) + (add.epoch ?? 0),
    writes: writesOf(stored) + (add.writes ?? 0),
  };
}

const writesOf = (record: unknown): number =>
  typeof record === "object" && record !== null && typeof (record as { writes?: unknown }).writes === "number"
    ? (record as { writes: number }).writes
    : 0;

const epochOf = (record: unknown): number =>
  typeof record === "object" && record !== null && typeof (record as EpochRecord).epoch === "number"
    ? (record as EpochRecord).epoch
    : 0;

/** Resolves with a request's result. */
export function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => {
      resolve(req.result);
    };
    req.onerror = () => {
      reject(req.error ?? new Error("IndexedDB request failed"));
    };
  });
}

/** Resolves once a transaction commits; rejects with its error (a QuotaExceededError when storage is full). */
function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => {
      resolve();
    };
    tx.onerror = () => {
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    };
    tx.onabort = () => {
      reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
    };
  });
}

/** The downloads database couldn't be opened (no IndexedDB, private mode, or an upgrade that never got through). */
export class StorageUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("The downloads database couldn't be opened", { cause });
    this.name = "StorageUnavailableError";
  }
}

/**
 * Opens the database at the version MIGRATIONS describes, running the steps it is missing. An open
 * connection closes itself when another tab needs to upgrade, so an upgrade isn't blocked by an old tab;
 * that tab reopens on its next access.
 *
 * `blocked` only means another tab still has the old version open; the open goes ahead once that tab closes
 * its connection, so it keeps waiting. After `blockedTimeoutMs` of waiting it gives up, and a connection
 * that arrives after that is closed straight away so it doesn't hold the database open unused.
 */
export function openDatabase(
  factory: IDBFactory,
  name: string = DB_NAME,
  migrations: readonly Migration[] = MIGRATIONS,
  blockedTimeoutMs = 10_000,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gaveUp = false;
    reportDb?.("open");
    const req = factory.open(name, migrations.length);
    req.onupgradeneeded = (event) => {
      reportDb?.("upgrade", { version: event.oldVersion });
      const db = req.result;
      const tx = req.transaction;
      if (!tx) return;
      for (let version = event.oldVersion; version < migrations.length; version++)
        migrations[version]?.(db, tx);
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      reportDb?.(gaveUp ? "late open closed" : "opened", { version: req.result.version });
      if (gaveUp) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error ?? new Error("Couldn't open the downloads database"));
    };
    req.onblocked = () => {
      reportDb?.("blocked", {}, "warn");
      timer ??= setTimeout(() => {
        gaveUp = true;
        reject(new Error("The downloads database is held at an older version by another tab"));
      }, blockedTimeoutMs);
    };
  });
}

/** Key range covering every [slug, ...] key: arrays sort after strings, so [slug, []] is above them all. */
const novelRange = (slug: string) => IDBKeyRange.bound([slug], [slug, []]);

/** Typed access to the downloads database. Opens lazily and reopens after the connection is closed. */
export class OfflineDb {
  private connection: Promise<IDBDatabase> | null = null;

  constructor(private readonly open: () => Promise<IDBDatabase>) {}

  private db(): Promise<IDBDatabase> {
    this.connection ??= this.open().then(
      (db) => {
        db.onversionchange = () => {
          reportDb?.("versionchange close", {}, "warn");
          db.close();
          this.connection = null;
        };
        db.onclose = () => {
          reportDb?.("unexpected close", {}, "warn");
          this.connection = null;
        };
        return db;
      },
      (error: unknown) => {
        this.connection = null;
        reportDb?.("open failed", { error }, "error");
        throw new StorageUnavailableError(error);
      },
    );
    return this.connection;
  }

  private async read<T>(store: string, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const tx = (await this.db()).transaction(store, "readonly");
    return request(run(tx.objectStore(store)));
  }

  private async write(stores: string[], run: (tx: IDBTransaction) => void): Promise<void> {
    const tx = (await this.db()).transaction(stores, "readwrite");
    const finished = done(tx);
    run(tx);
    await finished;
  }

  /**
   * A write that happens only while the novel's epoch still equals `epoch`: one readwrite transaction over
   * `stores` and `epochs` reads the epoch first, then either runs `run` or aborts, writing nothing, and
   * rejects with EpochChangedError.
   */
  private async writeIfEpoch(
    slug: string,
    epoch: number,
    stores: string[],
    run: (tx: IDBTransaction) => void,
  ): Promise<void> {
    // An object, so the check after the await isn't narrowed to its starting value.
    const outcome = { stale: false };
    try {
      await this.write([...stores, "epochs"], (tx) => {
        const read = tx.objectStore("epochs").get(slug);
        // Requests made in a success callback keep the transaction open, so the writes join it.
        read.onsuccess = () => {
          if (epochOf(read.result) !== epoch) {
            outcome.stale = true;
            tx.abort();
            return;
          }
          run(tx);
        };
      });
    } catch (error) {
      if (outcome.stale) throw new EpochChangedError();
      throw error;
    }
  }

  /** The novel's download epoch; 0 until its downloads are first deleted. */
  async getEpoch(slug: string): Promise<number> {
    return epochOf(await this.read("epochs", (s) => s.get(slug)));
  }

  /** Moves the novel's download epoch on by one in its own transaction and returns the new value. */
  async bumpEpoch(slug: string): Promise<number> {
    let next = 0;
    await this.write(["epochs"], (tx) => {
      const store = tx.objectStore("epochs");
      const read = store.get(slug);
      read.onsuccess = () => {
        next = epochOf(read.result) + 1;
        store.put({ slug, epoch: next, deletes: deletesOf(read.result) } satisfies EpochRecord);
      };
    });
    return next;
  }

  /**
   * The chapter's own deletion counter; 0 until one of its downloads is first deleted on its own. A save that
   * captured an older value is refused (`putChapterIfCurrent`), the way the novel's epoch guards a whole
   * novel's downloads, so deleting one chapter in one tab stops saves of that chapter in every tab without
   * touching the novel's other downloads.
   */
  async getChapterEpoch(slug: string, id: string): Promise<number> {
    return epochOf(await this.read("chapterEpochs", (s) => s.get([slug, id])));
  }

  /** Moves the deletion counter of each chapter on by one, in one transaction. */
  bumpChapterEpochs(slug: string, ids: readonly string[]): Promise<void> {
    return this.write(["chapterEpochs"], (tx) => {
      bumpIn(tx.objectStore("chapterEpochs"), slug, ids);
    });
  }

  /** Reads the guard for an automatic save of one chapter, in one transaction; see `ChapterWriteGuard`. */
  async captureChapterWrite(slug: string, id: string): Promise<ChapterWriteGuard> {
    const tx = (await this.db()).transaction(["epochs", "chapterEpochs", "state"], "readonly");
    const [novel, chapter, denial] = await Promise.all([
      request<unknown>(tx.objectStore("epochs").get(slug)),
      request<unknown>(tx.objectStore("chapterEpochs").get([slug, id])),
      request<unknown>(tx.objectStore("state").get(DENIAL_KEY)),
    ]);
    return {
      epoch: epochOf(novel),
      novelDeletes: deletesOf(novel),
      chapterEpoch: epochOf(chapter),
      denialGeneration: denialOf(denial).generation,
      writes: writesOf(chapter),
    };
  }

  /** A stored chapter file's meta and data, read together in one transaction; undefined unless both exist. */
  async getStoredChapterFile(
    slug: string,
    id: string,
    lang: Lang,
  ): Promise<{ meta: ChapterMeta; data: unknown } | undefined> {
    const tx = (await this.db()).transaction(["chapterMeta", "chapterData"], "readonly");
    const key = [slug, id, lang];
    const [meta, data] = await Promise.all([
      request(tx.objectStore("chapterMeta").get(key) as IDBRequest<ChapterMeta | undefined>),
      request(tx.objectStore("chapterData").get(key) as IDBRequest<ChapterData | undefined>),
    ]);
    return meta && data ? { meta, data: data.data } : undefined;
  }

  /**
   * Stores one chapter's files like `putChapter`, but only while everything `guard` captured still holds: the
   * novel's epoch and the chapter's deletion counter are unchanged (no delete since), the denial record has no
   * new generation and doesn't say denied (no refusal recorded since, by any tab or the service worker), and
   * the chapter's write counter is unchanged (no other tab or download wrote or deleted any of its files
   * since, for example with a newer version). One readwrite transaction reads all of it first and either
   * writes, moving the write counter on, or aborts, writing nothing, with EpochChangedError.
   */
  async putChapterIfCurrent(
    slug: string,
    id: string,
    files: readonly ChapterFileToStore[],
    guard: ChapterWriteGuard,
  ): Promise<void> {
    const savedAt = Date.now();
    const outcome = { stale: false };
    try {
      await this.write(["chapterMeta", "chapterData", "epochs", "chapterEpochs", "state"], (tx) => {
        const novel = tx.objectStore("epochs").get(slug);
        const chapter = tx.objectStore("chapterEpochs").get([slug, id]);
        const denial = tx.objectStore("state").get(DENIAL_KEY);
        // All three reads are queued before any answers, and requests run in order, so the last one's callback
        // sees every result.
        denial.onsuccess = () => {
          const record = denialOf(denial.result);
          if (
            epochOf(novel.result) !== guard.epoch ||
            deletesOf(novel.result) !== guard.novelDeletes ||
            epochOf(chapter.result) !== guard.chapterEpoch ||
            writesOf(chapter.result) !== guard.writes ||
            record.denied ||
            record.generation !== guard.denialGeneration
          ) {
            outcome.stale = true;
            tx.abort();
            return;
          }
          const meta = tx.objectStore("chapterMeta");
          const data = tx.objectStore("chapterData");
          tx.objectStore("chapterEpochs").put(counters(slug, id, chapter.result, { writes: 1 }));
          for (const file of files) {
            meta.put({
              slug,
              id,
              lang: file.lang,
              rev: file.rev,
              size: file.size,
              savedAt,
            } satisfies ChapterMeta);
            data.put({ slug, id, lang: file.lang, data: file.data } satisfies ChapterData);
          }
        };
      });
    } catch (error) {
      if (outcome.stale) throw new EpochChangedError();
      throw error;
    }
  }

  /**
   * A stored chapter file's data, only when it was saved with exactly the version tag `rev` (a non-empty tag;
   * a copy saved without one never matches). Its meta and data are read in one readonly transaction, and
   * `putChapter` and deletes change both stores in one transaction too, so the tag compared always belongs
   * to the data returned, even while another tab replaces or deletes the chapter.
   */
  async getCurrentChapter(
    slug: string,
    id: string,
    lang: Lang,
    rev: string,
  ): Promise<ChapterData | undefined> {
    if (rev === "") return undefined;
    const tx = (await this.db()).transaction(["chapterMeta", "chapterData"], "readonly");
    const key = [slug, id, lang];
    const [meta, data] = await Promise.all([
      request(tx.objectStore("chapterMeta").get(key) as IDBRequest<ChapterMeta | undefined>),
      request(tx.objectStore("chapterData").get(key) as IDBRequest<ChapterData | undefined>),
    ]);
    return meta?.rev === rev ? data : undefined;
  }

  getChapterData(slug: string, id: string, lang: Lang): Promise<ChapterData | undefined> {
    return this.read("chapterData", (s) => s.get([slug, id, lang]) as IDBRequest<ChapterData | undefined>);
  }

  listChapterMeta(slug: string): Promise<ChapterMeta[]> {
    return this.read("chapterMeta", (s) => s.getAll(novelRange(slug)) as IDBRequest<ChapterMeta[]>);
  }

  listAllChapterMeta(): Promise<ChapterMeta[]> {
    return this.read("chapterMeta", (s) => s.getAll() as IDBRequest<ChapterMeta[]>);
  }

  /**
   * Stores one chapter's files (all its languages) in one transaction, replacing earlier copies. With an
   * `epoch`, the write happens only if the novel's epoch still has that value (EpochChangedError otherwise).
   */
  putChapter(slug: string, id: string, files: readonly ChapterFileToStore[], epoch?: number): Promise<void> {
    const savedAt = Date.now();
    const run = (tx: IDBTransaction) => {
      const meta = tx.objectStore("chapterMeta");
      const data = tx.objectStore("chapterData");
      for (const file of files) {
        meta.put({
          slug,
          id,
          lang: file.lang,
          rev: file.rev,
          size: file.size,
          savedAt,
        } satisfies ChapterMeta);
        data.put({ slug, id, lang: file.lang, data: file.data } satisfies ChapterData);
      }
      noteWritesIn(tx.objectStore("chapterEpochs"), slug, [id], 0);
    };
    const stores = ["chapterMeta", "chapterData", "chapterEpochs"];
    return epoch === undefined ? this.write(stores, run) : this.writeIfEpoch(slug, epoch, stores, run);
  }

  /** How many chapter files of the novel are stored. */
  countChapters(slug: string): Promise<number> {
    return this.read("chapterMeta", (s) => s.count(novelRange(slug)));
  }

  /**
   * Deletes single files, or every chapter of the novel (that case is guarded by the novel's epoch instead).
   * Single files move their chapters' write counters on; with `bump`, the deletion counters of those chapter
   * ids move on too. Both happen in the delete's own transaction, so a pending automatic save of them can't
   * write after this delete, and the delete fails as a whole if the counters can't be written.
   */
  deleteChapters(
    slug: string,
    files?: readonly { id: string; lang: Lang }[],
    bump: readonly string[] = [],
  ): Promise<void> {
    const stores = files ? ["chapterMeta", "chapterData", "chapterEpochs"] : ["chapterMeta", "chapterData"];
    return this.write(stores, (tx) => {
      for (const name of ["chapterMeta", "chapterData"]) {
        const store = tx.objectStore(name);
        if (!files) store.delete(novelRange(slug));
        else for (const file of files) store.delete([slug, file.id, file.lang]);
      }
      if (!files) return;
      const ids = [...new Set([...files.map((file) => file.id), ...bump])];
      const bumped = new Set(bump);
      const counterStore = tx.objectStore("chapterEpochs");
      for (const id of ids) {
        const read = counterStore.get([slug, id]);
        read.onsuccess = () => {
          counterStore.put(counters(slug, id, read.result, { writes: 1, epoch: bumped.has(id) ? 1 : 0 }));
        };
      }
    });
  }

  getSnapshot(key: string): Promise<Snapshot | undefined> {
    return this.read("snapshots", (s) => s.get(key) as IDBRequest<Snapshot | undefined>);
  }

  putSnapshot(key: string, data: unknown, size: number): Promise<void> {
    return this.write(["snapshots"], (tx) => {
      tx.objectStore("snapshots").put({ key, data, size, savedAt: Date.now() } satisfies Snapshot);
    });
  }

  getNovel(slug: string): Promise<NovelRecord | undefined> {
    return this.read("novels", (s) => s.get(slug) as IDBRequest<NovelRecord | undefined>);
  }

  putNovel(record: NovelRecord): Promise<void> {
    return this.write(["novels"], (tx) => {
      tx.objectStore("novels").put(record);
    });
  }

  /**
   * Reads, changes and writes the novel's download record in one transaction, so changes from different
   * tabs to different fields (or different parts) all survive. `change` returns the new record, or null to
   * leave the store as it is. Resolves with the record as stored afterwards.
   */
  private async changeNovel(
    slug: string,
    change: (record: NovelRecord | undefined) => NovelRecord | null,
    epoch?: number,
  ): Promise<NovelRecord | undefined> {
    let result: NovelRecord | undefined;
    const run = (tx: IDBTransaction) => {
      const store = tx.objectStore("novels");
      const read = store.get(slug) as IDBRequest<NovelRecord | undefined>;
      read.onsuccess = () => {
        result = read.result;
        const next = change(read.result);
        if (!next) return;
        store.put(next);
        result = next;
      };
    };
    if (epoch === undefined) await this.write(["novels"], run);
    else await this.writeIfEpoch(slug, epoch, ["novels"], run);
    return result;
  }

  /** Records that the whole novel was downloaded, if its epoch is still `epoch` (EpochChangedError otherwise). */
  async setWholeNovel(slug: string, epoch: number): Promise<NovelRecord> {
    const record = await this.changeNovel(
      slug,
      (r) => ({ slug, wholeNovel: true, wholeParts: [...(r?.wholeParts ?? [])] }),
      epoch,
    );
    return record ?? { slug, wholeNovel: true, wholeParts: [] };
  }

  /** Records that a part was downloaded as a whole, if the epoch is still `epoch` (EpochChangedError otherwise). */
  async addWholePart(slug: string, part: string, epoch: number): Promise<NovelRecord> {
    const record = await this.changeNovel(
      slug,
      (r) => {
        const parts = r?.wholeParts ?? [];
        return parts.includes(part)
          ? null
          : { slug, wholeNovel: r?.wholeNovel ?? false, wholeParts: [...parts, part] };
      },
      epoch,
    );
    return record ?? { slug, wholeNovel: false, wholeParts: [part] };
  }

  /**
   * Clears the whole-novel flag and removes the given parts' flags, after some of their chapters were
   * deleted. A novel without a record gets none.
   */
  clearWhole(slug: string, parts: readonly string[]): Promise<NovelRecord | undefined> {
    return this.changeNovel(slug, (r) =>
      r ? { slug, wholeNovel: false, wholeParts: r.wholeParts.filter((p) => !parts.includes(p)) } : null,
    );
  }

  listCovers(slug?: string): Promise<CoverRecord[]> {
    return this.read("covers", (s) =>
      slug === undefined
        ? (s.getAll() as IDBRequest<CoverRecord[]>)
        : (s.getAll(novelRange(slug)) as IDBRequest<CoverRecord[]>),
    );
  }

  getCover(slug: string, key: string): Promise<CoverRecord | undefined> {
    return this.read("covers", (s) => s.get([slug, key]) as IDBRequest<CoverRecord | undefined>);
  }

  /** Records a cached cover's size; with an `epoch`, only if the novel's epoch still has that value. */
  putCover(record: CoverRecord, epoch?: number): Promise<void> {
    const run = (tx: IDBTransaction) => {
      tx.objectStore("covers").put(record);
    };
    return epoch === undefined
      ? this.write(["covers"], run)
      : this.writeIfEpoch(record.slug, epoch, ["covers"], run);
  }

  /** Deletes a novel's cover records. */
  deleteCoverRecords(slug: string): Promise<void> {
    return this.write(["covers"], (tx) => {
      tx.objectStore("covers").delete(novelRange(slug));
    });
  }

  /**
   * Deletes a novel's cover records and whole-download record, but only if it has no chapter stored; returns
   * whether it did. Chapters are never deleted here.
   *
   * The count and the deletes run in one readwrite transaction whose scope includes both chapter stores.
   * IndexedDB runs readwrite transactions with overlapping scopes one after another, across tabs too, so a
   * chapter another tab stores either commits before the count (and is counted, keeping the records) or
   * starts after the deletes have committed. A tab whose own list of the novel's chapters is out of date
   * therefore can't remove what another tab still uses.
   */
  async deleteNovelIfEmpty(slug: string): Promise<boolean> {
    let deleted = false;
    await this.write(["chapterMeta", "chapterData", "covers", "novels"], (tx) => {
      const count = tx.objectStore("chapterMeta").count(novelRange(slug));
      // Requests made in a success callback keep the transaction open, so the deletes join it.
      count.onsuccess = () => {
        if (count.result > 0) return;
        deleted = true;
        tx.objectStore("covers").delete(novelRange(slug));
        tx.objectStore("novels").delete(slug);
      };
    });
    return deleted;
  }

  async getDenial(): Promise<DenialRecord> {
    return denialOf(await this.read("state", (s) => s.get(DENIAL_KEY)));
  }

  /**
   * Records the denial observation `observation` (`recordDenialIn`) in one readwrite transaction, which
   * IndexedDB runs atomically against every other tab and the service worker.
   */
  async recordDenial(observation: string): Promise<DenialWrite> {
    let result: DenialWrite = { record: denialOf(undefined), advanced: false };
    await this.write(["state"], (tx) => {
      const store = tx.objectStore("state");
      const read = store.get(DENIAL_KEY);
      read.onsuccess = () => {
        result = recordDenialIn(denialOf(read.result), observation);
        if (result.advanced) store.put({ key: DENIAL_KEY, ...result.record });
      };
    });
    return result;
  }

  /**
   * Clears the denial, but only if no denial was recorded since `generation` (the generation a page knew when
   * it sent the request that was then authorised). The check and the write share one transaction, which
   * IndexedDB runs atomically against every other tab and the service worker. Returns the record afterwards,
   * and whether this transaction changed it (it doesn't when the denial was cleared already or moved on).
   */
  async clearDenial(generation: number): Promise<DenialClear> {
    let result: DenialClear = { record: denialOf(undefined), changed: false };
    await this.write(["state"], (tx) => {
      const store = tx.objectStore("state");
      const read = store.get(DENIAL_KEY);
      read.onsuccess = () => {
        result = clearDenialIn(denialOf(read.result), generation);
        if (result.changed) store.put({ key: DENIAL_KEY, ...result.record });
      };
    });
    return result;
  }

  /** The service worker's cover gate (`CoverGate`), with a legacy "unresolved" mark carried into it. */
  async getCoverGate(): Promise<CoverGate> {
    const store = (await this.db()).transaction("state", "readonly").objectStore("state");
    const [stored, legacy] = await Promise.all([
      request<unknown>(store.get(COVER_GATE_KEY)),
      request<unknown>(store.get(LEGACY_UNRESOLVED_KEY)),
    ]);
    return coverGateOf(stored, legacy);
  }

  /**
   * Applies `change` to the cover gate in one readwrite transaction, which IndexedDB runs atomically against
   * every other context, and returns the gate it wrote.
   */
  private changeCoverGate(change: (gate: CoverGate) => CoverGate): Promise<CoverGate> {
    let result: CoverGate | null = null;
    return this.write(["state"], (tx) => {
      const store = tx.objectStore("state");
      const gate = store.get(COVER_GATE_KEY);
      const old = store.get(LEGACY_UNRESOLVED_KEY);
      // The second request's success comes after the first's, so both results are in by then.
      old.onsuccess = () => {
        result = change(coverGateOf(gate.result, old.result));
        store.put({ key: COVER_GATE_KEY, ...result });
        if (old.result !== undefined) store.delete(LEGACY_UNRESOLVED_KEY);
      };
    }).then(() => {
      if (result === null) throw new Error("The cover gate wasn't written");
      return result;
    });
  }

  /**
   * Enters a cover request the run `run` is about to send, ending the open entries of the `abandoned` runs
   * (`beginCoverIn`); resolves with its generation.
   */
  async beginCover(run: string, abandoned: ReadonlySet<string>): Promise<number> {
    let generation = 0;
    await this.changeCoverGate((gate) => {
      const begun = beginCoverIn(gate, run, abandoned);
      generation = begun.generation;
      return begun.gate;
    });
    return generation;
  }

  /** Records how the cover request `generation` ended (`settleCoverIn`). */
  async settleCover(generation: number, outcome: CoverOutcome): Promise<void> {
    await this.changeCoverGate((gate) => settleCoverIn(gate, generation, outcome));
  }

  /** Deletes everything downloaded for a novel: chapters, cover records and its whole-download record. */
  deleteNovel(slug: string): Promise<void> {
    return this.write(["chapterMeta", "chapterData", "covers", "novels", "epochs"], (tx) => {
      tx.objectStore("chapterMeta").delete(novelRange(slug));
      tx.objectStore("chapterData").delete(novelRange(slug));
      tx.objectStore("covers").delete(novelRange(slug));
      tx.objectStore("novels").delete(slug);
      // Counted in the delete's own transaction, so an automatic save captured at any point before it (even
      // after the epoch moved on) can't write afterwards. The epoch is left as it is, so a manual download
      // requested once the delete began still runs.
      const epochs = tx.objectStore("epochs");
      const read = epochs.get(slug);
      read.onsuccess = () => {
        epochs.put({
          slug,
          epoch: epochOf(read.result),
          deletes: deletesOf(read.result) + 1,
        } satisfies EpochRecord);
      };
    });
  }
}

/** True when an error means storage is full. */
export function isQuotaError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "QuotaExceededError"
  );
}

/** The app's downloads database; operations reject where IndexedDB is unavailable. */
export const offlineDb = new OfflineDb(() =>
  typeof indexedDB === "undefined"
    ? Promise.reject(new Error("IndexedDB is unavailable"))
    : openDatabase(indexedDB),
);

// This module also runs in the service worker, which has no document or localStorage.
// The page supplies the sink before it starts any database work.
type DatabaseReporter = (
  event: string,
  details?: { version?: number; error?: unknown },
  level?: "warn" | "error",
) => void;
let reportDb: DatabaseReporter | undefined;
export function setDatabaseReporter(report: DatabaseReporter) {
  reportDb = report;
}
