// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearDiagnostics, diagnosticLog, monitorReader, recordFinder } from "@/src/lib/diagnostics.ts";

beforeEach(() => {
  vi.useFakeTimers();
  clearDiagnostics();
});
afterEach(() => {
  clearDiagnostics();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("bounds slow samples, persists a batch and expires stale entries on reload", async () => {
  recordFinder(4);
  expect(diagnosticLog()).toBe("");
  for (let i = 5; i <= 505; i++) recordFinder(i);
  const lines = diagnosticLog().split("\n");
  expect(lines).toHaveLength(500);
  expect(lines[0]).toContain("ms=505.0");
  expect(lines.at(-1)).toContain("ms=6.0");
  vi.advanceTimersByTime(2000);
  vi.resetModules();
  const fresh = await import("@/src/lib/diagnostics.ts");
  expect(fresh.diagnosticLog()).toBe(lines.join("\n"));
  vi.setSystemTime(Date.now() + 900_000);
  expect(fresh.diagnosticLog()).toBe("");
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
