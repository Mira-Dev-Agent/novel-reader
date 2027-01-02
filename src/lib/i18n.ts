/**
 * Interface text in English and Japanese. The interface follows the reading language, so switching between EN
 * and 日本語 also switches these strings; on the pages of a novel whose original isn’t Japanese it stays English
 * (see `interfaceLang` in src/lib/original.ts).
 */
import type { ChapterEntry, Lang, Original, Part } from "@/shared/schema.ts";
import { originalOf } from "@/src/lib/original.ts";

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
  originalMissing: "The original text of this chapter isn't available.",
  liveChat: "Live chat",
  lineFrom: (name: string | undefined) => (name ? `${name}:` : "Them:"),
  lineMine: "Me:",
  foreword: "Author's foreword",
  afterword: "Author's afterword",
  tlNotes: "Translator's notes",
  tlNoteLabel: (n: number) => `Translator's note ${String(n)}`,
  footnote: (n: number) => `Footnote ${String(n)}`,
  goToFootnote: "Go to footnote",
  backToText: "Back to text",
  backToTop: "Back to top",
  settings: "Reading settings",
  diagnostics: "Diagnostics",
  copyLog: "Copy full log",
  copyDiagnostics: "Copy diagnostics",
  logAll: "All",
  logProblems: "Errors & warnings",
  logStats: (count: number, size: string) => String(count) + " entries · " + size + " · Newest first",
  downloadFinished: (count: number) =>
    "Downloaded " + String(count) + (count === 1 ? " chapter" : " chapters"),
  downloadStopped: "Download stopped. Copy diagnostics to check what happened.",
  clearLog: "Clear log",
  logCopied: "Log copied.",
  copySelection: "Use Copy on the selected text.",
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
  languageNames: { en: "English", ja: "Japanese", "zh-Hans": "Chinese" } as Record<Lang | Original, string>,
  languageToggle: (current: string, other: string) => `Language: ${current}, switch to ${other}`,
  loading: "Loading…",
  loadError: "Couldn't load this page. Check the connection and try again.",
  cantShow: "This part couldn't be shown.",
  retry: "Try again",
  newerFormat: "This content needs a newer version of the reader. Reload the page to update.",
  notFound: "This chapter isn't in the novel's contents.",
  gap: (from: number, to: number) =>
    from === to
      ? `Chapter ${String(from)} isn't available`
      : `Chapters ${String(from)}–${String(to)} aren't available`,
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
  updateReady: "A new version of the app is ready.",
  reload: "Reload",
  offlineNotice: "You're offline. Downloaded chapters can still be read.",
  sessionNotice: "Your sign-in has expired. Downloaded chapters can still be read.",
  denied: "This account doesn't have access to the reader, so nothing can be shown, downloads included.",
  useAnotherAccount: "Use another account",
  checkingAccess: "Checking…",
  signInAgain: "Sign in again",
  menuSignedOut: "Menu, sign-in expired",
  notDownloaded: "This isn't downloaded, and the app is offline. Connect to the internet to read it.",
  sessionExpired: "Your sign-in has expired, and this isn't downloaded. Sign in again to read it.",
  offlineNoticeWeb: "You're offline.",
  sessionNoticeWeb: "Your sign-in has expired.",
  deniedWeb: "This account doesn't have access to the reader, so nothing can be shown.",
  offlineError: "You're offline. Connect to the internet to read this.",
  sessionExpiredWeb: "Your sign-in has expired. Sign in again to read this.",
  downloads: "Downloads",
  download: "Download",
  downloadChapter: (label: string) => `Download ${label}`,
  downloadingChapter: (label: string) => `Downloading ${label}`,
  downloadedChapter: (label: string) => `${label}: downloaded`,
  updateChapter: (label: string) => `${label} was updated. Download the new version`,
  deleteDownload: "Delete download",
  updateDownload: "Download the new version",
  cancelDownload: "Cancel download",
  partDownloads: (title: string) => `Downloads: ${title}`,
  partCount: (done: number, total: number) => `${String(done)}/${String(total)} downloaded`,
  downloadRest: (n: number) => (n === 1 ? "Download 1 chapter" : `Download ${String(n)} chapters`),
  deleteSome: (n: number) => (n === 1 ? "Delete 1 download" : `Delete ${String(n)} downloads`),
  stopAndDelete: (n: number) =>
    n === 1 ? "Stop and delete 1 download" : `Stop and delete ${String(n)} downloads`,
  novelDownloads: "Download options",
  downloadAll: (n: number) => `Download all (${String(n)})`,
  downloadUnread: (n: number) => `Download unread (${String(n)})`,
  deleteAllDownloads: "Delete all downloads",
  storedSize: (size: string) => `Stored on this device: ${size}`,
  downloading: (done: number, total: number) => `Downloading ${String(done)} of ${String(total)}…`,
  downloadErrors: {
    quota: "Storage is full. Delete some downloads, then try again.",
    offline: "The download stopped because the app is offline. Try again to fetch the rest.",
    session: "The download stopped because your sign-in has expired.",
    denied: "The download stopped because this account doesn't have access.",
    storage:
      "The download stopped because this browser's storage can't be opened (for example, in a private window).",
    failed: "Some chapters couldn't be downloaded. Try again to fetch them.",
  },
  dismiss: "Dismiss",
  updatedBanner: (n: number) =>
    n === 1 ? "1 downloaded chapter was updated." : `${String(n)} downloaded chapters were updated.`,
  update: "Update",
  newChaptersBanner: (n: number) =>
    n === 1 ? "1 new chapter in parts you downloaded." : `${String(n)} new chapters in parts you downloaded.`,
  orphansBanner: (n: number) =>
    n === 1
      ? "1 downloaded chapter file is no longer in the contents."
      : `${String(n)} downloaded chapter files are no longer in the contents.`,
  remove: "Remove",
  downloadsSub: "Novels saved on this device for reading offline.",
  storageUsed: (used: string, quota: string) => `This app uses ${used} of the ${quota} the browser allows.`,
  noDownloads: "Nothing is downloaded yet. Open a novel and use the download buttons in its chapter list.",
  novelDownloadSummary: (chapters: number, size: string) =>
    `${String(chapters)} ${chapters === 1 ? "chapter" : "chapters"} · ${size}`,
  deleteNovelDownloads: (title: string) => `Delete the downloads of ${title}`,
  confirmDeleteNovel: (title: string) => `Delete all downloaded chapters of ${title}?`,
  delete: "Delete",
  clearUnusedCovers: "Clear unused covers",
  clearUnusedCoversNote: "Removes saved covers of novels with no chapters downloaded.",
  siteDataNote:
    "Downloads are kept in this browser's storage for this site, not in the app. Clearing the browser's data for the site removes them, as does accepting the offer to clear it when uninstalling the app.",
  androidApp: "Android app",
  appVersion: (v: string) => `App version ${v} (Android)`,
  checkForAppUpdate: "Check for app update",
  downloadApp: (v: string) => `Download Arcanum ${v}`,
  appLatestLoading: "Looking up the latest version…",
  appLatestUnavailable: "Couldn't look up the latest version.",
  appUpdatePhases: {
    checking: "Checking for updates…",
    downloading: "Downloading update…",
    verifying: "Verifying downloaded update…",
  },
  appUpdateAvailable: (v: string) => `App update ${v} available`,
  appUpdateTitle: (v: string) => `Arcanum ${v}`,
  appUpdateConfirm: "Download this update? Android will ask you to confirm installation.",
  later: "Later",
  appUpToDate: "The app is up to date.",
  appUpdateSaved: (v: string) =>
    `Arcanum ${v} was downloaded. Open it from the download notification to install it.`,
  appUpdateErrors: {
    session: "The update stopped because your sign-in has expired.",
    denied: "The update stopped because this account doesn't have access.",
    offline: "The update stopped because the app is offline. Try again later.",
    missing: "No app update is published yet.",
    invalid: "The update information is invalid, so nothing was downloaded.",
    mismatch: "The downloaded update didn't match its checksum, so it wasn't saved.",
    failed: "The update couldn't be loaded. Try again later.",
  },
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
  originalMissing: "この話の原文はまだ保存されていません。",
  liveChat: "チャット",
  lineFrom: (name: string | undefined) => (name ? `${name}：` : "相手："),
  lineMine: "自分：",
  foreword: "前書き",
  afterword: "後書き",
  tlNotes: "訳注",
  tlNoteLabel: (n: number) => `訳注${String(n)}`,
  footnote: (n: number) => `脚注${String(n)}`,
  goToFootnote: "脚注へ",
  backToText: "本文に戻る",
  backToTop: "ページの先頭へ",
  settings: "表示設定",
  diagnostics: "診断",
  copyLog: "ログ全体をコピー",
  copyDiagnostics: "診断ログをコピー",
  logAll: "すべて",
  logProblems: "エラーと警告",
  logStats: (count: number, size: string) => String(count) + " 件 · " + size + " · 新しい順",
  downloadFinished: (count: number) => String(count) + "話をダウンロードしました",
  downloadStopped: "ダウンロードが停止しました。診断ログをコピーして原因を確認してください。",
  clearLog: "ログを消去",
  logCopied: "ログをコピーしました。",
  copySelection: "選択したテキストをコピーしてください。",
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
  languageNames: { en: "英語", ja: "日本語", "zh-Hans": "中国語" },
  languageToggle: (current: string, other: string) => `言語：${current}、${other}に切り替え`,
  loading: "読み込み中…",
  loadError: "読み込めませんでした。接続を確認してもう一度お試しください。",
  cantShow: "この部分は表示できませんでした。",
  retry: "再試行",
  newerFormat: "このコンテンツには新しいバージョンのリーダーが必要です。ページを再読み込みしてください。",
  notFound: "この話は目次にありません。",
  gap: (from: number, to: number) =>
    from === to ? `${String(from)}話は未掲載です` : `${String(from)}～${String(to)}話は未掲載です`,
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
  updateReady: "アプリの新しいバージョンがあります。",
  reload: "再読み込み",
  offlineNotice: "オフラインです。ダウンロード済みの話は読めます。",
  sessionNotice: "ログインの有効期限が切れました。ダウンロード済みの話は読めます。",
  denied: "このアカウントにはアクセス権がないため、ダウンロード済みの話も含めて表示できません。",
  useAnotherAccount: "別のアカウントを使う",
  checkingAccess: "確認中…",
  signInAgain: "再ログイン",
  menuSignedOut: "メニュー（ログイン期限切れ）",
  notDownloaded:
    "この話はダウンロードされておらず、オフラインです。読むにはインターネットに接続してください。",
  sessionExpired:
    "ログインの有効期限が切れ、この話はダウンロードされていません。読むには再ログインしてください。",
  offlineNoticeWeb: "オフラインです。",
  sessionNoticeWeb: "ログインの有効期限が切れました。",
  deniedWeb: "このアカウントにはアクセス権がないため、表示できません。",
  offlineError: "オフラインです。読むにはインターネットに接続してください。",
  sessionExpiredWeb: "ログインの有効期限が切れました。読むには再ログインしてください。",
  downloads: "ダウンロード",
  download: "ダウンロード",
  downloadChapter: (label: string) => `${label}をダウンロード`,
  downloadingChapter: (label: string) => `${label}をダウンロード中`,
  downloadedChapter: (label: string) => `${label}：ダウンロード済み`,
  updateChapter: (label: string) => `${label}は更新されました。新しい版をダウンロード`,
  deleteDownload: "ダウンロードを削除",
  updateDownload: "新しい版をダウンロード",
  cancelDownload: "ダウンロードを中止",
  partDownloads: (title: string) => `ダウンロード：${title}`,
  partCount: (done: number, total: number) => `${String(total)}話中${String(done)}話ダウンロード済み`,
  downloadRest: (n: number) => `${String(n)}話をダウンロード`,
  deleteSome: (n: number) => `${String(n)}話のダウンロードを削除`,
  stopAndDelete: (n: number) => `中止して${String(n)}話のダウンロードを削除`,
  novelDownloads: "ダウンロードの操作",
  downloadAll: (n: number) => `すべてダウンロード（${String(n)}）`,
  downloadUnread: (n: number) => `未読をダウンロード（${String(n)}）`,
  deleteAllDownloads: "ダウンロードをすべて削除",
  storedSize: (size: string) => `この端末に保存中：${size}`,
  downloading: (done: number, total: number) => `ダウンロード中 ${String(done)}/${String(total)}…`,
  downloadErrors: {
    quota: "保存容量が足りません。ダウンロードをいくつか削除してから、もう一度お試しください。",
    offline: "オフラインのためダウンロードが止まりました。もう一度試すと残りを取得します。",
    session: "ログインの有効期限が切れたため、ダウンロードが止まりました。",
    denied: "このアカウントにはアクセス権がないため、ダウンロードが止まりました。",
    storage:
      "このブラウザの保存領域を開けないため、ダウンロードが止まりました（プライベートウィンドウなど）。",
    failed: "ダウンロードできなかった話があります。もう一度試すと取得します。",
  },
  dismiss: "閉じる",
  updatedBanner: (n: number) => `ダウンロード済みの${String(n)}話が更新されました。`,
  update: "更新",
  newChaptersBanner: (n: number) => `ダウンロードした部分に新しい話が${String(n)}話あります。`,
  orphansBanner: (n: number) => `目次にない話のファイルが${String(n)}件保存されています。`,
  remove: "削除",
  downloadsSub: "オフラインで読むためにこの端末に保存した小説。",
  storageUsed: (used: string, quota: string) => `このアプリの使用量：${used}（上限 ${quota}）`,
  noDownloads: "まだ何もダウンロードしていません。小説を開き、目次のダウンロードボタンを使ってください。",
  novelDownloadSummary: (chapters: number, size: string) => `${String(chapters)}話 · ${size}`,
  deleteNovelDownloads: (title: string) => `${title}のダウンロードを削除`,
  confirmDeleteNovel: (title: string) => `${title}のダウンロードをすべて削除しますか？`,
  delete: "削除",
  clearUnusedCovers: "使われていない表紙を削除",
  clearUnusedCoversNote: "ダウンロードした話がない小説の保存済み表紙を削除します。",
  siteDataNote:
    "ダウンロードはアプリではなく、このブラウザのサイト用ストレージに保存されます。サイトのデータを消去すると削除されます。アプリのアンインストール時にデータの消去を選んだ場合も削除されます。",
  androidApp: "Androidアプリ",
  appVersion: (v: string) => `アプリのバージョン ${v}（Android）`,
  checkForAppUpdate: "アプリの更新を確認",
  downloadApp: (v: string) => `Arcanum ${v}をダウンロード`,
  appLatestLoading: "最新バージョンを確認中…",
  appLatestUnavailable: "最新バージョンを確認できませんでした。",
  appUpdatePhases: {
    checking: "更新を確認中…",
    downloading: "更新をダウンロード中…",
    verifying: "ダウンロードした更新を検証中…",
  },
  appUpdateAvailable: (v: string) => `アプリの更新 ${v} があります`,
  appUpdateTitle: (v: string) => `Arcanum ${v}`,
  appUpdateConfirm: "この更新をダウンロードしますか？インストールはAndroidが確認します。",
  later: "後で",
  appUpToDate: "アプリは最新です。",
  appUpdateSaved: (v: string) =>
    `Arcanum ${v}をダウンロードしました。ダウンロードの通知から開いてインストールしてください。`,
  appUpdateErrors: {
    session: "ログインの有効期限が切れたため、更新が止まりました。",
    denied: "このアカウントにはアクセス権がないため、更新が止まりました。",
    offline: "オフラインのため更新が止まりました。後でもう一度お試しください。",
    missing: "公開されているアプリの更新はまだありません。",
    invalid: "更新情報が正しくないため、何もダウンロードしませんでした。",
    mismatch: "ダウンロードした更新がチェックサムと一致しないため、保存しませんでした。",
    failed: "更新を読み込めませんでした。後でもう一度お試しください。",
  },
};

