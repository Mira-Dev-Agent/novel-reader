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

## Versioning

Semantic versioning; `package.json` is the single source of truth and the version is shown in the app's settings.
