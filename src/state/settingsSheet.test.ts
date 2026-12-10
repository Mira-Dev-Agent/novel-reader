// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { claimSettingsSheetOpen, useSettingsSheetOpen } from "@/src/state/settingsSheet.ts";

describe("settings sheet open state", () => {
  it("stays open until every claim is released, and ignores repeated releases", () => {
    const { result } = renderHook(() => useSettingsSheetOpen());
    expect(result.current).toBe(false);
    let first: () => void = () => undefined;
    let second: () => void = () => undefined;
    act(() => {
      first = claimSettingsSheetOpen();
      second = claimSettingsSheetOpen();
    });
    expect(result.current).toBe(true);
    act(() => {
      first();
      first();
    });
    expect(result.current).toBe(true);
    act(() => {
      second();
    });
    expect(result.current).toBe(false);
  });
});
