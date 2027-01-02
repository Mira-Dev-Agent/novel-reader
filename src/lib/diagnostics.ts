/** Device-local events. Only callers' fixed labels and validated metadata enter storage. */
import { z } from "zod";

const KEY = "reader-diagnostics";
const LIMIT = 1500;
const MAX_BYTES = 256 * 1024;
const entry = z.object({
  at: z.number().int().min(0).max(8640000000000000),
  level: z.enum(["info", "warn", "error"]),
  area: z.enum([
    "download",
    "content",
    "offline-db",
    "positions",
    "session",
    "router",
    "updates",
    "render",
    "app",
  ]),
  message: z.string().max(512),
});
type Entry = z.infer<typeof entry>;
type Line = { value: Entry; json: string; bytes: number };
const encoder = new TextEncoder();
let entries: Line[] | undefined;
let bytes = 2;
let pending: ReturnType<typeof setTimeout> | undefined;
let urgent = false;

// Count encoded bytes once per line, including the separator between neighbours.
function append(lines: Line[], value: Entry) {
  const json = JSON.stringify(value);
  const size = encoder.encode(json).length;
  bytes += size + Number(lines.length > 0);
  lines.push({ value, json, bytes: size });
  while (lines.length > LIMIT || bytes > MAX_BYTES) {
    const oldest = lines.shift();
    if (!oldest) break;
    bytes -= oldest.bytes + Number(lines.length > 0);
  }
}

function recent() {
  if (entries) return entries;
  entries = [];
  try {
    const raw = localStorage.getItem(KEY);
    if (raw && raw.length <= MAX_BYTES)
      for (const item of z.array(entry).max(LIMIT).parse(JSON.parse(raw))) append(entries, item);
  } catch {
    // Storage may be unavailable or contain a previous format.
  }
  return entries;
}

export function flush() {
  clearTimeout(pending);
  pending = undefined;
  urgent = false;
  try {
    const lines = recent();
    if (lines.length) localStorage.setItem(KEY, "[" + lines.map((line) => line.json).join(",") + "]");
    else localStorage.removeItem(KEY);
  } catch {
    // Keep the memory copy usable even at quota.
  }
}

// Exceptions can contain response bodies and console arguments may include credentials.
// Keep only conventional exception classes, never arbitrary messages, stacks or objects.
export function errorName(error: unknown) {
  try {
    if (error instanceof Error || error instanceof DOMException) {
      const name = error.name;
      if (/^[A-Za-z]{0,48}Error$/.test(name)) return name;
    }
  } catch {
    // A rejection can even be a revoked proxy.
  }
  return "unknown";
}

type Details = Partial<
  Record<
    | "slug"
    | "id"
    | "lang"
    | "rev"
    | "status"
    | "ms"
    | "size"
    | "requested"
    | "wanted"
    | "busy"
    | "scope"
    | "epoch"
    | "current"
    | "total"
    | "done"
    | "failed"
    | "updated"
    | "concurrency"
    | "reason"
    | "error"
    | "source"
    | "key"
    | "kind"
    | "path"
    | "reader"
    | "android"
    | "document"
    | "count"
    | "version"
    | "line"
    | "column"
    | "area",
    string | number | undefined
  >
>;

export function safeDetail(value: string | number) {
  return typeof value === "number"
    ? String(value)
    : /^[a-zA-Z0-9_./-]{1,180}$/.test(value)
      ? value
      : "[redacted]";
}

/** Event labels are fixed strings. Pass dynamic identifiers only in details. */
export function log(
  area: Entry["area"],
  event: string,
  details: Details = {},
  level: Entry["level"] = "info",
  terminal = false,
) {
  const fields = Object.entries(details).flatMap(([key, value]) =>
    value === undefined ? [] : [key + "=" + safeDetail(value)],
  );
  const message = [event, ...fields].join(" ").slice(0, 512);
  append(recent(), { at: Date.now(), area, level, message });
  // Non-document callers have no page storage to persist to. Keep their in-memory log timer-free.
  if (typeof window === "undefined") return;
  // Coalesce simultaneous failures outside the transaction or event handler.
  if ((terminal || level !== "info") && !urgent) {
    clearTimeout(pending);
    urgent = true;
    pending = setTimeout(flush, 0);
  } else pending ??= setTimeout(flush, 2000);
}

function record(message: string) {
  log("render", message);
}

export function clearDiagnostics() {
  entries = [];
  bytes = 2;
  flush();
}

export function snapshot() {
  const lines = recent().slice().reverse();
  const format = (line: Line) => {
    const { at, level, area, message } = line.value;
    return new Date(at).toISOString() + " [" + level + "] [" + area + "] " + message;
  };
  return {
    count: lines.length,
    bytes,
    all: lines.map(format).join("\n"),
    problems: lines
      .filter((line) => line.value.level !== "info")
      .map(format)
      .join("\n"),
  };
}
export function diagnosticLog() {
  return snapshot().all;
}

// The startup entry can roll off during a large download. Keep its metadata outside the ring too.
let header = "";
export function exportLog(text = diagnosticLog()) {
  return header + " exported=" + new Date().toISOString() + " newest-first\n" + text;
}

/** Installed once by the document entry point, independent of page mounts. */
export function installDiagnostics(reader: string, android?: string) {
  const id = Math.random().toString(36).slice(2, 12);
  header =
    "reader=" + safeDetail(reader) + " android=" + safeDetail(android ?? "unknown") + " document=" + id;
  log("app", "startup", { reader, android, document: id });
  const onError = (event: ErrorEvent) => {
    log(
      "app",
      "uncaught",
      { error: errorName(event.error), line: event.lineno, column: event.colno },
      "error",
    );
  };
  const rejection = (event: PromiseRejectionEvent) => {
    log("app", "unhandled rejection", { error: errorName(event.reason) }, "error");
  };
  const hidden = () => {
    if (document.hidden) flush();
  };
  const { warn, error } = console;
  for (const level of ["warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      log("app", "console." + level, { error: errorName(args[1] ?? args[0]) }, level);
    };
  }
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", rejection);
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", hidden);
  return () => {
    console.warn = warn;
    console.error = error;
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", rejection);
    window.removeEventListener("pagehide", flush);
    document.removeEventListener("visibilitychange", hidden);
  };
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
