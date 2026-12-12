// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("requireUpdate without a service worker", () => {
  const reload = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    sessionStorage.clear();
    reload.mockClear();
    vi.stubGlobal("location", { reload });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reloads once, and not again in the same session while the build is unchanged", async () => {
    const { requireUpdate } = await import("@/src/offline/updates.ts");
    requireUpdate();
    requireUpdate();
    expect(reload).toHaveBeenCalledTimes(1);

    // The reload served the same build, which is refused again.
    vi.resetModules();
    const reloaded = await import("@/src/offline/updates.ts");
    reloaded.requireUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
