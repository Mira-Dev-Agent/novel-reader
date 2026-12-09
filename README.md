# Novel Reader

A web reader for novel translations. The app is a React + TypeScript single-page app served by a Cloudflare Worker. The novels themselves are not in this repository: chapter content is stored as JSON in a private S3 bucket and loaded at runtime through the Worker, behind Cloudflare Access.

## What's here

| Path             | Purpose                                                            |
| ---------------- | ------------------------------------------------------------------ |
| `src/`           | React app (library, contents page, chapter reader)                 |
| `worker/`        | Cloudflare Worker: serves the app, API routes for content and sync |
| `shared/`        | Content schema shared by the app and the Worker                    |
| `migrations/`    | D1 database migrations                                             |
| `wrangler.jsonc` | Worker configuration                                               |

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

The D1 binding `DB` holds reading state; migrations are in `migrations/`. For local app development
without the Worker, set `NOVEL_READER_CONTENT_DIR` to a folder laid out like the bucket and run
`npm run dev`.

Cloudflare Access protects the whole hostname; `/access-denied` is the page Access sends refused sign-ins
to and must be excluded from Access (a bypass application for that path).

## Versioning

Semantic versioning; `package.json` is the single source of truth and the version is shown in the app's settings.
