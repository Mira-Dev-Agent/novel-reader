# Changelog

## 1.15.0 — 2027-01-02

- An expired sign-in no longer puts a bar under the top bar. The menu button shows a small dot instead, and the menu opens with the message and Sign in again at the top. Screen readers still hear about the expiry once.

## 1.14.1 — 2027-01-02

- Scene breaks are easier to spot: two lines that fade out towards the edges with a small diamond in the middle, wider than the old single line.

## 1.14.0 — 2027-01-02

- A novel's pages, Downloads, settings and your account no longer wait for the library list. If the library can't load, you can still open a novel from its link or the Downloads page.
- A content file with errors now affects only the part that shows it. A broken library entry hides only its own card and menu item. A novel page or chapter text that can't be shown displays a message with Try again, while the rest of the reader keeps working.
- Links in the text open only if they are secure web links, and colours and images from the content are checked before they are used.

## 1.13.0 — 2027-01-02

- Scene breaks are now a thin centred line that fades out at both ends, instead of the ◇◆◇◆◇◆ marker. Screen readers announce it as a divider rather than reading out the marker, and it stays visible in high-contrast mode.

## 1.12.0 — 2026-12-29

- The library can now hold novels whose original is in Simplified Chinese. Their original text is labelled 中文 on the language switch, uses Noto Serif SC or Noto Sans SC, and numbers chapters 第N章. Menus, buttons and note labels stay in English while you read the Chinese text.
- The contents page and chapter menu mark missing chapter ranges recorded in the novel’s data.
- Text, titles and labels carry the right language tags, so fonts and screen readers pick the right language.
- The Chinese fonts are saved for offline reading, which adds about 10 MB to the one-time offline download on each device.

## 1.11.2 — 2026-12-18

- The reader keeps a size-limited diagnostics log on this device. Open Settings → Diagnostics to check for problems, copy the full log or clear it.
- The contents page now tells you when a download finishes or stops. You can copy diagnostics directly from an error or stop notice.

## 1.11.1 — 2026-12-17

- Changes how the reading area and back-to-top button are drawn to try to prevent chapters from going blank mid-chapter in the Android app. The button now has a solid background and appears and hides without fading or sliding.
- Adds a temporary diagnostics log in Settings. You can copy it or clear it on your device.

## 1.11.0 — 2026-12-15

- **Your place in a chapter is kept:** each novel keeps one saved place, the paragraph at the top of the view in the chapter last scrolled in. Reopening or refreshing that chapter returns to it, on any device signed in to the same account. Opening another chapter changes nothing until you scroll in it; it then takes over. Only your own scrolling counts (wheel, touch, keys, the scrollbar, the back-to-top button), never the app's own scrolling, layout changes or note jumps. The place is saved a second after scrolling stops, and at once when you leave the chapter, hide the page or switch language; while you keep reading it is sent to the account at most every 30 seconds, and unsent places are also sent when you leave a chapter or switch language, hide or reopen the page, come back online, or the app starts or renews its sign-in.
- **Finishing a chapter:** the Next link at the bottom of a chapter records it as finished, so it reopens at the top. Other ways of leaving keep the saved place.
- **Continue follows the saved place:** on the Library card and the novel page, Continue opens the chapter of the novel's saved place while it holds one, otherwise the current chapter as before. The chapter list still highlights the current chapter.
- **Language switch keeps the paragraph:** switching between English and Japanese keeps the paragraph at the top in view, matched by paragraph ids where the chapter carries them, instead of the scroll fraction. Switching back without scrolling returns to the same paragraph. Chapters without paragraph ids open the other language at the top.
- **Chapter format 3:** chapters can carry paragraph ids for their reading units (`ids`): a Japanese file names each unit, an English file lists the Japanese ids each unit translates. Only chapters with ids are stored as format 3; a reader built before 1.11.0 shows its "newer format" notice for them when it loads them from the server (reading a format 3 download offline, it shows its offline message instead).
- **Positions API:** `GET`/`PUT /api/positions/<slug>`, scoped and version-checked like the state API, keeps each novel's newest event (a newer save wins; a finish beats an older save; saves more than five minutes ahead of the server's clock are refused). The latest place is cached in its own IndexedDB database (`novel-reader-positions`), with unsent changes queued until the account has them.
- **Back to top:** a button at the top of every page appears when you scroll back up from more than a screen down, and returns to the top.
- **Back from a note:** after following a footnote or translator's note link, Back returns to where you were reading, in the same language.

