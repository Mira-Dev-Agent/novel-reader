// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Link, lastPopChangedPath, navigate, onLeavePage, parseRoute, routePath } from "@/src/lib/router.tsx";

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("parseRoute", () => {
  it.each([
    ["/", { page: "library" }],
    ["/downloads", { page: "downloads" }],
    ["/downloads/", { page: "downloads" }],
    ["/sample-novel", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/chapters/017-13.5", { page: "chapter", slug: "sample-novel", id: "017-13.5" }],
    ["/sample-novel/chapters", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/chapters/../x", { page: "novel", slug: "sample-novel" }],
    ["/sample-novel/chapters/a/b", { page: "novel", slug: "sample-novel" }],
    ["/Bad_Slug", { page: "library" }],
    ["/%E0%A4%A", { page: "library" }],
  ])("%s", (path, route) => {
    expect(parseRoute(path)).toEqual(route);
  });

  it("round-trips through routePath", () => {
    for (const path of ["/", "/downloads", "/a-b", "/a-b/chapters/001-prologue"])
      expect(routePath(parseRoute(path))).toBe(path);
  });
});

describe("leaving a page", () => {
  it("runs leave listeners before the address changes, and not for hash changes on the same page", () => {
    const seen: string[] = [];
    const stop = onLeavePage(() => seen.push(location.pathname));
    navigate("/a");
    navigate("/a");
    navigate("/b");
    expect(seen).toEqual(["/", "/a"]);
    history.pushState(null, "", "/b#note");
    act(() => {
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(lastPopChangedPath()).toBe(false);
    history.replaceState(null, "", "/a");
    act(() => {
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(lastPopChangedPath()).toBe(true);
    // The Back/Forward to another path ran the listeners too.
    expect(seen).toHaveLength(3);
    stop();
    navigate("/c");
    expect(seen).toHaveLength(3);
  });
});

describe("Link onNavigate", () => {
  it("navigates once the hook answers true, and not when it answers false", async () => {
    let answer = true;
    const hook = vi.fn(() => Promise.resolve(answer));
    render(
      <Link href="/next" onNavigate={hook}>
        Next
      </Link>,
    );
    answer = false;
    await act(async () => {
      fireEvent.click(screen.getByText("Next"));
      await Promise.resolve();
    });
    expect(location.pathname).toBe("/");
    answer = true;
    await act(async () => {
      fireEvent.click(screen.getByText("Next"));
      await Promise.resolve();
    });
    expect(location.pathname).toBe("/next");
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it("skips the hook for modified clicks, and doesn't navigate after the app moved on meanwhile", async () => {
    let release: (value: boolean) => void = () => undefined;
    const hook = vi.fn(() => new Promise<boolean>((done) => (release = done)));
    render(
      <Link href="/next" onNavigate={hook}>
        Next
      </Link>,
    );
    fireEvent.click(screen.getByText("Next"), { ctrlKey: true });
    expect(hook).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Next"));
    expect(hook).toHaveBeenCalledTimes(1);
    navigate("/elsewhere");
    await act(async () => {
      release(true);
      await Promise.resolve();
    });
    expect(location.pathname).toBe("/elsewhere");
  });
});
