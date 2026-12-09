# Novel Reader

A web reader for novel translations. The app is a React + TypeScript single-page app served by a Cloudflare Worker. The novels themselves are not in this repository: chapter content is stored as JSON in a private S3 bucket and loaded at runtime through the Worker, behind Cloudflare Access.

## What's here

| Path             | Purpose                                                            |
| ---------------- | ------------------------------------------------------------------ |
| `src/`           | React app (library, contents page, chapter reader); see below      |
| `worker/`        | Cloudflare Worker: serves the app, API routes for content and sync |
| `shared/`        | Content schema shared by the app and the Worker                    |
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
| `styles/`     | Global stylesheets: theme tokens, base element rules and the few app-wide shared classes       |

Every component has its own `*.module.css` (CSS Modules) next to it. Class names are used in TypeScript as `styles.camelCase`; `npm run css:types` generates the typings (`*.module.css.d.ts`, not committed) and runs automatically before `lint`, `typecheck` and `build`, so a misspelled class fails `npm run check`. After adding or renaming a class, run it once so the editor sees the change.

Imports between project files always use path aliases, never relative paths: `@/` for `src/`, `@shared/` for `shared/`, `@worker/` for `worker/` and `@root/` for files at the repository root (such as `package.json`). They are defined once in `tsconfig.base.json` and mirrored in `vite.config.ts` (app, dev server and tests); the Worker bundler reads them through `tsconfig.worker.json`. `vite.config.ts` itself can't use them in static imports, because it is bundled before they exist.

## Development

Requires Node.js 24.

```sh
npm ci
npm run dev        # app on the Vite dev server
npm run check      # lint, formatting, type check and tests
npm run build      # production build into dist/
npm run worker:dev # Worker locally with the built assets
```

## Configuration

The Worker reads these secrets (set with `wrangler secret put`, never committed):

| Secret                                     | Purpose                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `ACCESS_TEAM_DOMAIN`                       | Cloudflare Access team domain, e.g. `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD`                               | Audience tag of the Access application                                    |
| `OWNER_EMAILS`                             | Comma-separated emails allowed to use the API                             |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Read-only key for the content bucket                                      |
| `S3_BUCKET`, `S3_REGION`                   | Content bucket and its region                                             |

Reading state is kept in the SQLite-backed Durable Object `ReadingState` (binding `SYNC`), which creates
its tables on first use. For local app development
without the Worker, set `NOVEL_READER_CONTENT_DIR` to a folder laid out like the bucket and run
`npm run dev`.

Cloudflare Access protects the whole hostname; `/access-denied` is the page Access sends refused sign-ins
to and must be excluded from Access (a bypass application for that path).

## Versioning

Semantic versioning; `package.json` is the single source of truth and the version is shown in the app's settings.
