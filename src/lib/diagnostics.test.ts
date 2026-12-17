// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  exportLog,
  log,
  installDiagnostics,
  snapshot,
  safeDetail,
  clearDiagnostics,
  diagnosticLog,
  monitorReader,
  recordFinder,
} from "@/src/lib/diagnostics.ts";

beforeEach(() => {
  vi.useFakeTimers();
  clearDiagnostics();
});
afterEach(() => {
  clearDiagnostics();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("bounds slow samples, persists a batch and retains older entries on reload", async () => {
  recordFinder(4);
  expect(diagnosticLog()).toBe("");
  for (let i = 5; i <= 1505; i++) recordFinder(i);
  const lines = diagnosticLog().split("\n");
  expect(lines).toHaveLength(1500);
  expect(lines[0]).toContain("ms=1505.0");
  expect(lines.at(-1)).toContain("ms=6.0");
  vi.advanceTimersByTime(2000);
  vi.resetModules();
  const fresh = await import("@/src/lib/diagnostics.ts");
  expect(fresh.diagnosticLog()).toBe(lines.join("\n"));
  vi.setSystemTime(Date.now() + 900_000);
  expect(fresh.diagnosticLog()).toBe(lines.join("\n"));
  fresh.clearDiagnostics();
  expect(localStorage.getItem("reader-diagnostics")).toBeNull();
});

it("coalesces a burst and samples only when scrolling stops", () => {
  const el = document.createElement("div");
  el.innerHTML = "<article><p>sample</p></article>";
  const hit = vi.fn(() => el.querySelector("p"));
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  const stop = monitorReader(el);
  try {
    for (let i = 0; i < 10; i++) {
      el.scrollTop = i;
      el.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(50);
    }
    expect(hit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(hit).toHaveBeenCalledTimes(3);
    expect(diagnosticLog().split("\n")).toEqual([
      expect.stringContaining("scroll end scrollTop=9"),
      expect.stringContaining("scroll start scrollTop=0"),
    ]);
    expect(diagnosticLog()).toContain("hits=P:text,P:text,P:text");
    expect(diagnosticLog()).not.toContain("sample");
  } finally {
    stop();
    Reflect.deleteProperty(document, "elementFromPoint");
  }
  clearDiagnostics();
  el.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(3000);
  expect(diagnosticLog()).toBe("");
  expect(localStorage.getItem("reader-diagnostics")).toBeNull();
});

it("requests frames only during scrolling and a short settling period", () => {
  const root = document.createElement("div");
  const request = vi.spyOn(window, "requestAnimationFrame");
  const stop = monitorReader(root);
  try {
    window.dispatchEvent(new Event("pageshow"));
    vi.advanceTimersByTime(2000);
    expect(request).not.toHaveBeenCalled();
    root.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(500);
    expect(request.mock.calls.length).toBeGreaterThan(1);
    root.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(1300);
    request.mockClear();
    vi.advanceTimersByTime(100);
    expect(request).toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    request.mockClear();
    vi.advanceTimersByTime(2000);
    expect(request).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("evicts the oldest lines by serialized UTF-8 size and batches urgent writes", () => {
  const writes = vi.spyOn(Storage.prototype, "setItem");
  for (let i = 0; i < 1000; i++) log("app", "測".repeat(200), { count: i });
  expect(writes).not.toHaveBeenCalled();
  log("app", "last", {}, "error");
  log("app", "stop", {}, "warn");
  expect(writes).not.toHaveBeenCalled();
  vi.advanceTimersByTime(0);
  expect(writes).toHaveBeenCalledTimes(1);
  const size = new TextEncoder().encode(localStorage.getItem("reader-diagnostics") ?? "").length;
  expect(size).toBe(snapshot().bytes);
  expect(size).toBeLessThanOrEqual(256 * 1024);
  expect(snapshot().count).toBeLessThan(1000);
  expect(snapshot().problems.split("\n")).toHaveLength(2);
  expect(diagnosticLog()).toContain("count=999");
  expect(diagnosticLog()).not.toContain("count=0");
});

it("records global failures without logging messages, console arguments or credentials", () => {
  const original = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const stop = installDiagnostics("1.2.3", "2.3.4");
  try {
    const privateText = "private@example.test https://example.test/?token=secret";
    const error = new TypeError(privateText);
    window.dispatchEvent(new ErrorEvent("error", { error, message: privateText }));
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: error }));
    console.warn(privateText, error);
    expect(original).toHaveBeenCalledWith(privateText, error);
    window.dispatchEvent(new Event("pagehide"));
    expect(exportLog()).toMatch(/^reader=1.2.3 android=2.3.4 document=\w+ exported=/);
    const stored = localStorage.getItem("reader-diagnostics");
    expect(stored).toContain("reader=1.2.3 android=2.3.4 document=");
    expect(stored).toContain("unhandled rejection error=TypeError");
    expect(stored).toContain("uncaught error=TypeError");
    expect(stored).toContain("console.warn");
    expect(stored).not.toMatch(/private|secret|example/);
    for (const value of [
      "a@example.test",
      "?token=secret",
      "Bearer abc",
      "cookie=abc",
      "https://example.test/",
    ])
      expect(safeDetail(value)).toBe("[redacted]");
  } finally {
    stop();
  }
  expect(console.warn).toBe(original);
});
