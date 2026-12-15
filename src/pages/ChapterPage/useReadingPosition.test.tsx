// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Position, PositionEvent } from "@/shared/positions.ts";
import { CHAPTER_IDS_VERSION, type Block, type ChapterFile, type Lang } from "@/shared/schema.ts";
import { Blocks } from "@/src/components/blocks/Blocks.tsx";
import { fileUnits, positionOf, type FileUnits } from "@/src/lib/readingUnits.ts";
import { navigate } from "@/src/lib/router.tsx";
import { SCROLL_ROOT_ID, setAppScroll } from "@/src/lib/scroll.ts";
import {
  FINISH_WAIT_MS,
  SETTLE_MS,
  useReadingPosition,
  type SwitchAnchor,
  type VisitControls,
} from "@/src/pages/ChapterPage/useReadingPosition.ts";

/** A stand-in for the app's position store: one novel's winner, and the events held. */
const fake = vi.hoisted(() => {
  const listeners = new Set<(slug: string, change: string) => void>();
  const state = {
    winner: null as PositionEvent | null,
    held: [] as PositionEvent[],
    commit: (): Promise<void> => Promise.resolve(),
    id: 0,
    scope: "owner" as string | null,
    pulls: 0,
  };
  return {
    state,
    emit(slug: string, change = "changed") {
      for (const listener of listeners) listener(slug, change);
    },
    positions: {
      hold: (_slug: string, event: PositionEvent) => {
        state.held.push(event);
        return true;
      },
      commit: () => state.commit(),
      flush: () => Promise.resolve(),
      winner: () => Promise.resolve(state.winner),
      pull: () => {
        state.pulls++;
        return Promise.resolve(null);
      },
      subscribe: (listener: (slug: string, change: string) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      newEvent: (chapter: string, position: Position | null): PositionEvent => ({
        chapter,
        position,
        savedAt: Date.now(),
        eventId: `e${String(++state.id)}`,
      }),
    },
  };
});
vi.mock("@/src/state/readingPositions.ts", () => ({ positions: fake.positions }));
vi.mock("@/src/state/store.ts", () => ({ store: { scope: () => fake.state.scope } }));

const p = (text: string): Block => ({ t: "p", c: [{ k: "t", text }] });
const FILES: Record<Lang, ChapterFile> = {
  ja: {
    schemaVersion: CHAPTER_IDS_VERSION,
    body: [p("ja0"), p("ja1"), p("ja2"), p("ja3")],
    tlNotes: [],
    ids: { body: ["a", "b", "c", "d"] },
  },
  // English merges b and c into its unit 1.
  en: {
    schemaVersion: CHAPTER_IDS_VERSION,
    body: [p("en0"), p("en12"), p("en3")],
    tlNotes: [],
    ids: { body: [["a"], ["b", "c"], ["d"]] },
  },
};
const UNITS: Record<Lang, FileUnits> = { ja: fileUnits(FILES.ja), en: fileUnits(FILES.en) };

/** Heading 0–50, then 100 px per unit, in content coordinates; the view is 300 px tall. */
const HEADING = 50;
const UNIT = 100;
let scroller: HTMLDivElement;
let scrollTop = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  scroller = document.createElement("div");
  scroller.id = SCROLL_ROOT_ID;
  document.body.append(scroller);
  scrollTop = 0;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.max(0, value);
    },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return { top: 0, bottom: 300 } as DOMRect;
    if (this.dataset.testid === "heading") return { top: -scrollTop, bottom: HEADING - scrollTop } as DOMRect;
    const top = HEADING + UNIT * Number(this.dataset.b ?? 0) - scrollTop;
    return { top, bottom: top + UNIT } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(() => [{}] as unknown as DOMRectList);
  fake.state.winner = null;
  fake.state.held = [];
  fake.state.commit = () => Promise.resolve();
  fake.state.scope = "owner";
  fake.state.pulls = 0;
});

afterEach(() => {
  cleanup();
  scroller.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  history.replaceState(null, "", "/");
});

function Visit({
  lang,
  chapter = "001",
  anchorRef,
  controlsRef,
}: {
  lang: Lang;
  chapter?: string;
  anchorRef: { current: SwitchAnchor | null };
  controlsRef: { current: VisitControls | null };
}) {
  const article = useRef<HTMLElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  useReadingPosition({
    slug: "novel",
    chapter,
    lang,
    units: UNITS[lang],
    settled: true,
    article,
    heading,
    anchorRef,
    controlsRef,
  });
  return (
    <article ref={article}>
      <div ref={heading} data-testid="heading">
        Heading
      </div>
      <Blocks blocks={FILES[lang].body} lang={lang} section="body" />
    </article>
  );
}

