/** Local timing and layout evidence. Never collect URLs, account data or article contents. */
import { z } from "zod";

const KEY = "reader-diagnostics";
const LIMIT = 500;
const LIFETIME = 15 * 60_000;
const entry = z.object({ at: z.number(), message: z.string().max(512) });
type Entry = z.infer<typeof entry>;

function restore(): Entry[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return z.array(entry).max(LIMIT).parse(JSON.parse(raw));
  } catch {
    // Storage can be blocked or contain an incompatible log.
  }
  return [];
}

let entries: Entry[] | undefined;
let pending: ReturnType<typeof setTimeout> | undefined;

function recent() {
  entries ??= restore();
  const cutoff = Date.now() - LIFETIME;
  while (entries[0] && entries[0].at < cutoff) entries.shift();
  return entries;
}

// Batch serialization and synchronous storage writes outside scroll handlers.
function flush() {
  clearTimeout(pending);
  pending = undefined;
  try {
    const log = recent();
    if (log.length) localStorage.setItem(KEY, JSON.stringify(log));
    else localStorage.removeItem(KEY);
  } catch {
    // Keep the in-memory copy usable even without storage space.
  }
}

function record(message: string) {
  const log = recent();
  if (log.length >= LIMIT) log.shift();
  log.push({ at: Date.now(), message });
  pending ??= setTimeout(flush, 2000);
}

export function clearDiagnostics() {
  entries = [];
  flush();
}

export function diagnosticLog() {
  const clock = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    hourCycle: "h23",
  });
  return recent()
    .slice()
    .reverse()
    .map(({ at, message }) => clock.format(at) + " " + message)
    .join("\n");
}

export function recordFinder(ms: number) {
  if (ms > 4) record("finder ms=" + ms.toFixed(1));
}

function dimensions(root: HTMLElement) {
  return (
    "scrollTop=" +
    String(Math.round(root.scrollTop)) +
    " scrollHeight=" +
    String(root.scrollHeight) +
    " clientHeight=" +
    String(root.clientHeight)
  );
}

// Hit testing indicates whether text still occupies the visible area, even if the compositor
// fails to draw it. Test only three points and never walk the article or read its text.
function sample(root: HTMLElement) {
  const { left, top, width, height } = root.getBoundingClientRect();
  const hits = [0.25, 0.5, 0.75].map((fraction) => {
    if (typeof document.elementFromPoint !== "function") return "unsupported";
    const el = document.elementFromPoint(left + width / 2, top + height * fraction);
    if (!el) return "none";
    const text =
      root.contains(el) && el.closest("article") && el.closest("p,li,h1,h2,h3,blockquote,pre,[data-p]");
    return el.tagName + (text ? ":text" : "");
  });
  return "rect=" + [left, top, width, height].map(Math.round).join(",") + " hits=" + hits.join(",");
}

/** One monitor per mounted page shell. Stop the frame clock while hidden or in the back-forward cache. */
export function monitorReader(root: HTMLElement) {
  recent();
  let frame: number | undefined;
  let last: number | undefined;
  const tick = (now: number) => {
    if (last !== undefined && now - last > 150) record("frame gap ms=" + String(Math.round(now - last)));
    last = now;
    frame = requestAnimationFrame(tick);
  };
  let end: ReturnType<typeof setTimeout> | undefined;
  let tail: ReturnType<typeof setTimeout> | undefined;
  const resume = () => {
    if (
      end !== undefined &&
      !document.hidden &&
      frame === undefined &&
      typeof requestAnimationFrame === "function"
    )
      frame = requestAnimationFrame(tick);
  };
  const stopClock = () => {
    clearTimeout(tail);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = last = undefined;
  };
  const pause = () => {
    stopClock();
    flush();
  };
  const visibility = () => {
    record("visibilitychange " + document.visibilityState);
    if (document.hidden) pause();
    else resume();
  };
  const hide = () => {
    record("pagehide");
    pause();
  };
  const show = () => {
    record("pageshow");
    resume();
  };

  // Idle frame requests can change WebView painting and keep the display pipeline busy.
  // Observe a burst and its settling frames, leaving the idle page alone.
  const scroll = () => {
    const starting = end === undefined;
    if (starting) {
      clearTimeout(tail);
      record("scroll start " + dimensions(root));
    }
    clearTimeout(end);
    end = setTimeout(() => {
      end = undefined;
      tail = setTimeout(stopClock, 1500);
      record("scroll end " + dimensions(root) + " " + sample(root));
    }, 200);
    if (starting) resume();
  };
  const viewport = window.visualViewport;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const resized = new Set<string>();
  const resize = (event: Event) => {
    resized.add(event.target === window ? "window" : "visualViewport");
    resizeTimer ??= setTimeout(() => {
      resizeTimer = undefined;
      record(
        [...resized].join("+") +
          " resize window=" +
          [innerWidth, innerHeight].join("x") +
          (viewport ? " visualViewport=" + [viewport.width, viewport.height].map(Math.round).join("x") : ""),
      );
      resized.clear();
    }, 200);
  };

  let observer: PerformanceObserver | undefined;
  if (
    typeof PerformanceObserver !== "undefined" &&
    Array.isArray(PerformanceObserver.supportedEntryTypes) &&
    PerformanceObserver.supportedEntryTypes.includes("longtask")
  ) {
    observer = new PerformanceObserver((list) => {
      for (const task of list.getEntries()) record("longtask ms=" + String(Math.round(task.duration)));
    });
    observer.observe({ entryTypes: ["longtask"] });
  }
  root.addEventListener("scroll", scroll, { passive: true });
  window.addEventListener("resize", resize);
  viewport?.addEventListener("resize", resize);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", show);
  document.addEventListener("visibilitychange", visibility);
  return () => {
    root.removeEventListener("scroll", scroll);
    window.removeEventListener("resize", resize);
    viewport?.removeEventListener("resize", resize);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", show);
    document.removeEventListener("visibilitychange", visibility);
    observer?.disconnect();
    clearTimeout(resizeTimer);
    clearTimeout(end);
    pause();
  };
}
