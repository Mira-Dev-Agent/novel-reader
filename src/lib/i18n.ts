/**
 * Interface text in English and Japanese. The interface follows the reading language, so switching
 * between EN and 日本語 also switches these strings.
 */
import type { ChapterEntry, Lang, Part } from "@/shared/schema.ts";

/** The app's name, the same in both interface languages; index.html carries it for the first paint. */
export const APP_NAME = "Arc's Library";

const en = {
  library: "Library",
  librarySub: "Novels in translation",
  searchLibrary: "Search titles and taglines",
  matches: (n: number) => (n === 1 ? "1 novel matches" : `${String(n)} novels match`),
  noMatches: "No novels match the search.",
  contents: "Contents",
  contentsPage: "Contents page",
  tableOfContents: "Table of Contents",
  chapters: "Chapters",
  synopsis: "Synopsis",
  volumes: "Volumes",
  sources: "Original sources",
  webSources: "Web novel · posted by the author",
  print: (label: string) => `Light novel · ${label}`,
  textSource: "Text source",
  fullSynopsis: "Full synopsis",
  showLess: "Show less",
  startReading: "Start reading",
  continueAt: (label: string) => `Continue · ${label}`,
  translated: (done: number, total: number) => `${String(done)} of ${String(total)} translated`,
  currentCover: "Current cover",
  useAsCover: "Use as cover",
  coverCredit: (volume: string, illustrator: string, publisher: string) =>
    `Cover: ${volume}, illus. ${illustrator} (${publisher})`,
  previous: "Previous",
  next: "Next",
  notTranslated: "This chapter hasn't been translated yet.",
  readInOther: "日本語で読む",
  liveChat: "Live chat",
  foreword: "Author's foreword",
  afterword: "Author's afterword",
  tlNotes: "Translator's notes",
  tlNoteLabel: (n: number) => `Translator's note ${String(n)}`,
  backToText: "Back to text",
  settings: "Reading settings",
  theme: "Theme",
  themes: { system: "Auto", light: "Light", sepia: "Sepia", dark: "Dark" },
  typeface: "Typeface",
  fonts: { serif: "Serif", sans: "Sans" },
  textSize: "Text size",
  lineSpacing: "Line spacing",
  menu: "Menu",
  closeMenu: "Close menu",
  viewCover: (title: string) => `View cover: ${title}`,
  closeImage: "Close image",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  imageError: "Couldn't load the image.",
  home: "Home",
  libraryUnavailable: "Couldn't load the library.",
  siteLinks: "Site",
  language: "Language",
  languageToggle: "Language: English, switch to Japanese",
  loading: "Loading…",
  loadError: "Couldn't load this page. Check the connection and try again.",
  retry: "Try again",
  newerFormat: "This content needs a newer version of the reader. Reload the page to update.",
  notFound: "This chapter isn't in the novel's contents.",
  edit: "Edit",
  done: "Done",
  selectAll: "Select",
  selectMenu: { all: "All", none: "None", read: "Read", unread: "Unread", upToLatest: "Up to latest read" },
  selected: (n: number) => `${String(n)} selected`,
  markRead: "Mark as read",
  markUnread: "Mark as unread",
  readTick: "Read",
  syncFailed: "Couldn't save the read marks. The selection is kept; try again.",
  version: (v: string) => `Version ${v}`,
};

export type Strings = typeof en;

