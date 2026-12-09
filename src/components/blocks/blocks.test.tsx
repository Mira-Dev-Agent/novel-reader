// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Block, Rich } from "@/shared/schema.ts";
import { AnchorScope, firstAnchors } from "@/src/components/blocks/anchors.tsx";
import { Blocks } from "@/src/components/blocks/Blocks.tsx";
import styles from "@/src/components/blocks/blocks.module.css";
import { TlNotes } from "@/src/components/blocks/TlNotes.tsx";
import tl from "@/src/components/blocks/tl.module.css";

afterEach(cleanup);

describe("Blocks", () => {
  it("gives only the first anchor of a translator's note its id", () => {
    const line: Rich = [
      { k: "t", text: "A " },
      { k: "tl", n: 1, text: "senpai" },
      { k: "t", text: " and " },
      { k: "tl", n: 1, text: "senpai" },
    ];
    const blocks: Block[] = [{ t: "p", c: line }];
    const { container } = render(
      <AnchorScope anchors={firstAnchors([line])}>
        <Blocks blocks={blocks} lang="en" />
        <TlNotes
          notes={[
            { n: 1, term: [{ k: "t", text: "senpai" }], note: [{ k: "t", text: "An upperclassman." }] },
          ]}
          lang="en"
        />
      </AnchorScope>,
    );
    expect(container.querySelectorAll("#tlref-1")).toHaveLength(1);
    expect(container.querySelectorAll(`.${tl.tl}`)).toHaveLength(2);
    expect(container.querySelector(`#tl-1 .${tl.back}`)?.getAttribute("href")).toBe("#tlref-1");
  });

  it("strikes through text and noted text marked `s`", () => {
    const blocks: Block[] = [
      {
        t: "p",
        c: [
          { k: "t", text: "Limited edition", s: true, b: true },
          { k: "t", text: " sold out" },
          { k: "tl", n: 1, text: "bonus", s: true },
        ],
      },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    const struck = [...container.querySelectorAll("s")].map((s) => s.textContent);
    expect(struck).toEqual(["Limited edition", "bonus"]);
    expect(container.querySelector("b > s")?.textContent).toBe("Limited edition");
  });

  it("underlines text and noted text marked `u`", () => {
    const blocks: Block[] = [
      {
        t: "p",
        c: [
          { k: "t", text: "Current thread", u: true },
          { k: "t", text: " " },
          { k: "tl", n: 1, text: "Likes", u: true, s: true },
        ],
      },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    expect([...container.querySelectorAll("u")].map((u) => u.textContent)).toEqual([
      "Current thread",
      "Likes",
    ]);
    expect(container.querySelector("u > s")?.textContent).toBe("Likes");
  });

  it("renders links as new-tab links and never as HTML", () => {
    const blocks: Block[] = [
      {
        t: "p",
        c: [
          { k: "t", text: "<b>not bold</b>" },
          { k: "a", href: "https://example.com/x", text: "site" },
        ],
      },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    expect(container.querySelector("b")).toBeNull();
    const link = container.querySelector("a");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link?.getAttribute("target")).toBe("_blank");
  });

  it("draws Super Chats and panels in their colours", () => {
    const blocks: Block[] = [
      {
        t: "chat",
        msgs: [[{ k: "t", text: "hi" }], { k: "sc", name: "Fan", amount: "¥500", color: "#1e88e5" }],
      },
      { t: "panel", bg: "#ffeeee", fg: "#333333", lines: [[{ k: "t", text: "Card" }]] },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    const sc = container.querySelector<HTMLElement>(`.${styles.sc}`);
    expect(sc?.style.getPropertyValue("--sc")).toBe("#1e88e5");
    expect(sc?.textContent).toContain("¥500");
    expect(
      container.querySelector<HTMLElement>(`.${styles.panel}`)?.style.getPropertyValue("--panel-bg"),
    ).toBe("#ffeeee");
  });
});