async function open(lang: Lang, anchor: SwitchAnchor | null = null) {
  const refs = { anchorRef: { current: anchor }, controlsRef: { current: null as VisitControls | null } };
  render(<Visit lang={lang} {...refs} />, { container: scroller });
  await act(async () => {
    await Promise.resolve();
  });
  return refs;
}

/** The reader scrolls the page to `top` with the mouse wheel. */
function readerScroll(top: number) {
  act(() => {
    fireEvent.wheel(scroller);
    scrollTop = top;
    fireEvent.scroll(scroller);
  });
}

const placeAt = (lang: Lang, block: number, savedAt = 1): PositionEvent => ({
  chapter: "001",
  position: positionOf(UNITS[lang], lang, { section: "body", block }),
  savedAt,
  eventId: `w${String(savedAt)}`,
});

describe("opening a chapter", () => {
  it("opens at the winner's place in this chapter", async () => {
    fake.state.winner = placeAt("ja", 2);
    await open("ja");
    expect(scrollTop).toBe(HEADING + 2 * UNIT);
  });

  it.each([
    ["another chapter", { ...placeAt("ja", 2), chapter: "002" }],
    ["a finish", { ...placeAt("ja", 2), position: null }],
  ])("opens at the top for a winner in %s", async (_name, winner) => {
    scrollTop = 120;
    fake.state.winner = winner;
    await open("ja");
    expect(scrollTop).toBe(0);
  });

  it("follows a newer winner while untouched, and stops following after reader input", async () => {
    await open("ja");
    expect(scrollTop).toBe(0);
    fake.state.winner = placeAt("ja", 1, 2);
    await act(async () => {
      fake.emit("novel");
      await Promise.resolve();
    });
    expect(scrollTop).toBe(HEADING + UNIT);
    fireEvent.pointerDown(document.body);
    fake.state.winner = placeAt("ja", 3, 3);
    await act(async () => {
      fake.emit("novel");
      await Promise.resolve();
    });
    expect(scrollTop).toBe(HEADING + UNIT);
  });

  it("finds the saved paragraph in the other language by its id", async () => {
    // ja unit 2 (id c) was merged into en unit 1.
    fake.state.winner = {
      ...placeAt("ja", 1),
      position: { lang: "ja", contentRev: UNITS.ja.rev, section: "body", block: 2, key: "c" },
    };
    await open("en");
    expect(scrollTop).toBe(HEADING + UNIT);
  });
});

describe("saving the reader's place", () => {
  it("saves the unit at the top a second after the reader's scrolling stops, timed at the movement", async () => {
    await open("ja");
    const movedAt = Date.now();
    readerScroll(HEADING + UNIT + 10);
    vi.advanceTimersByTime(SETTLE_MS - 1);
    expect(fake.state.held).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(fake.state.held).toHaveLength(1);
    expect(fake.state.held[0]).toMatchObject({ chapter: "001", savedAt: movedAt });
    expect(fake.state.held[0]?.position).toMatchObject({ section: "body", block: 1, key: "b" });
  });

  it("saves the chapter top when the reader scrolls back to the heading", async () => {
    await open("ja");
    readerScroll(20);
    vi.advanceTimersByTime(SETTLE_MS);
    expect(fake.state.held[0]?.position).toEqual({ top: true });
  });

  it("ignores the app's own scrolls and scrolling with no reader input", async () => {
    await open("ja");
    act(() => {
      setAppScroll(scroller, 2 * UNIT);
      fireEvent.scroll(scroller);
    });
    vi.advanceTimersByTime(5 * SETTLE_MS);
    act(() => {
      scrollTop = 3 * UNIT;
      fireEvent.scroll(scroller);
    });
    vi.advanceTimersByTime(5 * SETTLE_MS);
    expect(fake.state.held).toHaveLength(0);
  });

  it("saves an unsaved movement at once when the page is left", async () => {
    await open("ja");
    readerScroll(HEADING + 2 * UNIT);
    navigate("/novel");
    expect(fake.state.held).toHaveLength(1);
    expect(fake.state.held[0]?.position).toMatchObject({ block: 2 });
  });
});

