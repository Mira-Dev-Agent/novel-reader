// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { getConnection, observeReports, reportConnection, showConnection } from "@/src/state/connection.ts";

afterEach(() => {
  showConnection("online");
});

describe("connection reports", () => {
  it("passes every report to the observers, after setting the state, even when it doesn't change", () => {
    const seen: [string, string][] = [];
    const stop = observeReports((reported) => {
      seen.push([reported, getConnection()]);
    });
    reportConnection("session");
    reportConnection("session");
    reportConnection("online");
    stop();
    reportConnection("session");
    expect(seen).toEqual([
      ["session", "session"],
      ["session", "session"],
      ["online", "online"],
    ]);
  });

  it("keeps changes made without a server answer from the observers", () => {
    const observer = vi.fn();
    const stop = observeReports(observer);
    showConnection("session");
    expect(getConnection()).toBe("session");
    showConnection("online");
    dispatchEvent(new Event("offline"));
    expect(getConnection()).toBe("offline");
    dispatchEvent(new Event("online"));
    expect(getConnection()).toBe("online");
    expect(observer).not.toHaveBeenCalled();
    stop();
  });

  it("keeps an expired session through the browser's offline and online events", () => {
    showConnection("session");
    dispatchEvent(new Event("offline"));
    dispatchEvent(new Event("online"));
    expect(getConnection()).toBe("session");
  });
});