## 1.10.0 — 2026-12-13

- **Sign-in follows the Access policy:** the Worker and the signer accept anyone the Cloudflare Access policy admits, plus the service tokens listed in `ACCESS_SERVICE_CLIENT_IDS` (Worker) and `serviceClientIds` (signer) for headless tests. A service token must be an app token naming exactly one subject.
- **Reading state per account:** the owner keeps the existing reading state. Every other person, and each service token, gets reading state of their own. `/api/me` names the account in `x-sync-scope`.
- **One account per browser:** a browser keeps one account's copy of the reading state, and every state request names that account; the Worker refuses a request for any other account. When a different account signs in, the local copy and its unsent changes are dropped and that account's state loads. A copy saved before accounts existed is the owner's.
- **Outdated apps update themselves:** every state request sends the app's version. The Worker refuses versions below the `MIN_CLIENT_VERSION` dashboard variable (never above the deployed version), requests without a version, and the old `/api/sync`, with `426 update_required`. From 1.10.0 on, the app then switches to the current build and reloads, unless some changes exist only in the open page, and sends its queued changes again. A page still open on an earlier version keeps its queued changes and retries them, and picks up 1.10.0 at its next normal reload.
- **Shared account code:** the sign-in check, the account mapping, the version check and the reading-state store come from the shared `arcanum-accounts` package (v0.2.0), the same code the HSR Story Reader uses.
  - The Worker now checks sign-in tokens with the same code as the signer. When Access rotates its signing key, the first unknown key fetches the new keys at once, and repeats within a minute answer 503 instead of 401, so a key rotation in progress isn't taken for an expired sign-in. A token whose key is still missing after the keys are fetched is refused with 401.
  - Past 100 unsent changes, changes made on the same day are combined (each novel's read marks into as few requests as possible), but only when the browser keeps the queue's one copy in local storage. A copy of the queue in a duplicated tab is never combined, so its changes keep their ids and the server applies each change once.

## 1.9.0 — 2026-12-13

- **Chapter format 2:** chapters can now hold the story's on-screen layouts as they appear in the original, instead of flattening them into paragraphs or boxes:
  - **Discord chats:** a channel name, author names in their colours, grouped messages, system lines and the input bar. A chat can also sit inside a forum post or a social post.
  - **LINE-style phone chats:** incoming and outgoing bubbles, read marks and the input bar. Screen readers hear who sent each bubble.
  - **ASCII art in forum posts:** every line kept exactly as written, drawn in a bundled ASCII-art font (Saitamaar, under the SIL Open Font License) with the character widths the art was drawn for, and scaled so the widest line fits the column without wrapping.
  - **Forum post heads:** the number as written, the name, the ID, any text after it (such as a thread's closing notice) and reply anchors drawn as `>>N`.
  - **Social posts:** repost and follower lines above the name, follow buttons, reply lines, quoted posts inside a post, subscriber banners and a profile's tab row.
  - **Panels:** text and background colours, a title, and centred or right-aligned lines.
- **Older readers:** only chapters that use one of these layouts are stored as format 2; all others stay in the format earlier readers know. A reader built before 1.9.0 that meets a format 2 chapter shows its "newer format" notice, and its Retry applies the waiting update.
- **Name-only post cards:** a post card with a name and no text is as tall as its round avatar, which no longer spills over the card's edge or onto a profile's tab row.

## 1.8.0 — 2026-12-11

- **Next chapter ready before you get there:** once a chapter's text (or its "not in this language" message) is on screen, the reader loads that chapter's other language and the next chapter in both languages in the background, reading language first, at most two files at a time. Going on to the next chapter, or switching language, then shows the text without waiting on the server. A file that fails to load in the background shows nothing and is tried again only when a chapter page asks for it: on the next chapter, a refresh, a return visit or a language switch.
- **Read chapters stay downloaded in the app:** inside the Android app, the chapter you read and the next one are saved as downloads, with every language they have, and show as downloaded on the contents page and the Downloads page. A language already downloaded at its current version is kept without a request, so reading through downloaded chapters asks the server for nothing. Deleting a chapter, or a novel's downloads, wins over a save still in progress, in any tab, and deleting one chapter no longer stops another download of the same novel. In a browser, the background loads stay in memory only (the newest six unused ones are kept) and nothing is written to the device.
- **No spinner flash:** a chapter's loading ring appears only after 150 ms, so a chapter that is already loaded or downloaded doesn't flash it first. Errors and the missing-language message still show at once.
- **Signer timing in its logs:** each signer request logs how long it spent reading its settings, checking the Worker's signature, checking the sign-in, and getting credentials from AWS STS (`settingsMs`, `macMs`, `accessMs`, `stsMs`), next to the total.
- **Releases published automatically:** a push to `main` checks that the version is newer than (or equal to) the latest published release before deploying, and once the deploy succeeds, publishes the GitHub release `v<version>` with that version's CHANGELOG section. The signer and Worker jobs repeat that check right before going live, so re-running an older run, or one of its failed jobs, can't roll production back. New code at a version that is already tagged on another commit is refused, so each deploy needs a version bump; a re-run of the same commit leaves its release as it is.
- **Old APK key retired:** the signer's read-only credentials no longer cover `app/android/Library.apk`, the APK key from before the app was renamed Arcanum. Only `Arcanum.apk` is served.

## 1.7.0 — 2026-12-11

- **Downloaded chapters open straight away:** inside the Android app, a downloaded chapter that matches the version in the novel's contents, and whose saved text is that version, is shown from the device without asking the server first. A chapter updated since its download, or one downloaded without a version, still loads from the server, and any saved copy is still used when offline. The account's access state is checked as before: nothing downloaded is shown to an account the server has refused.
- **Loading indicator:** a spinning ring replaces the word "Loading" on pages, in the image viewer, on the Downloads page and in the site menu. It holds still when the device asks for reduced motion, and screen readers still hear "Loading".
- **Arcanum:** the Android app is now called Arcanum. Settings names it in the app download and update messages, and a downloaded update is saved as `arcanum-<version>.apk`. The update is read from the bucket key `app/android/Arcanum.apk`, and the asset links file can list several Android package names (`ASSETLINKS_PACKAGE`, comma-separated), so the earlier app and Arcanum both open the site full screen while both are installed. The website keeps its name.
- **Timing for content requests:** content answers carry a `Server-Timing` header with how long the server spent on the sign-in check (`access`), getting read credentials (`cred`, in `signer` mode) and waiting on storage (`s3`), shown in the browser's network panel.
- **Storage note:** Settings now says downloads live in the browser's storage for the site, and are removed when the site's data is cleared, including when that is accepted while uninstalling the app.
- **Translator's notes after scrolling:** tapping a translator's note again after a drag or scroll closed it now opens it straight away. Before, it stayed closed until another note was tapped first.

## 1.6.0 — 2026-12-11

- **Faster, lighter signer:** in `signer` mode the Worker now gets one set of read-only AWS credentials from the signing service about every ten minutes and uses it for every file, instead of asking for a separate link per file. Content loads without waiting on the signing service for each file, and the service is called far less often. The credentials expire after 15 minutes and can read only the reader's own files. This replaces the per-file links, and `CONTENT_SOURCE` takes `signer` or `key` as before.
- **Downloads only in the Android app:** download buttons, downloaded marks, the Downloads page and reading saved chapters offline are now available only inside the Android app. In a browser, novels and chapters read online as before, the offline and sign-in messages no longer mention downloads, and `/downloads` shows the library. Chapters already saved stay on the device for the app.
- **Recognising the app:** the reader also recognises the Android app when Chrome sends its referrer without a trailing slash.

## 1.5.1 — 2026-12-11

- **Content without a stored AWS key (behind a switch):** the Worker can now read the bucket through a small signing service (`signer/`, an AWS Lambda) that hands it one short-lived link per file, after checking the owner's sign-in itself. Nothing changes for the reader: content, covers and Android updates load as before. The Worker's `CONTENT_SOURCE` setting picks the new path (`signer`) or the current one (`key`, still the default), and can be switched back without a deploy.

## 1.5.0 — 2026-12-11

- **Android app updates:** when you open or return to the Android app, it checks for a newer version if a check is due; automatic checks are spaced 24 hours apart, and Settings has Check for app update. A newer version shows "App update <version> available" with Update and Later. Update downloads the APK and checks its size and SHA-256 against the published release before saving it; open the download notification to start the install, and confirm it in Android. In a browser, Settings offers the published APK. Inside the app, Settings shows the installed version and offers it again or a newer one. Older versions are never offered once the installed version is known. While Settings is open, the update check, its prompt and its result show in its Android app row.
- **Staying signed in:** when the sign-in expires while the reader is open, or when you come back to it after a while, the reader renews the sign-in quietly in the background and carries on with what it was doing (the page on screen, syncing read marks, downloads). If that isn't possible, Sign in again is shown as before.
- **An account without access sees nothing:** once the server refuses the signed-in account, the reader also blocks downloaded chapters and covers, and shows a screen with Try again and Use another account. A recorded refusal applies across tabs, after a reload and offline, until the server confirms access again.
- **Downloads across tabs:** deleting the last downloaded chapter of a novel in one tab no longer removes downloads made in another tab. Downloads, deletes and covers are coordinated between tabs. The Downloads page has Clear unused covers, and Delete all downloads also removes the novel's covers.
- **Offline after an update:** when the server has a newer build, the reader keeps serving the page that matches its saved files while it checks the update, as long as that page is still cached, so going offline mid-update no longer leaves a page without its scripts or styles.
- **Stalled connections:** library, contents and chapter requests give up after 10 seconds and can use a saved copy when access permits; read-mark syncing gives up after 15 seconds and retries later, instead of waiting indefinitely.
- **Settings:** pressing Escape closes Settings and returns focus to the Settings button. Clicking outside closes it without moving focus.
- **App icon:** a new icon, a sepia book with a terracotta bookmark on a forest-green background.

## 1.4.0 — 2026-12-10

- **Install as an app:** the reader can be installed from the browser (and is ready for the Android app) with its own icon, and opens without a connection once it has been loaded. When a new version is ready, a notice under the top bar offers Reload; nothing changes underneath you until you choose it.
- **Download chapters:** every chapter on a novel's contents page has a download button at the end of its row, saving the chapter in both English and Japanese for reading offline. A ring shows while it downloads (tap it to stop), and a filled check once it is saved; tapping the check offers Delete download. Each part heading has the same button for the whole part with a count such as "12/20 downloaded", and the download button in the top bar downloads all chapters or just the unread ones, deletes the novel's downloads, and shows how much is stored. Downloads run a few at a time, can be cancelled, and pick up where they stopped when tried again. If the browser's storage can't be opened (some private windows block it), a download stops at once and says that storage is unavailable. The novel's covers are saved with it.
- **Updated chapters:** when a downloaded chapter is changed on the server, its check gets a dot (tap it to download the new version) and the contents page says how many were updated, with Update. It also offers chapters added to parts you downloaded whole, and removing saved chapters that are no longer in the contents. This works for chapters uploaded with version tags; manifests may now carry an optional `rev` per chapter and language.
- **Offline and signed out:** when the connection is gone or the sign-in has expired, the library, contents pages and downloaded chapters still open from what is saved, with a notice under the top bar; an expired sign-in offers Sign in again. An account that is signed in but isn't allowed to use the reader gets a plain "no access" notice instead, without Sign in again; the API now answers that case with 403, a missing or expired sign-in with 401, and a sign-in check it couldn't run with 503, which the app retries. A chapter that isn't downloaded says so instead of showing a load error.
- **Downloads page:** a new Downloads entry in the site menu lists each novel with downloads, its size and a Delete button, and the storage the app uses. Downloads live in the browser's storage for the site, so clearing the site's data or uninstalling the app removes them.
- **Fonts:** the reading fonts are now served by the reader itself instead of an outside font service, so text looks the same offline. The app saves them all when it is first installed or loaded, about 14 MB, so that first visit takes longer on a slow or metered connection; later updates fetch only what changed.
- **Android app links:** the Worker serves `/.well-known/assetlinks.json` for the Android app, from Worker settings.
- **Language switch:** the EN / 日本語 switch in the top bar is one toggle: tapping it anywhere, including the side already shown, switches to the other language. Screen readers announce it as one button with the current language.
- **Author footnotes:** tapping or clicking a footnote number in a chapter (or pressing Enter or Space on it) opens the footnote in the same pop-up as translator's notes, with a link to it in the footnote list at the end; each footnote there links back to the text. Works in both English and Japanese.
- **Pressed controls:** every button and link shows the reader's own pressed colour while it is tapped or clicked (chapter navigation, menus, chapter rows, download buttons, library cards and the rest), instead of the browser's grey tap box, which also no longer flashes over rounded buttons such as the language switch.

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
