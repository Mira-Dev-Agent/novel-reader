/**
 * Draws the app icon, a closed book with a bookmark tab on a green background, and writes it to `public/icons/`:
 * - `icon.svg`, `icon-192.png`, `icon-512.png`: the regular icon, a rounded square on a transparent background;
 * - `maskable-192.png`, `maskable-512.png`: a full-bleed square for Android's adaptive icons, which crop it to
 *   their own shape. The motif stays inside the central safe circle (80% of the width) that every mask keeps;
 *   the script checks this and fails otherwise.
 *
 * The design is defined once as SVG path data on a 1024×1024 canvas (`PATHS`), and `icon.svg` uses those paths
 * directly. For the PNGs the paths are parsed, their quadratic curves flattened into short straight segments,
 * scaled to a 512×512 drawing canvas and rasterised here (filled polygons, 4×4 supersampling for smooth edges),
 * then encoded with node:zlib, so no image library is needed.
 *
 * Run with `node scripts/make-icons.ts` after changing the drawing; the output is committed.
 */
import { deflateSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const OUT = path.resolve(import.meta.dirname, "..", "public", "icons");
/** Coordinate space of the path data in `PATHS`. */
const SOURCE = 1024;
/** Drawing size; the rasteriser works on a 512×512 canvas scaled down from `SOURCE`. */
const CANVAS = 512;
/** Corner radius of the regular icon's rounded square, on the drawing canvas. */
const RADIUS = 112;
/** Straight segments per quadratic curve; at 512 px each one spans about a pixel or less. */
const CURVE_STEPS = 32;

type Point = readonly [number, number];
interface Shape {
  color: string;
  points: readonly Point[];
  /** Bounding box [minX, minY, maxX, maxY], so the rasteriser skips the polygon test for samples outside it. */
  box: readonly [number, number, number, number];
}

const BACKGROUND = "#244638";

/** The design's paths in drawing order, using only the absolute commands M, L, H, V, Q and Z. */
const PATHS: readonly { color: string; d: string }[] = [
  // The book: spine, cover and page block, as three separate subpaths.
  {
    color: "#f3ead8",
    d:
      "M 342,290 H 350 V 658 Q 307,665 298,701 V 344 Q 298,301 342,290 Z " +
      "M 377,288 H 680 Q 726,288 726,334 V 648 H 377 Z " +
      "M 373,678 H 726 Q 705,713 724,746 H 373 Q 338,746 338,712 Q 338,678 373,678 Z",
  },
  // The bookmark tab hanging from the cover's top edge, drawn over the cover.
  {
    color: "#b5573b",
    d: "M 550,288 H 667 V 488 Q 667,500 657,493 L 609,453 L 560,493 Q 550,501 550,488 Z",
  },
];

/**
 * Converts SVG path data into one polygon per subpath, in drawing-canvas coordinates. Each quadratic curve is
 * replaced by `CURVE_STEPS` points along it. The subpaths within each path here don't overlap, so filling each
 * one on its own gives the same result as the SVG's nonzero fill rule.
 */
function polygons(d: string): Point[][] {
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+/g) ?? [];
  const result: Point[][] = [];
  let current: Point[] = [];
  let x = 0;
  let y = 0;
  let at = 0;
  const num = (): number => Number(tokens[at++]);
  while (at < tokens.length) {
    const command = tokens[at++];
    switch (command) {
      case "M":
        if (current.length) result.push(current);
        x = num();
        y = num();
        current = [[x, y]];
        break;
      case "L":
        x = num();
        y = num();
        current.push([x, y]);
        break;
      case "H":
        x = num();
        current.push([x, y]);
        break;
      case "V":
        y = num();
        current.push([x, y]);
        break;
      case "Q": {
        const cx = num();
        const cy = num();
        const ex = num();
        const ey = num();
        for (let step = 1; step <= CURVE_STEPS; step++) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          current.push([u * u * x + 2 * u * t * cx + t * t * ex, u * u * y + 2 * u * t * cy + t * t * ey]);
        }
        x = ex;
        y = ey;
        break;
      }
      case "Z":
        // The polygon closes implicitly; the pen returns to the subpath's start.
        if (current[0]) [x, y] = current[0];
        break;
      default:
        throw new Error(`Unsupported path command ${String(command)}`);
    }
  }
  if (current.length) result.push(current);
  const scale = CANVAS / SOURCE;
  return result.map((points) => points.map(([px, py]): Point => [px * scale, py * scale]));
}

const SHAPES: readonly Shape[] = PATHS.flatMap(({ color, d }) =>
  polygons(d).map((points): Shape => {
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    return { color, points, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
  }),
);

// Adaptive icon masks may crop anything outside the central circle of 80% of the width, so every point of the
// motif must lie within it for the maskable icons to show it whole.
for (const shape of SHAPES) {
  for (const [px, py] of shape.points) {
    if (Math.hypot(px - CANVAS / 2, py - CANVAS / 2) > CANVAS * 0.4)
      throw new Error(`Point ${String(px)},${String(py)} lies outside the maskable safe zone`);
  }
}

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
  const background = hex(BACKGROUND);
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
            const [minX, minY, maxX, maxY] = shape.box;
            if (x < minX || x > maxX || y < minY || y > maxY) return;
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

/** The regular icon as a vector: the source paths on a rounded square, in the source's own coordinates. */
function svg(): string {
  const radius = (RADIUS * SOURCE) / CANVAS;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(SOURCE)} ${String(SOURCE)}">`,
    `  <rect width="${String(SOURCE)}" height="${String(SOURCE)}" rx="${String(radius)}" fill="${BACKGROUND}"/>`,
    ...PATHS.map(({ color, d }) => `  <path fill="${color}" d="${d}"/>`),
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