export const strings = (lang: Lang): Strings => (lang === "ja" ? ja : en);

/**
 * Number shown before a chapter in lists: the author's number (in the original's style when the original is
 * shown), or a dash for unnumbered entries such as a prologue or interlude, whose titles already say what they are.
 */
export function chapterNumber(entry: ChapterEntry, lang: Lang, original: Original): string {
  if (entry.no) return lang === "ja" ? originalOf({ original }).number(entry.no) : entry.no;
  return "–";
}

/** Chapter title in the reading language, falling back to the original title. */
export function chapterTitle(entry: ChapterEntry, lang: Lang): string {
  return lang === "en" ? (entry.title.en ?? entry.title.ja) : entry.title.ja;
}

/** Whether `chapterTitle` gives the original title, so it can carry the original's `lang`. */
export function titleIsOriginal(entry: ChapterEntry, lang: Lang): boolean {
  return lang === "ja" || entry.title.en === undefined;
}

/** A part heading in the reading language, falling back to the original title. */
export function partTitle(part: Part, lang: Lang): string {
  return lang === "en" ? (part.title.en ?? part.title.ja) : part.title.ja;
}

/** Whether `partTitle` gives the original title, so the heading can carry the original's `lang`. */
export function partIsOriginal(part: Part, lang: Lang): boolean {
  return lang === "ja" || part.title.en === undefined;
}

/** The number part of `chapterLabel`, e.g. "Chapter 7: ", "7話　" or "第7章　"; empty for unnumbered chapters. */
export function chapterPrefix(entry: ChapterEntry, lang: Lang, original: Original): string {
  if (!entry.no) return "";
  return lang === "ja" ? `${originalOf({ original }).number(entry.no)}\u3000` : `Chapter ${entry.no}: `;
}

/** Full chapter label, e.g. "Chapter 7: A Title", "7話　題名" or "第7章　标题". */
export function chapterLabel(entry: ChapterEntry, lang: Lang, original: Original): string {
  return chapterPrefix(entry, lang, original) + chapterTitle(entry, lang);
}

/** A storage size for display, e.g. "3.2 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : String(Math.round(value))} ${units[unit] ?? ""}`;
}
