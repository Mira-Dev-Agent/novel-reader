/**
 * The downloads database (IndexedDB): downloaded chapter files, snapshots of the library and manifests for
 * browsing offline, which parts of each novel were downloaded as a whole, and the sizes of cached covers (the
 * images themselves are in the service worker's covers cache).
 *
 * Object stores (schema version 1):
 * - `chapterMeta` [slug, id, lang] → { slug, id, lang, rev, size, savedAt }: what is stored, read on its own
 *   so listing a novel's downloads never loads the chapter text;
 * - `chapterData` [slug, id, lang] → { slug, id, lang, data }: the chapter file as downloaded;
 * - `snapshots` key → { key, data, size, savedAt }: `library.json` and `novels/<slug>/novel.json`;
 * - `novels` slug → { slug, wholeNovel, wholeParts }: the novel or parts downloaded as a whole;
 * - `covers` [slug, key] → { slug, key, size }.
 * A chapter's meta and data records are always written and deleted together in one transaction.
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
];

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
    const req = factory.open(name, migrations.length);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const tx = req.transaction;
      if (!tx) return;
      for (let version = event.oldVersion; version < migrations.length; version++)
        migrations[version]?.(db, tx);
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (gaveUp) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error ?? new Error("Couldn't open the downloads database"));
    };
    req.onblocked = () => {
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
          db.close();
          this.connection = null;
        };
        db.onclose = () => {
          this.connection = null;
        };
        return db;
      },
      (error: unknown) => {
        this.connection = null;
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

  getChapterData(slug: string, id: string, lang: Lang): Promise<ChapterData | undefined> {
    return this.read("chapterData", (s) => s.get([slug, id, lang]) as IDBRequest<ChapterData | undefined>);
  }

  listChapterMeta(slug: string): Promise<ChapterMeta[]> {
    return this.read("chapterMeta", (s) => s.getAll(novelRange(slug)) as IDBRequest<ChapterMeta[]>);
  }

  listAllChapterMeta(): Promise<ChapterMeta[]> {
    return this.read("chapterMeta", (s) => s.getAll() as IDBRequest<ChapterMeta[]>);
  }

  /** Stores one chapter's files (all its languages) in one transaction, replacing earlier copies. */
  putChapter(slug: string, id: string, files: readonly ChapterFileToStore[]): Promise<void> {
    const savedAt = Date.now();
    return this.write(["chapterMeta", "chapterData"], (tx) => {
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
    });
  }

  /** Deletes the given files of a novel; with no list, all its chapter files. */
  deleteChapters(slug: string, files?: readonly { id: string; lang: Lang }[]): Promise<void> {
    return this.write(["chapterMeta", "chapterData"], (tx) => {
      for (const name of ["chapterMeta", "chapterData"]) {
        const store = tx.objectStore(name);
        if (!files) store.delete(novelRange(slug));
        else for (const file of files) store.delete([slug, file.id, file.lang]);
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

  listCovers(slug?: string): Promise<CoverRecord[]> {
    return this.read("covers", (s) =>
      slug === undefined
        ? (s.getAll() as IDBRequest<CoverRecord[]>)
        : (s.getAll(novelRange(slug)) as IDBRequest<CoverRecord[]>),
    );
  }

  putCover(record: CoverRecord): Promise<void> {
    return this.write(["covers"], (tx) => {
      tx.objectStore("covers").put(record);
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

  /** Deletes everything downloaded for a novel: chapters, cover records and its whole-download record. */
  deleteNovel(slug: string): Promise<void> {
    return this.write(["chapterMeta", "chapterData", "covers", "novels"], (tx) => {
      tx.objectStore("chapterMeta").delete(novelRange(slug));
      tx.objectStore("chapterData").delete(novelRange(slug));
      tx.objectStore("covers").delete(novelRange(slug));
      tx.objectStore("novels").delete(slug);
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
