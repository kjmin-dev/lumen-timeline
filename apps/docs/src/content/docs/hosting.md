---
title: Hosting this site
description: Build, verify, and deploy the Lumen Timeline docs to Cloudflare Workers (lumen-timeline.studiocyf.app) or a custom domain.
---

[Astro Starlight](https://starlight.astro.build) site in `apps/docs`, deployed as static assets on Cloudflare Workers.

| Site          | Address                                | Source      | Workflow                     |
| ------------- | -------------------------------------- | ----------- | ---------------------------- |
| Documentation | `https://lumen-timeline.studiocyf.app` | `apps/docs` | `.github/workflows/docs.yml` |

## Build

```sh
npm run build            # builds the @lumen-timeline/* workspace packages
npm run docs:dev         # http://localhost:4321
npm run docs:build       # writes apps/docs/dist
npm run check:docs       # builds, type-checks and runs unit + browser tests
```

Before `astro dev` / `astro build`, `apps/docs/scripts/generate.ts` generates pages from repository sources:

| Pages        | Source                                                                                                                                                                                                            |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture | `docs/design.md`, `docs/core-architecture.md`, `ROADMAP.md`                                                                                                                                                       |
| Guides       | `docs/headless-editing.md`, `docs/selective-history.md`, `docs/playback-read-api.md`, `docs/media-transports.md`, `docs/incremental-playback.md`, `docs/vanilla-timeline.md`, `docs/waveforms.md`, `docs/sync.md` |
| Frameworks   | `docs/frameworks.md`                                                                                                                                                                                              |
| Packages     | `packages/*/package.json`, `packages/*/api/index.d.ts`                                                                                                                                                            |
| Benchmarks   | `docs/clock-and-wasm.md`, `docs/measurements/*.json`                                                                                                                                                              |

The build also emits `/llms.txt`, `/llms-full.txt`, `/llms-small.txt`, and Markdown copies of English pages at `.md` paths (e.g., `/guides/editing.md`, `/index.md`).

Interactive demos (`studio`, `sync`) run in isolated `/demo/<name>/` frames. Post-build, `apps/docs/scripts/demo-frames.ts` injects `<link rel="modulepreload">` tags and inlines each demo via `srcdoc`.

## Deploy to Cloudflare Workers

`apps/docs/wrangler.jsonc` deploys `apps/docs/dist` as static assets—no Worker script, zero daily Worker invocations.

Manual deploy (uses your `wrangler login` session):

```sh
npm run build && npm run check:docs
npm ci --prefix tools/deploy --ignore-scripts
npm run deploy:docs
```

Setup for `.github/workflows/docs.yml` (inactive until configured):

1. Create an API token ([The API token](#the-api-token)).
2. Create a `cloudflare` environment restricted to branch `main`. Add environment secrets (not repo secrets) `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
3. Set repo variable `DOCS_SITE` to `https://lumen-timeline.studiocyf.app` (used for canonical URLs, sitemap, `llms.txt`).
4. Run **Docs** manually via `workflow_dispatch`.
5. Set repo variable `DOCS_DEPLOY` to `true` to auto-deploy on push to `main`.

### The API token

Cloudflare cannot scope tokens to one Worker. Grant only:

| Scope   | Permission            | Resources                            |
| ------- | --------------------- | ------------------------------------ |
| Account | Workers Scripts: Edit | Site account only                    |
| Zone    | Workers Routes: Edit  | Hostname zone only (`studiocyf.app`) |

The "Edit Cloudflare Workers" template also works, but adds unused KV, R2, and Pages permissions. Set an expiry date and rotate before expiration.

### How the workflow protects the token

Because the repo is public, `.github/workflows/docs.yml` enforces:

- Never runs on PRs; fork PRs never receive environment secrets.
- Secrets live in the `cloudflare` environment, restricted to `main`.
- Split jobs: `build` runs app/dependency code with no secrets; `deploy` holds credentials and runs only Wrangler on the uploaded `docs-site` artifact.
- Wrangler is pinned in `tools/deploy/package.json` and `tools/deploy/package-lock.json` by exact version and SHA-512 hash. `deploy` runs `npm ci --prefix tools/deploy --ignore-scripts` with `cache: false`—no lifecycle scripts, no build-job cache.
- Every GitHub Action is pinned to a full commit SHA; `.github/dependabot.yml` updates monthly after a 14-day cooldown.
- `account_id` is omitted from `apps/docs/wrangler.jsonc` and stored as a masked secret.

Never commit `.wrangler/` (local account state) or `.dev.vars` (local secrets); both are gitignored.

## Use a domain of your own

`apps/docs/wrangler.jsonc` binds `lumen-timeline.studiocyf.app` as a Workers Custom Domain; Cloudflare manages DNS and TLS.

- `studiocyf.app` must be in the same Cloudflare account, with no conflicting CNAME. Don't create the DNS record manually.
- `workers_dev` and `preview_urls` are `false` (no `*.workers.dev` exposure).

Forks: update `pattern` in `apps/docs/wrangler.jsonc` and `DOCS_SITE`. For `*.workers.dev`, remove `routes` and set `"workers_dev": true`.

## GitHub Pages instead

Build with `DOCS_SITE=https://<your-host> npm run docs:build`, upload `apps/docs/dist` via `actions/upload-pages-artifact`, and deploy via `actions/deploy-pages`. GitHub Pages ignores `apps/docs/public/_headers`: `/*.md` and `/llms.txt` use default content types, and `/_astro/*` drops immutable cache headers.
