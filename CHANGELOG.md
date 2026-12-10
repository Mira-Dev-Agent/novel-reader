# Changelog

## 1.4.0 — unreleased

- **Language switch:** the EN / 日本語 switch in the top bar is one toggle: tapping it anywhere, including the side already shown, switches to the other language. Screen readers announce it as one button with the current language.
- **Fix:** tapping the language switch on a phone no longer flashes a square highlight box over the rounded buttons.

## 1.3.0 — 2026-12-10

- **Scrolling:** the top bar stays at the top of the window and only the page content scrolls, in its own area below it, so the scrollbar starts under the bar. Back, Forward and reload return to the place on the page where the reader left it, and keyboard scrolling works without clicking into the page first.
- **Name:** the app is now called Arc's Library: in the browser tab and the library page heading. The top bar on every other page shows it before the page title, as a link to the library (hidden on narrow phones where the title needs the room).
- **Cover viewer:** clicking a cover on a novel's contents page opens it full screen. It zooms with pinch, the mouse wheel or trackpad pinch, double tap or double click, the − and + buttons or the + − 0 keys, pans once zoomed, and closes with the X button, Escape or a click outside the image.

## 1.2.0 — 2026-12-10

- **Strike-through text:** inline text and translator's-note anchors can be struck through (an optional `s` flag on text runs), for example sold-out items in an author's shop list. Chapters that use it need this version to be read.
- **Underlined text:** inline text and translator's-note anchors can be underlined (an optional `u` flag), as the source site underlines some words. Chapters that use it need this version to be read.

## 1.1.0 — 2026-12-10

- **Chapter parts:** a novel's chapter list can be split under part headings, such as the arcs on the source site's contents page. The headings show on the contents page and in the menu's chapter list. Manifests gain an optional `parts` list, which this version is needed to read.
- **Site menu:** a menu button in the top bar on every page. The menu opens a drawer with Home and a Library submenu listing each novel. On chapter pages the novel's chapter list follows below, replacing the separate contents sidebar and drawer.
- **Library:** one full-width card per novel, and a search box that filters the novels by title (English, Japanese or rōmaji) or tagline.
- **Chapter lists:** chapter numbers are flush left, and unnumbered chapters (prologues, interludes) show a dash instead of "P".
- **Chapter pages:** a Table of Contents link between Previous and Next goes to the novel's contents page. The novel's titles under the top bar each get their own line, ending in an ellipsis where the screen is too narrow.
- **Fix:** the last letter of the italic rōmaji title in the top bar is no longer clipped.

## 1.0.0 — 2026-12-09

First release.

- **Reader app:** library, contents page with read marks and an Edit mode for marking ranges, chapter reader with table of contents, progress, previous/next navigation, English and Japanese views, translator's notes, live-chat, Super Chat, forum and panel blocks.
- **Settings:** language, theme, font, text size and line spacing.
- **Sync:** settings, chosen covers, current chapters and read marks sync across devices through the Worker. Changes show at once, are queued while offline (for up to 30 days), and are sent oldest first; the latest change to reach the server wins.
- **Worker:** checks the Cloudflare Access token and owner list on every API request, serves content from private storage with ETags, and keeps reading state in a SQLite-backed Durable Object that applies each change once.
- **Security:** same-origin JSON-only writes, size limits, a strict Content Security Policy and other security headers, and an access-denied page.
- Lint, format, type-check and test command, and CI on pull requests.
- **Code structure:** one component per file with CSS Modules, and imports through the `@/` alias for the repository root.
