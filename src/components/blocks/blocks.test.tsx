// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Block, Rich } from "@/shared/schema.ts";
import { AnchorScope, firstAnchors } from "@/src/components/blocks/anchors.tsx";
import { MIN_ART_SCALE, fitScale } from "@/src/components/blocks/AsciiArt.tsx";
import { Blocks } from "@/src/components/blocks/Blocks.tsx";
import styles from "@/src/components/blocks/blocks.module.css";
import { TlNotes } from "@/src/components/blocks/TlNotes.tsx";
import tl from "@/src/components/blocks/tl.module.css";

afterEach(cleanup);

describe("Blocks", () => {
  it("draws a scene break as a rule with no text to read out", () => {
    const { container } = render(
      <Blocks
        blocks={[
          { t: "p", c: [{ k: "t", text: "Before" }] },
          { t: "break" },
          { t: "p", c: [{ k: "t", text: "After" }] },
        ]}
        lang="en"
      />,
    );
    const rule = screen.getByRole("separator");
    expect(rule.tagName).toBe("HR");
    expect(rule.className).toBe(styles.sceneBreak);
    expect(rule.textContent).toBe("");
    expect(container.textContent).toBe("BeforeAfter");
  });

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
          textLang="ja"
        />
      </AnchorScope>,
    );
    expect(container.querySelectorAll("#tlref-1")).toHaveLength(1);
    expect(container.querySelectorAll(`.${tl.tl}`)).toHaveLength(2);
    expect(container.querySelector(`#tl-1 .${tl.back}`)?.getAttribute("href")).toBe("#tlref-1");
    // The landmark is interface text; its notes get the text's language back, and their back links the interface's.
    const section = screen.getByRole("region", { name: "Translator's notes" });
    expect(section.getAttribute("lang")).toBe("en");
    expect(section.querySelector("ol")?.getAttribute("lang")).toBe("ja");
    expect(container.querySelector(`#tl-1 .${tl.back}`)?.getAttribute("lang")).toBe("en");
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

  it("draws a Discord chat: header, one avatar and name per author run, system lines, notes and the input bar", () => {
    const noted: Rich = [
      { k: "t", text: "Sure, " },
      { k: "tl", n: 1, text: "senpai" },
    ];
    const blocks: Block[] = [
      {
        t: "discord",
        title: "＃部室",
        items: [
          {
            k: "msg",
            name: "Mika Sato",
            lines: [[{ k: "t", text: "Free?" }], [{ k: "t", text: "Two weeks." }]],
          },
          { k: "msg", name: "Ren Ito", lines: [noted] },
          { k: "sys", c: [{ k: "t", text: "☎ Ren Ito started a call." }] },
          { k: "msg", name: "Ren Ito", lines: [[{ k: "t", text: "Hello?" }]] },
        ],
        input: "Message #Ren Ito",
      },
    ];
    const { container } = render(
      <AnchorScope anchors={firstAnchors([noted])}>
        <Blocks blocks={blocks} lang="en" />
      </AnchorScope>,
    );
    const chat = container.querySelector(`.${styles.discord}`);
    expect(chat?.querySelector(`.${styles.dcHead}`)?.textContent).toBe("＃部室");
    const runs = [...(chat?.querySelectorAll(`.${styles.dcMsg}`) ?? [])];
    expect(runs.map((r) => r.querySelector("b")?.textContent)).toEqual(["Mika Sato", "Ren Ito", "Ren Ito"]);
    // One author keeps one colour class wherever their messages appear.
    expect(runs[2]?.className).toBe(runs[1]?.className);
    // Both lines of a run sit under its one name; the avatar letter is hidden from screen readers.
    expect(runs[0]?.querySelectorAll("br")).toHaveLength(1);
    expect(runs[0]?.querySelector(`.${styles.dcAv}`)?.getAttribute("aria-hidden")).toBe("true");
    expect(chat?.querySelector(`.${styles.dcSys}`)?.textContent).toBe("☎ Ren Ito started a call.");
    expect(chat?.querySelector("#tlref-1")?.textContent).toContain("senpai");
    expect(chat?.querySelector(`.${styles.dcInput}`)?.textContent).toBe("Message #Ren Ito");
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
  it("draws a forum post's trailing text, reply anchors, ASCII art as written and a nested chat", () => {
    const art = ["", "　　 ／＼  ", "  |  |"];
    const blocks: Block[] = [
      {
        t: "thread",
        title: [{ k: "t", text: "Thread" }],
        posts: [
          {
            no: "1001",
            name: "1001",
            id: "",
            tail: "Over 1000Thread",
            to: ["569", "570"],
            parts: [
              { k: "aa", lines: art },
              { k: "discord", items: [{ k: "msg", name: "Ren", lines: [[{ k: "t", text: "hi" }]] }] },
            ],
          },
        ],
      },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    const head = container.querySelector(`.${styles.ph}`);
    expect(head?.querySelectorAll(`.${styles.id}`)).toHaveLength(1);
    expect(head?.textContent).toContain("Over 1000Thread");
    expect(head?.querySelector(`.${styles.to}`)?.textContent).toBe(">>569 >>570");
    expect(container.querySelector(`.${styles.aa} pre`)?.textContent).toBe(art.join("\n"));
    expect(container.querySelector(`.${styles.post} .${styles.discord} b`)?.textContent).toBe("Ren");
  });

  it("fits ASCII art to the column without growing it or shrinking it past the legible minimum", () => {
    expect(fitScale(800, 400)).toBe(0.5);
    expect(fitScale(300, 400)).toBe(1);
    expect(fitScale(2000, 400)).toBe(MIN_ART_SCALE);
    expect(fitScale(0, 400)).toBe(1);
    expect(fitScale(800, 0)).toBe(1);
  });

  it("draws profile cards with their button, follower line and tabs, reposts, banners and chats in posts", () => {
    const blocks: Block[] = [
      {
        t: "social",
        posts: [
          {
            context: "Ren and 3 others follow",
            name: "Yui",
            handle: "@yui",
            button: "Follow",
            lines: [[{ k: "t", text: "Bio" }]],
            tabs: ["Tweets", "Media", "Likes"],
          },
          {
            attribution: "Ren retweeted",
            name: "Kenta",
            handle: "@kenta_k",
            lines: [[{ k: "t", text: "Art" }]],
            quote: {
              name: "Quoted",
              handle: "@quoted",
              replyTo: { label: "Replying to", handle: "@x", rest: "" },
              lines: [[{ k: "t", text: "Inner text" }]],
            },
            card: { lines: [[{ k: "t", text: "SUBSCRIBERS" }], [{ k: "t", text: "5,000" }]] },
            chat: { items: [{ k: "sys", c: [{ k: "t", text: "☎ call" }] }] },
          },
          { name: "", lines: [], card: { lines: [[{ k: "t", text: "Vtube SUBSCRIBERS" }]] } },
        ],
      },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    const cards = [...container.querySelectorAll(`.${styles.social} > div`)];
    expect(cards[0]?.querySelector(`.${styles.above}`)?.textContent).toBe("Ren and 3 others follow");
    expect(cards[0]?.querySelector(`.${styles.follow}`)?.textContent).toBe("Follow");
    expect([...(cards[0]?.querySelectorAll(`.${styles.tabs} span`) ?? [])].map((t) => t.textContent)).toEqual(
      ["Tweets", "Media", "Likes"],
    );
    expect(cards[1]?.querySelector(`.${styles.above}`)?.textContent).toBe("Ren retweeted");
    expect(cards[1]?.querySelector(`.${styles.card}`)?.textContent).toBe("SUBSCRIBERS5,000");
    expect(cards[1]?.querySelector(`.${styles.quote}`)?.textContent).toBe(
      "Quoted@quotedReplying to @xInner text",
    );
    expect(cards[1]?.querySelector(`.${styles.dcSys}`)?.textContent).toBe("☎ call");
    // A card with an empty name has no avatar or name row.
    expect(cards[2]?.className).toBe(styles.spBare);
    expect(cards[2]?.querySelector(`.${styles.av}`)).toBeNull();
    // The avatar sits in the name row, after the follower line above it.
    const above = cards[0]?.querySelector(`.${styles.above}`);
    const ident = cards[0]?.querySelector(`.${styles.ident}`);
    expect(ident?.querySelector(`.${styles.av}`)).not.toBeNull();
    expect(
      above && ident ? above.compareDocumentPosition(ident) & Node.DOCUMENT_POSITION_FOLLOWING : 0,
    ).toBeTruthy();
  });

  it("draws a LINE chat with each bubble on its side, read marks on outgoing bubbles and the input bar", () => {
    const blocks: Block[] = [
      {
        t: "line",
        title: "Kouhai",
        items: [
          { side: "in", lines: [[{ k: "t", text: "Hey" }], [{ k: "t", text: "senpai" }]] },
          { side: "out", lines: [[{ k: "t", text: "What" }]], read: "Read" },
          { side: "out", lines: [[{ k: "t", text: "?" }]] },
        ],
        bar: true,
      },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    expect(container.querySelector(`.${styles.lnHead}`)?.textContent).toBe("Kouhai");
    const rows = [...container.querySelectorAll(`.${styles.lnRow}`)];
    expect(rows.map((r) => r.classList.contains(styles.lnOut))).toEqual([false, true, true]);
    expect(rows[0]?.querySelectorAll("br")).toHaveLength(1);
    expect(rows.map((r) => r.querySelector(`.${styles.lnRead}`)?.textContent ?? null)).toEqual([
      null,
      "Read",
      null,
    ]);
    expect(container.querySelector(`.${styles.lnBar}`)?.getAttribute("aria-hidden")).toBe("true");
    expect(rows.map((r) => r.querySelector(`.${styles.srOnly}`)?.textContent)).toEqual([
      "Kouhai:",
      "Me:",
      "Me:",
    ]);
    // A named sender is the chapter's text; the generic "Me" is interface text.
    expect(rows.map((r) => r.querySelector(`.${styles.srOnly}`)?.getAttribute("lang") ?? null)).toEqual([
      null,
      "en",
      "en",
    ]);
  });

  it("draws aligned panel lines on their own rows, and plain panels as one text flow", () => {
    const blocks: Block[] = [
      {
        t: "panel",
        bg: "#ffffff",
        lines: [
          [{ k: "t", text: "#tag" }],
          { align: "center", c: [{ k: "t", text: "Message" }] },
          { align: "right", c: [{ k: "t", text: "Radio name" }] },
        ],
      },
      { t: "panel", bg: "#ffffff", lines: [[{ k: "t", text: "a" }], [{ k: "t", text: "b" }]] },
    ];
    const { container } = render(<Blocks blocks={blocks} lang="en" />);
    const [aligned, plain] = [...container.querySelectorAll(`.${styles.panel}`)];
    expect(aligned?.querySelector(`.${styles.alCenter}`)?.textContent).toBe("Message");
    expect(aligned?.querySelector(`.${styles.alRight}`)?.textContent).toBe("Radio name");
    expect(plain?.querySelectorAll("br")).toHaveLength(1);
  });
});
