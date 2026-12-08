# Agent instructions: novel-reader

This repository is **public**. Everything committed here, including history, is visible to anyone.

## Never commit

- Novel text, translations, source pages, covers or any other content.
- Credentials, tokens, `.env` / `.dev.vars` files, D1 state or exports.
- The owner's email address, Cloudflare Access team or AUD details, account IDs, bucket credentials or local machine paths.

These live in Worker secrets, GitHub environment secrets, or local files outside the repository.

## Workflow

- Branches: `main` (deploys automatically once deployment is enabled) and `develop`. Work on `feature/…`, `fix/…`, `docs/…`, `chore/…` branches and open pull requests.
- Every pull request into `main` is reviewed by the other AI provider, then needs the owner's approval (CODEOWNERS ruleset) before the agent merges it.
- Run `npm run check` before every commit and fix what it reports.
- Commits are authored by Mira Dev Agent; Claude's commit messages start with `Claude: `.
- Source comments describe what the code does and why, never who asked for it or review history.
