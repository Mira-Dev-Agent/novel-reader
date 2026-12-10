// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store } from "@/src/state/store.ts";
import { TopBar } from "@/src/components/TopBar/TopBar.tsx";

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  store.setSettings({ lang: "en" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("language toggle", () => {
  it("is one button naming the current language, and every press switches to the other", () => {
    render(<TopBar title="Title" />);
    const toggle = screen.getByRole("button", { name: "Language: English, switch to Japanese" });
    expect(toggle.getAttribute("aria-pressed")).toBeNull();
    // The labels are decoration inside the one control.
    expect(screen.queryByRole("button", { name: "EN" })).toBeNull();

    fireEvent.click(toggle);
    expect(store.getView().settings.lang).toBe("ja");
    const ja = screen.getByRole("button", { name: "言語：日本語、英語に切り替え" });
    expect(ja).toBe(toggle);

    // Pressing again, whichever half is under the pointer, switches back.
    fireEvent.click(screen.getByText("日本語"));
    expect(store.getView().settings.lang).toBe("en");
  });

  it("passes the other language to a page's own handler", () => {
    const onLang = vi.fn();
    render(<TopBar title="Title" onLang={onLang} />);
    fireEvent.click(screen.getByText("EN"));
    expect(onLang).toHaveBeenCalledWith("ja");
  });
});

describe("settings sheet", () => {
  it("returns focus to the settings button on Escape", () => {
    render(<TopBar title="Title" />);
    const button = screen.getByRole("button", { name: "Reading settings" });
    fireEvent.click(button);
    const sheet = screen.getByRole("dialog", { name: "Reading settings" });
    const slider = sheet.querySelector("input");
    slider?.focus();
    expect(document.activeElement).toBe(slider);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(sheet.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(button);
  });

  it("leaves focus where an outside press put it", () => {
    render(<TopBar title="Title" />);
    const button = screen.getByRole("button", { name: "Reading settings" });
    fireEvent.click(button);
    const sheet = screen.getByRole("dialog", { name: "Reading settings" });
    const toggle = screen.getByRole("button", { name: "Language: English, switch to Japanese" });
    toggle.focus();
    fireEvent.pointerDown(toggle);
    expect(sheet.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(toggle);
  });
});
