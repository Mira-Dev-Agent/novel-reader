/**
 * Draws the app icon (an open book on the theme's accent colour) and writes it to `public/icons/`:
 * - `icon.svg`, `icon-192.png`, `icon-512.png`: the regular icon, a rounded square on a transparent background;
 * - `maskable-192.png`, `maskable-512.png`: a full-bleed square for Android's adaptive icons, which crop it to
 *   their own shape. The book stays inside the central safe circle (80% of the width) that every mask keeps.
 *
 * Run with `node scripts/make-icons.ts` after changing the drawing; the output is committed. The PNGs are
 * rasterised here (filled polygons, 4×4 supersampling for smooth edges) and encoded with node:zlib, so no
 * image library is needed.
 */
import { deflateSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const OUT = path.resolve(import.meta.dirname, "..", "public", "icons");
/** Drawing size; every coordinate below is on a 512×512 canvas. */
const CANVAS = 512;
/** Corner radius of the regular icon's rounded square. */
const RADIUS = 112;

type Point = readonly [number, number];
interface Shape {
  color: string;
  points: readonly Point[];
}

// Colours from the light theme tokens: --accent, a darker accent for the book's cover, --bg for the pages and
// a mix of the two for the lines of text.
const ACCENT = "#b5573b";
const COVER = "#8a3f29";
const PAGE = "#faf8f4";
const INK = "#e3b7a7";

/** A line of text on a page: a thin band following the page's top edge slope. */
function line(x0: number, x1: number, y0: number, slope: number): Point[] {
  const thickness = 9;
  return [
    [x0, y0],
    [x1, y0 + (x1 - x0) * slope],
    [x1, y0 + (x1 - x0) * slope + thickness],
    [x0, y0 + thickness],
  ];
}

/** Slope of the left page's top edge; the right page mirrors it. */
const leftSlope = 22 / 148;
const SHAPES: readonly Shape[] = [
  // The cover, showing below and beside the pages.
  {
    color: COVER,
    points: [
      [84, 180],
      [256, 206],
      [428, 180],
      [428, 350],
      [256, 378],
      [84, 350],
    ],
  },
  {
    color: PAGE,
    points: [
      [98, 166],
      [246, 188],
      [246, 356],
      [98, 334],
    ],
  },
  {
    color: PAGE,
    points: [
      [266, 188],
      [414, 166],
      [414, 334],
      [266, 356],
    ],
  },
  ...[0, 1, 2, 3].map((n) => ({ color: INK, points: line(120, 224, 204 + n * 34, leftSlope) })),
  // The right page's lines rise to the right, mirroring the left page's.
  ...[0, 1, 2, 3].map((n) => ({ color: INK, points: line(288, 392, 220 + n * 34, -leftSlope) })),
];

function hex(color: string): [number, number, number] {
  const value = Number.parseInt(color.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** Even-odd point-in-polygon test. */
function inside(x: number, y: number, points: readonly Point[]): boolean {
  let hit = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i] as Point;
    const [xj, yj] = points[j] as Point;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function inRoundedSquare(x: number, y: number): boolean {
  const cx = Math.min(Math.max(x, RADIUS), CANVAS - RADIUS);
  const cy = Math.min(Math.max(y, RADIUS), CANVAS - RADIUS);
  return (x - cx) ** 2 + (y - cy) ** 2 <= RADIUS ** 2;
}

/** RGBA pixels of the icon at `size`×`size`; `rounded` cuts the background to the rounded square. */
function render(size: number, rounded: boolean): Uint8Array {
  const pixels = new Uint8Array(size * size * 4);
  const samples = 4;
  const scale = CANVAS / size;
  const background = hex(ACCENT);
  const colors = SHAPES.map((shape) => hex(shape.color));
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) / samples) * scale;
          const y = (py + (sy + 0.5) / samples) * scale;
          if (rounded && !inRoundedSquare(x, y)) continue;
          // Later shapes are drawn over earlier ones.
          let color = background;
          SHAPES.forEach((shape, index) => {
            if (inside(x, y, shape.points)) color = colors[index] ?? color;
          });
          r += color[0];
          g += color[1];
          b += color[2];
          a += 1;
        }
      }
      const offset = (py * size + px) * 4;
      // Colour is averaged over the covered samples only, so edge pixels keep their colour and fade by alpha.
      if (a) {
        pixels[offset] = Math.round(r / a);
        pixels[offset + 1] = Math.round(g / a);
        pixels[offset + 2] = Math.round(b / a);
      }
      pixels[offset + 3] = Math.round((255 * a) / samples ** 2);
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 255] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An 8-bit RGBA PNG; each row is stored unfiltered. */
function png(size: number, pixels: Uint8Array): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = new Uint8Array(size * (size * 4 + 1));
  for (let y = 0; y < size; y++)
    raw.set(pixels.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function svg(): string {
  const shapes = SHAPES.map(
    (shape) =>
      `  <polygon fill="${shape.color}" points="${shape.points.map((p) => p.join(",")).join(" ")}"/>`,
  );
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(CANVAS)} ${String(CANVAS)}">`,
    `  <rect width="${String(CANVAS)}" height="${String(CANVAS)}" rx="${String(RADIUS)}" fill="${ACCENT}"/>`,
    ...shapes,
    "</svg>",
    "",
  ].join("\n");
}

await mkdir(OUT, { recursive: true });
await writeFile(path.join(OUT, "icon.svg"), svg());
for (const size of [192, 512]) {
  await writeFile(path.join(OUT, `icon-${String(size)}.png`), png(size, render(size, true)));
  await writeFile(path.join(OUT, `maskable-${String(size)}.png`), png(size, render(size, false)));
}
console.log("Wrote the icons to public/icons.");