const ja: Strings = {
  library: "ライブラリ",
  librarySub: "翻訳中の小説",
  searchLibrary: "タイトルや紹介文で検索",
  matches: (n: number) => `${String(n)}作品が一致`,
  noMatches: "一致する小説はありません。",
  contents: "目次",
  contentsPage: "目次ページ",
  tableOfContents: "目次",
  chapters: "目次",
  synopsis: "あらすじ",
  volumes: "書籍",
  sources: "原作",
  webSources: "Web小説（作者による掲載）",
  print: (label: string) => `書籍版 · ${label}`,
  textSource: "本文の出典",
  fullSynopsis: "あらすじを読む",
  showLess: "閉じる",
  startReading: "読み始める",
  continueAt: (label: string) => `続きから · ${label}`,
  translated: (done: number, total: number) => `${String(total)}話中${String(done)}話翻訳済み`,
  currentCover: "表紙に使用中",
  useAsCover: "表紙にする",
  coverCredit: (volume: string, illustrator: string, publisher: string) =>
    `表紙：${volume}（イラスト：${illustrator}／${publisher}）`,
  previous: "前の話",
  next: "次の話",
  notTranslated: "この話の原文はまだ保存されていません。",
  readInOther: "Read in English",
  liveChat: "チャット",
  foreword: "前書き",
  afterword: "後書き",
  tlNotes: "訳注",
  tlNoteLabel: (n: number) => `訳注${String(n)}`,
  backToText: "本文に戻る",
  settings: "表示設定",
  theme: "テーマ",
  themes: { system: "自動", light: "ライト", sepia: "セピア", dark: "ダーク" },
  typeface: "書体",
  fonts: { serif: "明朝", sans: "ゴシック" },
  textSize: "文字サイズ",
  lineSpacing: "行間",
  menu: "メニュー",
  closeMenu: "メニューを閉じる",
  viewCover: (title: string) => `表紙を拡大：${title}`,
  closeImage: "画像を閉じる",
  zoomIn: "拡大",
  zoomOut: "縮小",
  imageError: "画像を読み込めませんでした。",
  home: "ホーム",
  libraryUnavailable: "ライブラリを読み込めませんでした。",
  siteLinks: "サイト",
  language: "言語",
  languageToggle: "言語：日本語、英語に切り替え",
  loading: "読み込み中…",
  loadError: "読み込めませんでした。接続を確認してもう一度お試しください。",
  retry: "再試行",
  newerFormat: "このコンテンツには新しいバージョンのリーダーが必要です。ページを再読み込みしてください。",
  notFound: "この話は目次にありません。",
  edit: "編集",
  done: "完了",
  selectAll: "選択",
  selectMenu: { all: "すべて", none: "選択解除", read: "既読", unread: "未読", upToLatest: "最新の既読まで" },
  selected: (n: number) => `${String(n)}件選択`,
  markRead: "既読にする",
  markUnread: "未読にする",
  readTick: "既読",
  syncFailed: "既読の保存に失敗しました。選択はそのままです。もう一度お試しください。",
  version: (v: string) => `バージョン ${v}`,
};

export const strings = (lang: Lang): Strings => (lang === "ja" ? ja : en);

/**
 * Number shown before a chapter in lists: the author's number, or a dash for unnumbered entries such as
 * a prologue or interlude, whose titles already say what they are.
 */
export function chapterNumber(entry: ChapterEntry, lang: Lang): string {
  if (entry.no) return lang === "ja" ? `${entry.no}話` : entry.no;
  return "–";
}

/** Chapter title in the reading language, falling back to the Japanese title. */
export function chapterTitle(entry: ChapterEntry, lang: Lang): string {
  return lang === "en" ? (entry.title.en ?? entry.title.ja) : entry.title.ja;
}

/** A part heading in the reading language, falling back to the Japanese title. */
export function partTitle(part: Part, lang: Lang): string {
  return lang === "en" ? (part.title.en ?? part.title.ja) : part.title.ja;
}

/** Whether `partTitle` gives the Japanese title, so the heading can be marked `lang="ja"`. */
export function partIsJa(part: Part, lang: Lang): boolean {
  return lang === "ja" || part.title.en === undefined;
}

/** Full chapter label, e.g. "Chapter 7: A Title" or "7話　題名". */
export function chapterLabel(entry: ChapterEntry, lang: Lang): string {
  const title = chapterTitle(entry, lang);
  if (!entry.no) return title;
  return lang === "ja" ? `${entry.no}話　${title}` : `Chapter ${entry.no}: ${title}`;
}
