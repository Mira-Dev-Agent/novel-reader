// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Cover } from "@/src/components/Cover/Cover.tsx";

const renderCover = () =>
  render(
    <Cover
      slug="novel"
      cover="v1"
      colors={undefined}
      titleJa="小説"
      alt="Volume 1"
      viewLabel="View cover: Volume 1"
    />,
  );
const viewer = () => screen.queryByRole("dialog", { name: "Volume 1" });
const open = () => {
  const button = screen.getByRole("button", { name: "View cover: Volume 1" });
  button.focus();
  fireEvent.click(button);
  return button;
};
// jsdom has no PointerEvent, so a pointer is sent as a mouse event carrying the pointer fields the viewer reads.
const pointer = (type: string, target: Element, x: number, y: number) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  Object.assign(event, { pointerId: 1, pointerType: "mouse" });
  fireEvent(target, event);
};

beforeEach(() => {
  // jsdom lacks pointer capture.
  Element.prototype.setPointerCapture = () => undefined;
});
afterEach(cleanup);

describe("image viewer", () => {
  it("opens from a cover and closes on the close button, returning focus", () => {
    renderCover();
    const button = open();
    expect(viewer()).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close image" }));
    fireEvent.click(screen.getByRole("button", { name: "Close image" }));
    expect(viewer()).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("closes on Escape", () => {
    renderCover();
    open();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(viewer()).toBeNull();
  });

  it("closes on a click on the backdrop but not on the image", () => {
    renderCover();
    open();
    const image = screen.getByRole("img", { name: "Volume 1" });
    pointer("pointerdown", image, 10, 10);
    pointer("pointerup", image, 10, 10);
    fireEvent.click(image);
    expect(viewer()).toBeTruthy();
    const stage = image.parentElement;
    if (!stage) throw new Error("no stage");
    pointer("pointerdown", stage, 5, 5);
    pointer("pointerup", stage, 5, 5);
    // The viewer stays until the click that follows the tap, so the click can't land on the page behind.
    expect(viewer()).toBeTruthy();
    fireEvent.click(stage);
    expect(viewer()).toBeNull();
  });

  it("doesn't close when a drag ends on the backdrop", () => {
    renderCover();
    open();
    const stage = screen.getByRole("img", { name: "Volume 1" }).parentElement;
    if (!stage) throw new Error("no stage");
    pointer("pointerdown", stage, 5, 5);
    pointer("pointermove", stage, 60, 60);
    pointer("pointerup", stage, 60, 60);
    fireEvent.click(stage);
    expect(viewer()).toBeTruthy();
  });

  it("leaves covers without a view label as plain images", () => {
    render(<Cover slug="novel" cover="v1" colors={undefined} titleJa="小説" alt="Volume 1" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("img", { name: "Volume 1" })).toBeTruthy();
  });
});

describe("image viewer keys", () => {
  it("leaves browser zoom shortcuts alone", () => {
    renderCover();
    open();
    const event = new KeyboardEvent("keydown", { key: "+", ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("image viewer errors", () => {
  it("says when the image can't load", () => {
    renderCover();
    open();
    fireEvent.error(screen.getByRole("img", { name: "Volume 1" }));
    expect(screen.getByText("Couldn't load the image.")).toBeTruthy();
  });
});
