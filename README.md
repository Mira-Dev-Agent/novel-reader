# Arc's Library

A web reader for novel translations. The app is a React + TypeScript single-page app served by a Cloudflare Worker. The novels themselves are not in this repository: chapter content is stored as JSON in a private S3 bucket and loaded at runtime through the Worker, behind Cloudflare Access.

## What's here

| Path             | Purpose                                                            |
| ---------------- | ------------------------------------------------------------------ |
| `src/`           | React app (library, contents page, chapter reader); see below      |
| `worker/`        | Cloudflare Worker: serves the app, API routes for content and sync |
| `shared/`        | Content schema shared by the app and the Worker                    |
| `signer/`        | Lambda that issues short-lived S3 read credentials to the Worker   |
| `wrangler.jsonc` | Worker configuration                                               |

### App layout (`src/`)

| Folder        | Contents                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `app/`        | Root component, routing between pages, load states and the hook that applies reading settings  |
| `pages/`      | One folder per page (library, contents page, chapter), each with its own components and styles |
| `components/` | Components shared by the pages, one folder each; `blocks/` renders chapter content blocks      |
| `hooks/`      | Shared hooks                                                                                   |
| `state/`      | The sync store holding settings, reading position and read marks                               |
| `lib/`        | Content loading, router, strings, version and small helpers                                    |
| `offline/`    | Downloads database, download manager and service-worker registration                           |
| `sw/`         | The service worker and its routing rules                                                       |
| `styles/`     | Global stylesheets: theme tokens, base element rules and the few app-wide shared classes       |

Every component has its own `*.module.css` (CSS Modules) next to it. Class names are used in TypeScript as `styles.camelCase`; `npm run css:types` generates the typings (`*.module.css.d.ts`, not committed) and runs automatically before `lint`, `typecheck` and `build`, so a misspelled class fails `npm run check`. After adding or renaming a class, run it once so the editor sees the change.

Imports between project files always use the `@/` alias for the repository root, never relative paths: `@/src/lib/i18n.ts`, `@/shared/schema.ts`, `@/worker/http.ts`, `@/package.json`. It is defined once in `tsconfig.base.json` and mirrored in `vite.config.ts` (app, dev server and tests); the Worker bundler reads it through `tsconfig.worker.json`. `vite.config.ts` itself can't use it in static imports, because it is bundled before the alias exists.

## Development

Requires Node.js 24.

```sh
npm ci
npm run dev        # app on the Vite dev server
npm run check      # lint, formatting, type check and tests
npm run build      # production build into dist/
npm run worker:dev # Worker locally with the built assets
npx vite preview   # the production build, with its service worker, on a local server
```

`npm run dev` and `vite preview` both serve `/api/content/` from `NOVEL_READER_CONTENT_DIR` (see below), so the
built app, its service worker and downloads can be tried offline locally. With
`NOVEL_READER_SESSION_EXPIRED=1` every `/api` request is redirected to another origin, as Access does once the
sign-in has expired. Adding `NOVEL_READER_SESSION_RENEWABLE=1` still serves the renewal page
(`/api/auth/renew`) while expired, and serving it ends the expiry, so the quiet renewal can be tried locally.
Both servers also answer `/api/me` with `{ "ok": true }`, and serve the Android app download routes
(`/api/app/android/latest` and `/api/app/android/apk`) through the Worker's own handlers, reading
`app/android/latest.json` and `app/android/Arcanum.apk` from the folder named by `NOVEL_READER_APP_DIR`.

Generated files are committed: `node scripts/fetch-fonts.ts` refreshes the self-hosted fonts in
`src/assets/fonts/` and `src/styles/fonts.css`, and `node scripts/make-icons.ts` redraws the app icons in
`public/icons/`.

### Offline reading

The app is installable (web manifest) and has a service worker (`src/sw/`, built to `/sw.js`) that precaches the
app shell, assets and fonts, so it opens without a connection. Inside the Android app, chapters are downloaded on
request into IndexedDB (`src/offline/`); content loads fall back to those copies when offline or signed out. Covers
of downloaded novels are kept in a cache the service worker serves.

A downloaded chapter saved with the version tag the novel's manifest gives for it (`rev`) is read from IndexedDB
before any request, so it opens without the network. "Current" means current for the manifest the page has: the
one loaded this session, or the stored snapshot when offline. A chapter updated on the server after that manifest
was loaded shows its older text until the manifest reloads. A chapter without a tag, or with a different one,
loads from the server, and the copy (any version) is still the fallback on the failures listed above. Stored
copies are never read while the account is denied or its denial state is unknown (`src/state/denial.ts`).

While a chapter is open, `src/lib/prefetch.ts` loads its other language and the next chapter in both languages
in the background, through the same memory cache the pages use (`backgroundChapter` in `src/lib/content.ts`), at
most two files at a time. Inside the Android app it also saves both chapters as downloads, fetching only the
languages not already stored at their current version; elsewhere the answers stay in memory (the newest six unused
ones). Failures are silent and are retried only when a chapter page asks again.

