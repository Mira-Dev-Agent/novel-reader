// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Progress } from "@/src/pages/ChapterPage/Progress.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("coalesces content scrolling and resize into one transform after synchronous reads", () => {
  vi.useFakeTimers();
  const request = vi.spyOn(window, "requestAnimationFrame");
  const view = render(
    <>
      <div id="scroll-root">
        <div data-testid="menu" />
      </div>
      <Progress />
    </>,
  );
  const root = view.getByTestId("menu").parentElement;
  const bar = view.container.querySelector("span");
  if (!root || !bar) throw new Error("Missing scroller or progress bar");
  Object.defineProperties(root, { scrollHeight: { value: 1200 }, clientHeight: { value: 200 } });
  vi.advanceTimersToNextFrame();
  expect(bar.style.transform).toBe("scaleX(0)");
  request.mockClear();
  fireEvent.scroll(view.getByTestId("menu"));
  expect(request).not.toHaveBeenCalled();
  root.scrollTop = 200;
  fireEvent.scroll(root);
  root.scrollTop = 750;
  fireEvent.scroll(root);
  fireEvent.resize(window);
  expect(request).toHaveBeenCalledTimes(1);
  expect(bar.style.transform).toBe("scaleX(0)");
  vi.advanceTimersToNextFrame();
  expect(bar.style.transform).toBe("scaleX(0.75)");
  expect(bar.style.width).toBe("");
  root.scrollTop = 0;
  fireEvent.scroll(root);
  const cancel = vi.spyOn(window, "cancelAnimationFrame");
  view.unmount();
  expect(cancel).toHaveBeenCalledTimes(1);
});
