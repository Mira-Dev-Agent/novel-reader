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

  it("holds a forced reload while changes exist only in this page", async () => {
    const { holdForcedReloadWhile, requireUpdate } = await import("@/src/offline/updates.ts");
    let unsaved = true;
    holdForcedReloadWhile(() => unsaved);
    requireUpdate();
    expect(reload).not.toHaveBeenCalled();
    unsaved = false;
    requireUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("holds a forced reload while any store's check says so, each store keeping its own check", async () => {
    const { holdForcedReloadWhile, requireUpdate } = await import("@/src/offline/updates.ts");
    let sync = false;
    let positions = true;
    holdForcedReloadWhile(() => sync);
    holdForcedReloadWhile(() => positions, "positions");
    requireUpdate();
    expect(reload).not.toHaveBeenCalled();
    positions = false;
    sync = true;
    // Registering the sync store again replaces only its own check.
    holdForcedReloadWhile(() => sync);
    requireUpdate();
    expect(reload).not.toHaveBeenCalled();
    sync = false;
    requireUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("tries again on a later refusal once the spacing has passed", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { requireUpdate } = await import("@/src/offline/updates.ts");
    requireUpdate();
    requireUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 10 * 60 * 1000);
    requireUpdate();
    expect(reload).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });
});