Downloads are offered only inside the Android app (`src/offline/enabled.ts`). The page recognises the app by its
launch hint (`src/appUpdate/hint.ts`): `?app=<version>` on the launch URL, or the app's `android-app://<package>`
referrer. Elsewhere it shows no download controls, no Downloads page and no download wording, keeps no snapshots
and never reads stored copies. It doesn't delete them either, since Chrome on the same phone shares storage with
the app.

This is an interface gate, not access control. The app runs in Chrome, so the server can't tell its requests from
the browser's, and anyone can add `?app=` to an address by hand. Two other known ways a browser tab can carry the
hint:

- A window opened from an app tab can inherit that tab's sessionStorage, where the hint is kept.
- The Custom Tab the app falls back to when the Trusted Web Activity can't be verified still launches with
  `?app=`.

The gate can also miss the app. A link opened in the app starts on that link's own address, without `?app=`, so
only the referrer marks it. If sign-in is needed first, the redirect through Access replaces the referrer, and
downloads stay hidden until the app is reopened from its icon.

The service worker answers cover requests on its own, so a browser tab that loaded pages online can still show
covers from the shared cache after it goes offline.

## Configuration

The Worker reads these secrets (set with `wrangler secret put`, never committed):

| Secret                                     | Purpose                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `ACCESS_TEAM_DOMAIN`                       | Cloudflare Access team domain, e.g. `https://<team>.cloudflareaccess.com`                    |
| `ACCESS_AUD`                               | Audience tag of the Access application                                                       |
| `OWNER_EMAILS`                             | Comma-separated emails whose reading state is the original `owner` state (not an allow list) |
| `ACCESS_SERVICE_CLIENT_IDS`                | Optional: comma-separated Access service-token client IDs accepted (headless agent tests)    |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Read-only key for the content bucket (`key` mode)                                            |
| `S3_BUCKET`, `S3_REGION`                   | Content bucket and its region (`key` mode)                                                   |
| `SIGNER_URL`                               | The signer's Function URL (`signer` mode)                                                    |
| `SIGNER_KEY_ID`, `SIGNER_KEY`              | Channel key ID and 32-byte base64url channel key (`signer` mode)                             |
| `ASSETLINKS_PACKAGE`                       | Android app package name(s), comma-separated, for `/.well-known/assetlinks.json` (optional)  |
| `ASSETLINKS_FINGERPRINTS`                  | Comma-separated SHA-256 signing certificate fingerprints for that file                       |

The plain variable `CONTENT_SOURCE` (set in the dashboard; `keep_vars` keeps it across deploys) chooses how the
bucket is read: `key` (the default when unset) signs requests in the Worker with the read-only key; `signer` signs
them with short-lived credentials from the signer Lambda instead. Switching it needs no deploy, which also makes
it the rollback. The key stays in the Worker's secrets for that rollback until its bindings are removed and the
key itself is revoked.

The plain variable `MIN_CLIENT_VERSION` (also set in the dashboard and kept across deploys) is the oldest app
version (MAJOR.MINOR.PATCH) the reading-state API serves. Raise it when the state API changes in a way older
versions can't follow; open apps below it reload into the current build. Unset requires only that the app names
a version. A value above the version the Worker was deployed with is capped at that version, so it can't refuse
the current app.

### Signer

`signer/` is a Lambda (`nodejs24.x`, behind a Function URL) that hands the Worker read-only S3 credentials for
15 minutes. Only the Worker can use it: each request carries an HMAC-SHA-256 over the key ID, timestamp and a hash
of the signed-in Access assertion, made with a channel key both sides hold (`shared/signerChannel.ts`). The signer
then validates the assertion itself (`arcanum-accounts/access`, the same rules as the Worker), and calls STS `AssumeRole` on the
role named by its `ORIGIN_ROLE_ARN` environment variable, with a session policy allowing only `s3:GetObject` on
the content shapes and the two Android objects (`signer/src/credentials.ts`). Any channel failure answers a
generic `channel` error, which the Worker turns into a temporary 503.

The Worker keeps one credential set per isolate and renews it when less than five minutes are left
(`worker/credentials.ts`), so the signer is called about once per isolate every ten minutes. After S3 refuses a
request, credentials at least a minute old are renewed once and the request retried; younger ones mean the object
is missing.

Its settings (Access team origin and audience, optional `serviceClientIds`, bucket, channel keys by ID; an old
`ownerEmails` field is accepted and ignored) are JSON in an SSM
Parameter Store `SecureString`; the function's own configuration holds only that parameter's name
(`SETTINGS_PARAMETER`) and the role to assume (`ORIGIN_ROLE_ARN`). Settings are cached for at most five minutes, so rotating the channel key is: add the new
key ID beside the old one, wait five minutes, switch the Worker's `SIGNER_KEY_ID`/`SIGNER_KEY`, then remove the
old key.

