/**
 * Reading state shared between devices: settings, each novel's chosen cover, its current chapter and the
 * chapters' read marks. The app keeps a local copy and sends changes to the Worker as mutations; the
 * Worker stores them in D1 and returns the whole state from `GET /api/sync`.
 *
 * Every mutation carries a client-made id so the Worker can ignore a retry of a change it already applied.
 * Server timestamps (`updatedAt`, milliseconds) decide which change is newest; device clocks never do.
 */
import { z } from "zod";
import { ChapterId, CoverKey, SLUG_PATTERN, Slug } from "@/shared/schema.ts";

export const THEMES = ["system", "light", "sepia", "dark"] as const;
export const FONTS = ["serif", "sans"] as const;
export const LEADINGS = ["1.25", "1.5", "1.75", "2"] as const;

export const Settings = z
  .object({
    lang: z.enum(["en", "ja"]),
    theme: z.enum(THEMES),
    font: z.enum(FONTS),
    size: z.int().min(14).max(26),
    leading: z.enum(LEADINGS),
  })
  .strict();
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = {
  lang: "en",
  theme: "system",
  font: "serif",
  size: 18,
  leading: "1.75",
};

export const ReadState = z.enum(["read", "unread"]);
export type ReadState = z.infer<typeof ReadState>;

/** Largest number of chapters one read-mark batch may change. */
export const MAX_BATCH = 500;

/** A client-made mutation id: 8–64 URL-safe characters (the app uses random UUIDs). */
export const MutationId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/**
 * Settings changes carry only the fields that changed, so changing one setting on one device never
 * overwrites another setting changed elsewhere.
 */
export const SettingsPatch = Settings.partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, "empty settings change");
export type SettingsPatch = z.infer<typeof SettingsPatch>;

export const SettingsBody = z.object({ mutationId: MutationId, patch: SettingsPatch }).strict();
export const CoverBody = z.object({ mutationId: MutationId, cover: CoverKey }).strict();
export const CurrentBody = z.object({ mutationId: MutationId, chapter: ChapterId }).strict();
export const ReadBatchBody = z
  .object({
    mutationId: MutationId,
    changes: z
      .array(z.object({ id: ChapterId, state: ReadState }).strict())
      .min(1)
      .max(MAX_BATCH),
  })
  .strict();
export type ReadBatchBody = z.infer<typeof ReadBatchBody>;

const Stamp = z.int().min(0);

export const SyncState = z
  .object({
    settings: z.object({ value: Settings, updatedAt: Stamp }).strict().nullable(),
    covers: z.array(z.object({ slug: Slug, cover: CoverKey, updatedAt: Stamp }).strict()),
    current: z.array(z.object({ slug: Slug, chapter: ChapterId, updatedAt: Stamp }).strict()),
    read: z.array(z.object({ slug: Slug, id: ChapterId, state: ReadState, updatedAt: Stamp }).strict()),
  })
  .strict();
export type SyncState = z.infer<typeof SyncState>;

// ---------------------------------------------------------------------------------------------------------
// API paths. `GET /api/state` returns the whole `SyncState`; each change is a separate request whose body
// is the matching `*Body` schema. A repeated mutation id is accepted without applying the change again.

/**
 * The per-account state API. Every request must name the scope it is for (`SYNC_SCOPE_HEADER`). A Worker
 * older than per-account state doesn't know this path and answers 404, so a change queued for one account can
 * never be applied by a Worker that would ignore the scope.
 */
export const SYNC_PATH = "/api/state";

/**
 * The state API of app versions older than per-account state: the same requests without a scope. The Worker
 * still answers it, for the owner's state only (worker/sync.ts).
 */
export const LEGACY_SYNC_PATH = "/api/sync";

/**
 * Header naming whose reading state a request or response is about (an opaque scope id, see worker/scope.ts).
 * The Worker sends it on every state response and on `/api/me`; on `SYNC_PATH` the app sends the scope it
 * expects, and the Worker answers a mismatch or a missing header with 409 `{ "error": "scope_mismatch" }`
 * instead of applying or returning state.
 */
export const SYNC_SCOPE_HEADER = "x-sync-scope";

function novelPath(slug: string, leaf: string): string {
  if (slug.length > 64 || !SLUG_PATTERN.test(slug)) throw new Error("invalid slug");
  return `${SYNC_PATH}/novels/${slug}/${leaf}`;
}

export const syncPaths = {
  /** PATCH, body `SettingsBody`. */
  settings: `${SYNC_PATH}/settings`,
  /** PUT, body `CoverBody`. */
  cover: (slug: string) => novelPath(slug, "cover"),
  /** PUT, body `CurrentBody`. */
  current: (slug: string) => novelPath(slug, "current"),
  /** POST, body `ReadBatchBody`. */
  read: (slug: string) => novelPath(slug, "read"),
};
