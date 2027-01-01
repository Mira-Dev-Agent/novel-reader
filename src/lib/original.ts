/**
 * The language of a novel's original text and how the reader shows it.
 *
 * Every novel keeps its original text in the `ja` reading slot (see `LANGS` in shared/schema.ts), whatever its
 * language; `original` on the manifest and library entry names the actual language. This module turns that into:
 * - the BCP 47 tag for `lang` attributes on original text;
 * - the labels that name the original (the language switch, the romanisation tag, the "read the original" link);
 * - the chapter number style of the original (`7話`, `第7章`);
 * - the interface language, which only has English and Japanese strings: a novel whose original isn't Japanese
 *   shows the English interface on its pages even while its original is being read.
 */
import { ORIGINALS, type Lang, type Original } from "@/shared/schema.ts";

export interface OriginalInfo {
  /** BCP 47 tag for the original text. */
  tag: Original;
  /** Short name of the language in itself, for the language switch and tags. */
  name: string;
  /** Tag shown before the romanised title. */
  romanisation: string;
  /** Link text that switches from the English translation to the original, in the original language. */
  readIn: string;
  /** A chapter number in the original's style. */
  number: (no: string) => string;
}

const INFO: Readonly<Record<Original, OriginalInfo>> = {
  ja: {
    tag: "ja",
    name: "日本語",
    romanisation: "Rōmaji",
    readIn: "日本語で読む",
    number: (no) => `${no}話`,
  },
  "zh-Hans": {
    tag: "zh-Hans",
    name: "中文",
    romanisation: "Pinyin",
    readIn: "阅读中文原文",
    number: (no) => `第${no}章`,
  },
};

/**
 * The original language of a novel, from its manifest or library entry. A value this build doesn't know counts
 * as Japanese, the default, since the interface, fonts and labels are only defined for known languages.
 */
export const originalTag = (novel: { original?: Original | undefined } | undefined): Original => {
  const value: unknown = novel?.original;
  return (ORIGINALS as readonly unknown[]).includes(value) ? (value as Original) : ORIGINALS[0];
};

/** How to show a novel's original language. */
export const originalOf = (novel: { original?: Original | undefined } | undefined): OriginalInfo =>
  INFO[originalTag(novel)];

/**
 * The interface language for a reading slot. The interface has English and Japanese strings only, so with an
 * original in any other language the `ja` slot (the original text) keeps the English interface.
 */
export const interfaceLang = (slot: Lang, original: Original): Lang =>
  slot === "ja" && original !== "ja" ? "en" : slot;

/** The BCP 47 tag of text shown in a reading slot. */
export const slotTag = (slot: Lang, original: Original): string => (slot === "ja" ? original : "en");