describe("what counts as the reader's movement", () => {
  it("saves the place read at the movement, not where a note jump right after it lands", async () => {
    await open("ja");
    readerScroll(HEADING + UNIT + 10);
    const link = document.createElement("a");
    link.href = "#tl-1";
    scroller.append(link);
    act(() => {
      fireEvent.click(link);
      scrollTop = 3 * UNIT + HEADING;
      fireEvent.scroll(scroller);
    });
    vi.advanceTimersByTime(SETTLE_MS);
    expect(fake.state.held).toHaveLength(1);
    expect(fake.state.held[0]?.position).toMatchObject({ block: 1 });
  });

  it("counts fresh scrolling right after a note jump as the reader's", async () => {
    await open("ja");
    const link = document.createElement("a");
    link.href = "#tl-1";
    scroller.append(link);
    act(() => {
      fireEvent.click(link);
      scrollTop = 2 * UNIT;
      fireEvent.scroll(scroller);
    });
    readerScroll(HEADING + 3 * UNIT);
    vi.advanceTimersByTime(SETTLE_MS);
    expect(fake.state.held[0]?.position).toMatchObject({ block: 3 });
  });

  it("ignores scroll requests made before the visit began", async () => {
    fireEvent.wheel(scroller);
    await open("ja");
    act(() => {
      scrollTop = 2 * UNIT;
      fireEvent.scroll(scroller);
    });
    vi.advanceTimersByTime(SETTLE_MS);
    expect(fake.state.held).toHaveLength(0);
  });

  it("follows a slow scrollbar drag until the pointer is released", async () => {
    await open("ja");
    fireEvent.pointerDown(scroller);
    vi.advanceTimersByTime(2_000);
    act(() => {
      scrollTop = HEADING + 2 * UNIT;
      fireEvent.scroll(scroller);
    });
    vi.advanceTimersByTime(SETTLE_MS);
    expect(fake.state.held[0]?.position).toMatchObject({ block: 2 });
  });

  it("drops a movement made under another account", async () => {
    await open("ja");
    readerScroll(HEADING + UNIT);
    fake.state.scope = "other";
    act(() => {
      fake.emit("", "account");
    });
    vi.advanceTimersByTime(SETTLE_MS);
    navigate("/novel");
    expect(fake.state.held).toHaveLength(0);
  });

  it("asks the account again once it becomes known", async () => {
    await open("ja");
    const before = fake.state.pulls;
    await act(async () => {
      fake.emit("", "account");
      await Promise.resolve();
    });
    expect(fake.state.pulls).toBe(before + 1);
  });

  it("saves an unsaved movement when the visit ends", async () => {
    await open("ja");
    readerScroll(HEADING + 2 * UNIT);
    cleanup();
    expect(fake.state.held[0]?.position).toMatchObject({ block: 2 });
  });
});

describe("finishing", () => {
  it("records a finish once, lets the link navigate, and saves nothing afterwards", async () => {
    const { controlsRef } = await open("ja");
    let stored: () => void = () => undefined;
    fake.state.commit = () => new Promise<void>((done) => (stored = done));
    const first = controlsRef.current?.finish();
    expect(await controlsRef.current?.finish()).toBe(false);
    expect(fake.state.held).toEqual([expect.objectContaining({ chapter: "001", position: null })]);
    stored();
    expect(await first).toBe(true);
    readerScroll(HEADING + UNIT);
    vi.advanceTimersByTime(SETTLE_MS);
    expect(fake.state.held).toHaveLength(1);
  });

  it("navigates after the wait even when storing the finish hangs", async () => {
    const { controlsRef } = await open("ja");
    fake.state.commit = () => new Promise<void>(() => undefined);
    const result = controlsRef.current?.finish();
    vi.advanceTimersByTime(FINISH_WAIT_MS);
    expect(await result).toBe(true);
  });
});

describe("language switch anchor", () => {
  it("opens at the anchor and keeps it until the reader moves, then names the place on screen", async () => {
    const anchor: SwitchAnchor = {
      chapter: "novel/001",
      position: positionOf(UNITS.ja, "ja", { section: "body", block: 2 }),
    };
    // A newer winner elsewhere doesn't override an explicit switch.
    fake.state.winner = placeAt("ja", 3, 9);
    const { anchorRef, controlsRef } = await open("en", anchor);
    expect(scrollTop).toBe(HEADING + UNIT);
    expect(controlsRef.current?.anchor()).toEqual(anchor);
    readerScroll(HEADING + 2 * UNIT + 5);
    expect(anchorRef.current).toBeNull();
    expect(controlsRef.current?.anchor()?.position).toMatchObject({ lang: "en", block: 2, key: "d" });
  });

  it("drops the anchor after a note jump on the page", async () => {
    const anchor: SwitchAnchor = {
      chapter: "novel/001",
      position: positionOf(UNITS.ja, "ja", { section: "body", block: 2 }),
    };
    const { anchorRef, controlsRef } = await open("en", anchor);
    act(() => {
      scrollTop = 2 * UNIT + HEADING + 10;
      dispatchEvent(
        new HashChangeEvent("hashchange", { oldURL: location.href, newURL: `${location.href}#tl-1` }),
      );
    });
    expect(anchorRef.current).toBeNull();
    expect(controlsRef.current?.anchor()?.position).toMatchObject({ lang: "en", block: 2 });
  });
});