`npm run signer:build` bundles it into `signer/dist/index.mjs`. The deploy workflow's `signer` job, enabled by the
repository variable `SIGNER_DEPLOY_ENABLED`, updates only the function's code through a GitHub OIDC role
(the secret `AWS_SIGNER_DEPLOYER_ROLE_ARN` and the variable `AWS_REGION` in the `production` environment). The function, its role,
concurrency limit, URL and alarms are set up outside CI.

Reading state is kept in the SQLite-backed Durable Object `ReadingState` (binding `SYNC`), which creates
its tables on first use. For local app development
without the Worker, set `NOVEL_READER_CONTENT_DIR` to a folder laid out like the bucket and run
`npm run dev`.

Cloudflare Access protects the whole hostname and decides who may sign in (one group for every Arcanum site);
the Worker and signer keep no list of people. They accept a current Access application token (`type: "app"`) for
this application that names one subject: a person's email, or the client ID of a service token listed in
`ACCESS_SERVICE_CLIENT_IDS` / `serviceClientIds` (used by headless agent tests, which send the
`CF-Access-Client-Id` and `CF-Access-Client-Secret` headers). Reading state is per identity (`arcanum-accounts/scope`):
the `OWNER_EMAILS` share the original state, every other person and each service token get their own, and the
app keeps its saved copy per identity. The state API is `/api/state`, and every request names the expected scope
(`x-sync-scope`, which `/api/me` also returns); the Worker refuses a missing or different scope with 409. Every
request also names the app version (`x-client-version`). Versions below the `MIN_CLIENT_VERSION`
Worker variable, requests without a version and the legacy `/api/sync` get 426, and the app reloads into the
current build and sends its queued changes again. Each novel's saved reading place is a separate API,
`/api/positions/<slug>` (`GET` the slot, `PUT` one event), with the same scope and version checks; the Worker
keeps the newest event per novel and account in the reading-state Durable Object. A person removed from the
Access group loses online access at once, but chapters already downloaded on their device stay readable offline.

`/access-denied` is the page Access sends refused sign-ins
to and must be excluded from Access (a bypass application for that path). `/.well-known/assetlinks.json`
needs the same kind of bypass so Android can verify the app; it answers 404 until both `ASSETLINKS_*` settings
are set.

When the Access token expires, the app renews it in a hidden frame (`src/state/session.ts`,
`/api/auth/renew`), whose navigation passes through the Access team origin. The shell's Content Security Policy
must allow that origin in `frame-src`: the build reads it from `ACCESS_TEAM_ORIGIN` (in the deploy workflow,
the `production` environment secret of the same name, kept as a secret so the public run log masks it) and
writes it into the built `_headers`; surrounding whitespace is trimmed. Without it
the policy is `frame-src 'self'` and an expired sign-in always shows "Sign in again".

### Android app downloads

The same bucket holds the Android app's newest release under fixed keys: `app/android/Arcanum.apk`, its
`Arcanum.apk.sha256` and `app/android/latest.json`, `{ version, versionCode, url, sha256, size }`. The
Worker serves the manifest at `/api/app/android/latest` and the APK at `/api/app/android/apk`, behind the
same sign-in and owner check as the rest of the API. The APK route answers only the app's own `fetch`,
which sends an `X-Library-Updater: 1` header that no navigation can add, and also checks the browser's Fetch
Metadata where it is sent. Opening the address, a link or a frame is refused before the bucket is read, since
the browser would save the file without the app's checksum check.

Settings offers the newest APK, unless the app reports a newer installed version. Inside the Android app the reader also checks for an update once a day
(across every open tab, and counting a check that failed) and on request. It recognises the app by a `?app=<version>` launch parameter (app 1.1.0 and later) or, for
app 1.0.0, by the app's `android-app://<package>/` referrer. The referrer is only recognised when the build
sets `VITE_ANDROID_PACKAGE` to the app's package name; the deploy takes it from the `ANDROID_PACKAGE` secret
of the `production` environment (a secret, so the run log masks it), so it stays out of the repository and
the public logs. Surrounding whitespace in the value, such as a trailing newline, is ignored. Every download is checked against the
manifest's size and SHA-256 before it is saved, and Android installs it only over an app signed with the same
key.

## Versioning

Semantic versioning; `package.json` is the single source of truth and the version is shown in the app's settings.

### Releases

The deploy workflow makes the GitHub releases (`scripts/release.ts`):

- **Before deploying, the `preflight` job checks three things:**
  - the run's commit is the current head of `main`, so re-running an older run never puts older code live;
  - the `package.json` version isn't lower than the highest published release, and its tag `v<version>`, if it exists, is on this commit (new code needs a version bump);
  - `CHANGELOG.md` has a non-empty `## <version> — <date>` section.
- **The `signer` and `deploy` jobs repeat that check right before they change production,** so re-running a failed job of an older run can't roll production back.
- **After a successful Worker deploy, the `release` job publishes `v<version>`** on the deployed commit, with that section as its notes.
  - A version that already has its release on this commit (a re-run) is left as it is.
  - A tag already on another commit fails the job.
  - Re-running only the `release` job retries a failed publish without deploying again.
