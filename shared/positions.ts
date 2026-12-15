/**
 * Reading positions shared between devices: one slot per novel holding the chapter last read and the place in it,
 * or that chapter marked finished. Kept apart from the reading state in shared/sync.ts: its own route, table and
 * client store, so a problem with positions can never touch settings, current chapters or read marks.
 *
 * A save or finish is an *event* with a client-made `eventId` and the device time `savedAt` of the reader action
 * that caused it. Events are totally ordered by `(savedAt, finished, eventId)` (`compareEvents`): the higher event
 * wins wherever two meet (the server's slot, the browser's slot, another tab), whatever chapter each is for. A
 * finish wins a tie on time. The server refuses an event dated too far ahead of its own clock (`result: "clock"`),
 * and the client re-dates it to the server time it was told, so a fast device clock can't keep an event winning.
 */
import { z } from "zod";
import { ChapterId, Lang, ParaId, Rev, SLUG_PATTERN } from "@/shared/schema.ts";
import { MAX_BLOCKS, MAX_PARTS, SECTIONS } from "@/shared/units.ts";

/**
 * A place in a chapter: one unit of the rendered file (shared/units.ts), in the language and file revision it was
 * read in, with the unit's paragraph id (`key`) when the file has ids, so the place can be found again in the other
 * language or in an updated file. `contentRev` is absent when the file had no revision; an absent revision never
 * equals another.
 */
export const UnitPosition = z
  .object({
    lang: Lang,
    contentRev: Rev.optional(),
    section: z.enum(SECTIONS),
    block: z
      .int()
      .min(0)
      .max(MAX_BLOCKS - 1),
    part: z
      .int()
      .min(0)
      .max(MAX_PARTS - 1)
      .optional(),
    key: ParaId.optional(),
  })
  .strict();
export type UnitPosition = z.infer<typeof UnitPosition>;

/** The chapter's top: the heading still in view. */
export const TopPosition = z.object({ top: z.literal(true) }).strict();
export type TopPosition = z.infer<typeof TopPosition>;

export const Position = z.union([UnitPosition, TopPosition]);
export type Position = z.infer<typeof Position>;

/** A client-made event id: 8–64 URL-safe characters (the app uses random UUIDs). */
export const EventId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/** Milliseconds since the epoch; the upper bound keeps every value an exact integer in SQLite and JSON. */
const Time = z.int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Largest serialized event accepted, in bytes (UTF-8); a real one is well under half of this. */
export const MAX_EVENT_BYTES = 512;

const EventShape = z
  .object({
    chapter: ChapterId,
    /** Null when the chapter was finished: it reopens at the top. */
    position: Position.nullable(),
    savedAt: Time,
    eventId: EventId,
  })
  .strict();

/** One save or finish, as sent by the client and stored as a slot's winner. */
export const PositionEvent = EventShape.refine(
  (event) => new TextEncoder().encode(JSON.stringify(event)).byteLength <= MAX_EVENT_BYTES,
  "position event too large",
);
export type PositionEvent = z.infer<typeof EventShape>;

/** `GET` answer: the novel's slot, or null when nothing was saved for it yet. */
export const PositionSlot = z.object({ winner: PositionEvent.nullable() }).strict();
export type PositionSlot = z.infer<typeof PositionSlot>;

/**
 * `PUT` answer. `accepted`: the event is now the slot's winner. `duplicate`: the slot's winner already has this
 * event id (a retry). `superseded`: the slot holds a higher event. `clock`: refused because `savedAt` is more than
 * `CLOCK_ALLOWANCE_MS` ahead of `serverTime`; the slot is unchanged. Every answer carries the slot's winner after
 * the request.
 */
export const PositionAnswer = z.discriminatedUnion("result", [
  z
    .object({
      eventId: EventId,
      result: z.enum(["accepted", "duplicate", "superseded"]),
      winner: PositionEvent,
    })
    .strict(),
  z
    .object({
      eventId: EventId,
      result: z.literal("clock"),
      serverTime: Time,
      winner: PositionEvent.nullable(),
    })
    .strict(),
]);
export type PositionAnswer = z.infer<typeof PositionAnswer>;

/** How far ahead of the server's clock an event may be dated. */
export const CLOCK_ALLOWANCE_MS = 5 * 60 * 1000;

/** Whether an event marks its chapter finished. */
export function isFinish(event: Pick<PositionEvent, "position">): boolean {
  return event.position === null;
}

/**
 * Orders two events by `(savedAt, finished, eventId)`: negative when `a` is lower, positive when higher, 0 only for
 * the same id and time. Event ids are random, so the last key only breaks exact ties deterministically.
 */
export function compareEvents(
  a: Pick<PositionEvent, "savedAt" | "position" | "eventId">,
  b: Pick<PositionEvent, "savedAt" | "position" | "eventId">,
): number {
  if (a.savedAt !== b.savedAt) return a.savedAt - b.savedAt;
  const finished = Number(isFinish(a)) - Number(isFinish(b));
  if (finished) return finished;
  return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
}

/** The higher of two events, either of which may be missing. */
export function higherEvent<E extends PositionEvent>(
  a: E | null | undefined,
  b: E | null | undefined,
): E | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return compareEvents(a, b) >= 0 ? a : b;
}

/**
 * The positions API. Like `SYNC_PATH`, every request names the scope it is for and passes the account checks; a
 * Worker without this route answers 404.
 */
export const POSITIONS_PATH = "/api/positions";

/** `GET` (answer `PositionSlot`) and `PUT` (body `PositionEvent`, answer `PositionAnswer`) for one novel. */
export function positionPath(slug: string): string {
  if (slug.length > 64 || !SLUG_PATTERN.test(slug)) throw new Error("invalid slug");
  return `${POSITIONS_PATH}/${slug}`;
}
