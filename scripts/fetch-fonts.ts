/**
 * Downloads the app's web fonts and their licences into `src/assets/fonts/` and writes `src/styles/fonts.css`,
 * so the fonts are served from the app's own origin (and precached by the service worker for offline use)
 * instead of being loaded from a font CDN.
 *
 * Run with `node scripts/fetch-fonts.ts` after changing FAMILIES; the output is committed.
 *
 * The font CSS is requested with a current Chrome user agent, which makes the CDN answer with WOFF2 files split
 * by `unicode-range`, so a browser only downloads the slices whose characters a page uses. Variable fonts reuse
 * one file for several weights; those faces are merged into one rule with a weight range. Only the Latin slices
 * and, for the Japanese and Simplified Chinese families, the numbered CJK slices are kept: the app shows
 * English, Japanese and Chinese text, and any other script falls back to the system fonts. Each family's folder is
 * replaced; other folders in `src/assets/fonts/` (fonts added by hand) are left alone.
 *
 * Every family is under the SIL Open Font License 1.1, which allows redistribution with the licence attached;
 * each family's OFL.txt is saved next to its files.
 */
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const FONT_DIR = path.join(ROOT, "src", "assets", "fonts");
const CSS_FILE = path.join(ROOT, "src", "styles", "fonts.css");

/** Families with their CSS API axis spec and the folder of their licence in the google/fonts repository. */
const FAMILIES = [
  {
    family: "Literata",
    spec: "Literata:ital,opsz,wght@0,7..72,400;0,7..72,600;1,7..72,400",
    ofl: "literata",
  },
  { family: "Inter", spec: "Inter:wght@400;500;600", ofl: "inter" },
  { family: "Noto Serif JP", spec: "Noto+Serif+JP:wght@400;600", ofl: "notoserifjp" },
  { family: "Noto Sans JP", spec: "Noto+Sans+JP:wght@400;500", ofl: "notosansjp" },
  { family: "Noto Serif SC", spec: "Noto+Serif+SC:wght@400;600", ofl: "notoserifsc" },
  { family: "Noto Sans SC", spec: "Noto+Sans+SC:wght@400;500", ofl: "notosanssc" },
] as const;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

interface Face {
  subset: string;
  family: string;
  style: string;
  weight: number;
  url: string;
  range: string;
}

async function fetchOk(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url}: HTTP ${String(response.status)}`);
  return response;
}

/**
 * Parses the CDN's CSS. A comment before each `@font-face` rule names its subset ("latin", "[12]"); where it's
 * missing, the numbered CJK slice is read from the file name, which ends in `.<n>.woff2`.
 */
function parseFaces(css: string): Face[] {
  const faces: Face[] = [];
  const rule = /(?:\/\*\s*([^*]+?)\s*\*\/\s*)?@font-face\s*{([^}]*)}/g;
  for (const match of css.matchAll(rule)) {
    const body = match[2] ?? "";
    const prop = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(body)?.[1]?.trim() ?? "";
    const url = /url\((https:\/\/fonts\.gstatic\.com\/[^)]+\.woff2)\)/.exec(body)?.[1];
    if (!url) throw new Error(`no WOFF2 source in ${match[0].slice(0, 400)}`);
    const slice = /\.(\d+)\.woff2$/.exec(url)?.[1];
    faces.push({
      subset: match[1] ?? (slice === undefined ? "" : `[${slice}]`),
      family: prop("font-family").replace(/'/g, ""),
      style: prop("font-style"),
      weight: Number(prop("font-weight")),
      url,
      range: prop("unicode-range"),
    });
  }
  return faces;
}

const keepSubset = (subset: string, cjk: boolean) =>
  subset === "latin" || subset === "latin-ext" || (cjk && /^\[\d+\]$/.test(subset));

const folderOf = (family: string) => family.toLowerCase().replace(/\s+/g, "-");

async function main(): Promise<void> {
  const rules: string[] = [];
  let files = 0;
  let bytes = 0;
  for (const { family, spec, ofl } of FAMILIES) {
    const folder = folderOf(family);
    await rm(path.join(FONT_DIR, folder), { recursive: true, force: true });
    await mkdir(path.join(FONT_DIR, folder), { recursive: true });
    const css = await (
      await fetchOk(`https://fonts.googleapis.com/css2?family=${spec}&display=swap`, {
        headers: { "user-agent": USER_AGENT },
      })
    ).text();
    const cjk = family.endsWith(" JP") || family.endsWith(" SC");
    // Faces sharing one file (a variable font at several weights) become one rule with a weight range.
    const merged = new Map<string, Face & { min: number; max: number }>();
    for (const face of parseFaces(css)) {
      if (face.family !== family || !keepSubset(face.subset, cjk)) continue;
      const key = `${face.style}|${face.url}`;
      const seen = merged.get(key);
      if (seen) {
        seen.min = Math.min(seen.min, face.weight);
        seen.max = Math.max(seen.max, face.weight);
      } else merged.set(key, { ...face, min: face.weight, max: face.weight });
    }
    for (const face of merged.values()) {
      const data = new Uint8Array(await (await fetchOk(face.url)).arrayBuffer());
      // The subset name ("latin", "[12]") and style name the file; a short content hash keeps names unique
      // when two weights of a static font share a subset.
      const subset = face.subset.replace(/[[\]]/g, "");
      const hash = createHash("sha256").update(data).digest("hex").slice(0, 8);
      const name = `${face.style}-${subset}-${hash}.woff2`;
      await writeFile(path.join(FONT_DIR, folder, name), data);
      files += 1;
      bytes += data.length;
      const weight = face.min === face.max ? String(face.min) : `${String(face.min)} ${String(face.max)}`;
      rules.push(
        [
          `/* ${family} ${face.style} ${weight}, ${face.subset} */`,
          "@font-face {",
          `  font-family: "${family}";`,
          `  font-style: ${face.style};`,
          `  font-weight: ${weight};`,
          "  font-display: swap;",
          `  src: url("../assets/fonts/${folder}/${name}") format("woff2");`,
          `  unicode-range: ${face.range};`,
          "}",
        ].join("\n"),
      );
    }
    const licence = await (
      await fetchOk(`https://raw.githubusercontent.com/google/fonts/main/ofl/${ofl}/OFL.txt`)
    ).text();
    await writeFile(path.join(FONT_DIR, folder, "OFL.txt"), licence.replace(/\r\n/g, "\n"));
  }
  const header = [
    "/* Self-hosted web fonts, generated by scripts/fetch-fonts.ts; don't edit by hand.",
    "   Each family is under the SIL Open Font License 1.1; see OFL.txt in its folder under src/assets/fonts. */",
  ].join("\n");
  await writeFile(CSS_FILE, `${header}\n${rules.join("\n")}\n`);
  console.log(`Saved ${String(files)} font files (${(bytes / 1024 / 1024).toFixed(1)} MB).`);
}

await main();
