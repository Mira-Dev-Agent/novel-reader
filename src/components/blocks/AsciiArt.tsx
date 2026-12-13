import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import styles from "@/src/components/blocks/blocks.module.css";

/**
 * Smallest scale the art is shrunk to. Below it the glyphs stop being readable, so the art keeps this size
 * and its box scrolls sideways instead.
 */
export const MIN_ART_SCALE = 0.45;

/**
 * The scale that fits art of `natural` width (measured at scale 1) into `available` width: never above 1,
 * never below `MIN_ART_SCALE`. Widths of 0 (nothing measured yet, or no layout as in tests) leave it at 1.
 */
export function fitScale(natural: number, available: number): number {
  if (natural <= 0 || available <= 0) return 1;
  return Math.min(1, Math.max(MIN_ART_SCALE, available / natural));
}

/**
 * ASCII art, drawn line by line exactly as written in a font with the character widths the art is drawn
 * for, and scaled down so its widest line fits the column without wrapping.
 *
 * The art's width follows its font size linearly, so it is measured once at the current scale and divided
 * back to scale 1. The observer watches the outer box, whose width comes from the column and not from the
 * art inside it, so changing the scale never triggers another measurement. It measures again once the font
 * has loaded, since the fallback font's widths differ.
 */
export function AsciiArt({ lines }: { lines: readonly string[] }) {
  const box = useRef<HTMLDivElement>(null);
  const art = useRef<HTMLPreElement>(null);
  const [scale, setScale] = useState(1);
  const scaleRef = useRef(1);

  useLayoutEffect(() => {
    const boxEl = box.current;
    const artEl = art.current;
    if (!boxEl || !artEl) return;
    let live = true;
    const fit = () => {
      if (!live) return;
      const natural = artEl.scrollWidth / scaleRef.current;
      const next = fitScale(natural, boxEl.clientWidth);
      if (Math.abs(next - scaleRef.current) > 0.001) {
        scaleRef.current = next;
        setScale(next);
      }
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(boxEl);
    // jsdom and some embedded browsers have no font loading API.
    const fonts = (document as { fonts?: FontFaceSet }).fonts;
    void fonts?.ready.then(fit);
    return () => {
      live = false;
      observer?.disconnect();
    };
  }, [lines]);

  return (
    <div className={styles.aa} ref={box}>
      {/* The scale is a custom property so the stylesheet keeps the base size and the font settings. */}
      <pre ref={art} style={{ "--aa-scale": String(scale) } as CSSProperties}>
        {lines.join("\n")}
      </pre>
    </div>
  );
}
