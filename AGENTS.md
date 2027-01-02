# AGENTS.md

**fazer.ai projects** is a task and project manager built for people and agents alike: the same services behind the web app, REST v1 and MCP. Stack: **Bun + Elysia + React 19 + Tailwind CSS v4**, Prisma/PostgreSQL, i18n and Biome.


This file is the project's instructions for any coding agent: Codex reads `AGENTS.md`, and Claude Code reads it through the import in `CLAUDE.md`, which keeps only what is specific to Claude Code. Keep it under 32 KiB: Codex stops reading project instructions at `project_doc_max_bytes`, 32 KiB by default, so whatever sits past that point never reaches it. A subsystem that needs more than a few paragraphs gets its own file under [`docs/`](docs/), and the section here keeps the rules an agent needs on every task plus the link. A feature's design, its review history and its measurements go in its doc, never here: `tests/scripts/agents-md.test.ts` fails past the budget and a `CLAUDE.md` past 2 KiB, and `tests/scripts/agent-instructions-sections.test.ts` fails on a section outside its closed list.

## Subsystem docs

A doc that was summarized here before opens with an "In short" carrying its load-bearing rules, and the others open with them: read that part before touching the area.

- [`docs/principals.md`](docs/principals.md): humans and agents in one `users` table, agents owned by a person, API keys, `resolvePrincipal()`/`requireScope()`, and never `mode: "insensitive"`. Read before adding any `/api/v1` route or touching auth.
- [`docs/api.md`](docs/api.md): the `activities` table (audit, `/changes` feed and outbox, written inside the mutation's transaction), `Idempotency-Key`, the filter DSL and the views. Read before adding a write or anything that filters tasks.
- [`docs/projects.md`](docs/projects.md): the project tree, `visibleWhere(viewer)`, inherited access through `project_access_paths` and the personal project. Read before touching projects or filtering by project.
- [`docs/jobs.md`](docs/jobs.md): the job queue in Postgres, `claimSeq` ownership, `upsertJob` versus `createJobIfAbsent`. Read before adding a job kind or a planner.
- [`docs/data-model.md`](docs/data-model.md): tasks, statuses, workflows and labels, a whole day stored as 12:00 in the task's zone, `openTaskWhere()`. Read before touching tasks, dates, statuses or labels.
- [`docs/collaboration.md`](docs/collaboration.md): comments, `resolveMentions`, links in a canonical direction, subscriptions and how user markdown renders. Read before touching any of them.
- [`docs/recurrence.md`](docs/recurrence.md): the spec grammar, the engine's invariants and the one roll path. Read before changing how a task completes, reopens or moves its dates.
- [`docs/reviews.md`](docs/reviews.md): review requests, `openReviewWhere()`, `onApprove`, `settleReviews` and the reminders. Read before changing how a task completes, closes, moves or is trashed.
- [`docs/mcp.md`](docs/mcp.md): the MCP server, its credentials, connecting Claude Code and the tool contract. Read before adding or changing a tool.
- [`docs/self-hosting.md`](docs/self-hosting.md): running the app yourself, the graceful shutdown, `background(...)` and the migration rule for zero-downtime swaps. Read before touching shutdown, readiness or a migration a running version still reads.
- [`docs/error-reporting.md`](docs/error-reporting.md): Sentry protocol reports, on only with `SENTRY_DSN`, scrubbed by allowlist. Read before calling `reportError`.
- [`docs/notifications.md`](docs/notifications.md): the outbox dispatcher, the Inbox, preferences, reminders and Web Push. Read before adding a notification kind or scheduling anything per person.
- [`docs/webhooks.md`](docs/webhooks.md): a person's outgoing webhooks, never more than they can read, sent outside the job round. Read before adding an activity action or calling an address a user typed.
- [`docs/attachments.md`](docs/attachments.md): files in a private bucket, visible exactly when the task is, our own SigV4 presign, no bucket I/O in a transaction. Read before touching attachments or the bucket.
- [`docs/forge-files.md`](docs/forge-files.md): a GitHub or Forgejo file link opens inside the task, read with the viewer's own connected account; agents get only the link. Read before touching the card, `/api/forges` or `forge_connections`.
- [`docs/email.md`](docs/email.md): transactional mail providers, boot checks by variable name, `renderEmail`, and the signup and reset codes. Read before sending a message.
- [`docs/auth.md`](docs/auth.md): the house model, account verification, first-run setup, signup control and the allowlists. Read before touching signup, login, setup or roles.
- [`docs/two-factor.md`](docs/two-factor.md): optional TOTP and its per-account budget, a person's and never an agent's. Read before touching the login flow.
- [`docs/passkeys.md`](docs/passkeys.md): WebAuthn; the relying party is `PUBLIC_URL`. Read before touching the ceremony or the challenge tables.
- [`docs/google-oauth.md`](docs/google-oauth.md): Google Identity Services wiring, enable and disable steps.
- [`docs/rate-limiting.md`](docs/rate-limiting.md): the six limiters, their keying, hook order and budgets. Read before touching a limiter, `onError` or the credential routes.
- [`docs/routing.md`](docs/routing.md): `BrowserRouter`, the `serve.routes` carve-out, the dev SPA routes and the static cache policy. Read before touching `src/app.ts` routing or upgrading Elysia.
- [`docs/openapi.md`](docs/openapi.md): Scalar at `/api/docs`, how to annotate a route, the committed spec and its pt-BR texts. Read before adding a route or changing a spec text.
- [`docs/frontend-architecture.md`](docs/frontend-architecture.md): the app shell, the shared components and their contracts. Read before adding a page, a form or a shared component.
- [`docs/theming.md`](docs/theming.md): color tokens, contrast, density and the palette. Read before touching colors or `public/index.css`.
- [`docs/csp.md`](docs/csp.md): the CSP, `FRAME_ANCESTORS`, COOP and the self-hosted fonts. Read before adding an external origin or editing an inline script.
- [`docs/settings-navigation.md`](docs/settings-navigation.md): one navigation for every screen with sections (Settings, the Admin), a column in groups where wide and a list with "←" where narrow, no tabs on top. Read before adding a section.
- [`docs/modals.md`](docs/modals.md): `<Modal>`, the always-render rule and every floating layer. Read before adding a modal, popover, menu or toast.
- [`docs/help-and-tooltips.md`](docs/help-and-tooltips.md): `<Tooltip>` labels, `<HelpPopover>` explains. Read before adding any `?`, tooltip or helper text.
- [`docs/unsaved-changes.md`](docs/unsaved-changes.md): the discard-confirmation guard. Read when a form holds input a user could lose.
- [`docs/pagination.md`](docs/pagination.md): tables paged by number, by default, and the `require-paged-table` lint. Read before adding a table or a list that can grow.
- [`docs/pwa.md`](docs/pwa.md): installable app, service worker and the connection screen. Read before touching `build.ts`, `/sw.js` or code splitting.
- [`docs/frontend-env-vars.md`](docs/frontend-env-vars.md): how a `BUN_PUBLIC_*` variable reaches the browser.
- [`docs/cdn-r2-setup.md`](docs/cdn-r2-setup.md): the optional CDN, a worker on the app's own host in front of `/assets/build/`, filled by `bun cdn:upload`. Read before touching where the build writes a file or its cache policy.
- [`docs/hot-reload.md`](docs/hot-reload.md): what `bun dev` re-runs on every save, and `reloadSlot` for a module-level pool, connection or timer. Read before keeping one in a module variable.
- [`docs/realtime.md`](docs/realtime.md): WebSocket patterns and two Elysia gotchas. Skim before any WebSocket edit.
- [`docs/docs-site.md`](docs/docs-site.md): the product guides in `docs/site/` and `bun docs:check`. Read before changing a guide or a route a guide cites.
- [`docs/i18n.md`](docs/i18n.md): `t()` versus `translate()`, the lint plugins and extract versus check. Read when adding user-facing text.
- [`docs/eden-treaty.md`](docs/eden-treaty.md): `parseDate: false`, never hand-declare API response types, `literalUnion`.
- [`docs/testing.md`](docs/testing.md): the suites, `stubModule`, no wall clock, the layout check, CI and the pre-commit hook. Read before stubbing a module or touching CI.
- [`docs/test-db-isolation.md`](docs/test-db-isolation.md): the dedicated `*_test` database.
- [`HEALTHCHECK.md`](HEALTHCHECK.md): liveness versus readiness. Read before configuring a health check.
- [`docs/bun-version.md`](docs/bun-version.md): why `bun` is a pinned devDependency. Read before bumping Bun.
- [`docs/postgres-18-upgrade.md`](docs/postgres-18-upgrade.md): moving a PG 17 volume to PostgreSQL 18.
- [`docs/bun-compile-segfault.md`](docs/bun-compile-segfault.md): why the image runs `bun src/index.ts` interpreted.
- [`docs/typescript-7.md`](docs/typescript-7.md): why two TypeScript versions are installed on purpose; never collapse them with an `overrides` entry.
- [`docs/applying-the-template.md`](docs/applying-the-template.md): `bun setup` and the steps for a project derived from this one.

## Auth

**The house model:** the first account is born at `/setup` with an email, a password and the setup token (or Google and the token), and every account after it signs in with an email and a password or Google. **Every account has to be verified to use the app**, by `ACCOUNT_VERIFICATION` (`email` or `admin`, no default in production); a pending account has no agent, no membership and no session. `PASSWORD_LOGIN_ENABLED=false` leaves Google and passkeys and needs `GOOGLE_CLIENT_ID`; `EMAIL_CODE_LOGIN_ENABLED` is off unless `true`. `SIGNUP_ENABLED` (default `false`) and `ALLOWED_SIGNUP_*` gate creation only, never login. An agent never signs in: it authenticates with an API key, and every `/api/v1` route goes through `resolvePrincipal()` and `requireScope(...)`. Full rules, including "Account verification": [`docs/auth.md`](docs/auth.md).

## Rate limiting

Six `elysia-rate-limit` instances sit on the root app in `src/app.ts`: global per IP, static assets, a strict one layered on top for the credential POSTs, per API key, per person and a pre-verification one for Bearer requests. The IP-keyed ones key on the resolved client IP (`TRUST_PROXY`, default `auto`, reading only `X-Forwarded-For` from the right and skipping the proxies in `TRUSTED_PROXIES`, default `private`), while a valid key counts under `key:<id>` and a verified session under `user:<id>`. The budgets must be pairwise distinct (`src/config.ts` refuses to boot otherwise), `countFailedRequest: true` is set on all of them, and the `onError` in `src/app.ts` must stay registered after the `.use(limiter)` calls. Every wrong password also counts against the account (20 an hour, 100 a day, `password-budget.service.ts`), on the login and every route that asks for the current password, so a new route that checks a password goes through `checkPasswordWithinBudget`, never `Bun.password.verify` alone. Why: [`docs/rate-limiting.md`](docs/rate-limiting.md).

## Routing

The client uses `BrowserRouter`, and `src/app.ts` serves `index.html` from a catch-all. The `serve.routes` carve-out (`"/api": false, "/api/*": false`), the GET 404 guards before the catch-all, the dev SPA routes on Bun's table and `publicPath: "/"` in `build.ts` must not be removed. On every Elysia upgrade, run the two-probe smoke test before touching the carve-out. Details and the cache policy: [`docs/routing.md`](docs/routing.md).

## API docs (OpenAPI + Scalar)

Scalar at `/api/docs`, dev only, mounted on the API instance with `servers: [{ url: "/api" }]`. Every route uses the builders in `src/api/lib/openapi.ts`: `response: errors(...)` declares error statuses only, public routes opt out with `security: []`, every `/api` error is `{ error: string }`, and every summary and description is a `docText(...)` key. `bun openapi:check` fails when `openapi.json` or `openapi.pt-BR.json` is stale. How to annotate a route: [`docs/openapi.md`](docs/openapi.md).

## Frontend

`ProtectedRoute` is the only place that renders `<Layout>`; every top-level page wraps its root in `<PageContainer>` (lint-enforced). User-level actions live in `<UserMenu>`, form controls are one family (`<Input>`, `<Textarea>`, `<Select>` inside `<FormField>`), keyboard shortcuts go through `useShortcut`, and user markdown renders only through `<MarkdownView>` (never `dangerouslySetInnerHTML`, never `rehype-raw`). A list of tasks is `<TaskListProvider>` + `<TaskBoard>`, and the task panel is a route (`/t/:id`). A list that grows with use is paged by number (`usePagedList` with `<PagedListBoundary>`), and the `require-paged-table` lint refuses a `<table>` outside `<PagedListBoundary>`: a table bounded by construction suppresses it on its own line with `biome-ignore lint/plugin/require-paged-table: <why it stays small>` ([`docs/pagination.md`](docs/pagination.md)). Contracts: [`docs/frontend-architecture.md`](docs/frontend-architecture.md).

Colors are CSS variables in `public/index.css`, each defined for both themes, with contrast held by `tests/client/theme-contrast.test.ts`; never a hardcoded Tailwind color or hex, never a pixel size literal (density scales `--spacing` and `--text-*`). Action buttons carry an icon and a text label. Details: [`docs/theming.md`](docs/theming.md).

## CSP

`src/app.ts` configures `elysia-helmet` with CSP always on (Report-Only in dev), directives in `src/api/lib/csp.ts`. Inline scripts in `public/index.html` are allowed by hash, so **any edit to an inline script needs `bun run build` before a production start**. A new external dependency extends `buildCspDirectives`. Who may frame the app is `FRAME_ANCESTORS`. Fonts are self-hosted and a test keeps `font-src` and the `@font-face` rules in agreement. Details: [`docs/csp.md`](docs/csp.md).

## Development setup

- Before configuring `DATABASE_URL` in `.env`, check for existing PostgreSQL instances by scanning ports (e.g. `ss -tlnp | grep 543` or similar). Use port 5432 as the default, but if it is already in use by another service, pick the next available port (5433, 5434, etc.) and set `POSTGRES_PORT` accordingly in `.env`
- **`bun` is pinned as a devDependency on purpose**, and `packageManager` in `package.json` is what points CI at the same version: keep the two and every `FROM oven/bun` of the `Dockerfile` on the same version (`tests/scripts/bun-version-pin.test.ts`), and never add `[install] peer = false` to `bunfig.toml`. Symptom of drift: `bun run test` prints a different Bun version than `bun --version`. Why: [`docs/bun-version.md`](docs/bun-version.md)

## Common commands

| Command                            | Description                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `bun dev`                          | Start dev server with hot reload (port 3000)                                             |
| `bun build`                        | Build frontend assets to `dist/`                                                         |
| `bun smoke:prod`                   | Boot the production build and probe the document, missing assets and the cache policy (after `bun build`) |
| `bun run test`                     | `test:ci` (unit, real-modules, real-i18n, integration), then the layout check. NOT `bun test`, see below |
| `bun run test:ci`                  | Every suite but the layout check, which runs nightly on main |
| `bun run test:coverage`            | The unit suite with a coverage report, on demand (neither `test:unit` nor CI makes one)  |
| `bun run test:integration`         | Run only the integration suite (needs `TEST_DATABASE_URL`)                               |
| `bun run test:layout`              | Run only the Chromium layout check (needs `TEST_DATABASE_URL` and `bunx playwright install chromium`); runs nightly on main (a failure opens an issue), never in PR CI nor in the release |
| `bun db:test:setup`                | Create and migrate the integration test database                                         |
| `bun lint`                         | Lint with Biome                                                                          |
| `bun format`                       | Format with Biome                                                                        |
| `bun check`                        | Lint + type-check + i18n + the whole test suite: only when the person asks             |
| `bun prisma:migrate`               | Run database migrations                                                                  |
| `bun prisma:generate`              | Generate Prisma client                                                                   |
| `bun i18n:extract`                 | Extract translation keys into the locale files (WRITES)                                  |
| `bun i18n:check`                   | Fail if a locale catalog is out of date, writing nothing (what CI runs)                  |
| `bun openapi:generate`             | Regenerate the committed `openapi.json` and `openapi.pt-BR.json` from the route schemas  |
| `bun openapi:check`                | Fail if either spec is out of date or a text lacks its pt-BR translation (runs in `bun check` and CI) |
| `bun build-check`                  | Type-check only (`tsc --noEmit`, checked again without the cache on a stale one)        |
| `bun pwa:icons`                    | Regenerate the install icons in `public/assets/pwa/` from `scripts/pwa/glyph.svg`        |
| `bun set-admin <email>`            | Name an admin: promotes the user, or creates a credential-less row (with its default agent) their first Google sign-in claims |
| `bun mint-agent-key <handle> --owner <email> ...` | Mint an agent's key from the shell; the owner is required, see `docs/principals.md` |
| `bun jobs list\|retry <id>\|tick`   | Operate the job queue; `tick` runs one round of the runtime, see `docs/jobs.md`          |
| `bun setup [--accept-template-backlog]` | One-shot rename after deriving from the template; refuses while the template has open issues/PRs |

**`bun run test`, never `bun test`.** The bare form is Bun's built-in runner and ignores the `test` package script, so it runs only the unit suite (`bunfig.toml` sets `[test] root = "./tests"`, and the integration tests, the layout check and the real-module tests live outside it, in `integration-tests/`, `layout-tests/` and `real-module-tests/`). That directory layout is what keeps the suites in separate processes. Running one suite is safe, just incomplete; `bun run test` runs all of them.

## Project layout

- `src/api/`: Elysia backend (features/, lib/, middlewares/); `src/api/index.ts` mounts the controllers and the OpenAPI plugin
- `src/shared/`: rules with **no dependency on the application** — no `@/config`, no Prisma singleton, no Elysia. This is what the maintenance CLIs (`bun set-admin`, `bun mint-agent-key`) import: they run on a production box with `DATABASE_URL` and nothing else, and `@/config` throws at module-evaluation time there on a missing `JWT_SECRET`, so a single import of an app service anywhere in a CLI's graph kills the command before it reaches the database. Functions here take the Prisma client as an argument instead of reaching for one. `tests/scripts/cli-app-independence.test.ts` walks each CLI's import graph and fails naming the chain
- `src/client/`: React frontend (pages/, components/, contexts/, hooks/, lib/, locales/)
- `src/app.ts`: Elysia app setup
- `src/config.ts`: Environment config
- `prisma/`: Schema and migrations
- `public/`: Static assets and `index.html`
- `scripts/`: `setup.ts` (template init), `set-admin.ts`, `jobs.ts`, `test-db-setup.ts`, `i18n-extract.ts`
- `tests/`: unit suite, Prisma mocked (`bunfig.toml` points its test root here)
- `integration-tests/`: integration suite, real PostgreSQL, deliberately **outside** the test root, see [`docs/testing.md`](docs/testing.md)
- `layout-tests/`: the Chromium layout check, its own process on the same test database, outside the test root, run nightly on main by `layout-nightly.yml` (a failure opens a `ci-noturno` issue), see [`docs/testing.md`](docs/testing.md)
- `real-module-tests/`: third suite, its own process, for a module that a page-level stub elsewhere replaces but that also needs a test against its own real implementation (from before stubs were scoped to their file) (e.g. `useGoogleSignIn`, stubbed by `LoginPage.test.tsx`/`SetupPage.test.tsx`); deliberately **outside** the test root, see [`docs/testing.md`](docs/testing.md)
- `biome-plugins/`: `.grit` lint rules enforcing template conventions (page container, modal always-render, i18n key shapes)
- `docs/`: subsystem docs, indexed above
- `workers/`: the optional CDN worker (`workers/cdn`, [`docs/cdn-r2-setup.md`](docs/cdn-r2-setup.md))
- `build.ts`: Custom build script with Tailwind plugin

## Encryption

- `ENCRYPTION_KEY` env var is used to encrypt sensitive data at rest in the database (API tokens, secrets, credentials)
- Always use `encryptJson()` / `decryptJson()` from [`src/api/lib/crypto.ts`](src/api/lib/crypto.ts) when writing/reading sensitive JSON to/from Prisma `Json` fields
- The key must be set to a unique, strong value in production (min 32 characters recommended)
- Changing the key will invalidate all previously encrypted data. Plan a migration if key rotation is needed
- Never log, expose in API responses, or include in frontend bundles

## Code style

- Biome for linting and formatting (2-space indent, LF line endings)
- Path alias: `@/` maps to `src/`
- Strict TypeScript
- The Husky pre-commit hook runs Biome on the staged files, the OpenAPI, guides, migrations and i18n checks (the whole-tree lint and the type-check are CI's, and `bun check` runs them by hand; `PRECOMMIT_LIGHT=1 git commit` also skips the OpenAPI, guides, migrations and i18n checks, which the `ci` job runs on every pull request), and only the tests the staged change reaches plus the fences and sweeps (`scripts/test-staged.ts`, fazer-ai/projects#280), leaving `layout-tests/` out unless `PRECOMMIT_LAYOUT=1`; the whole suite runs in CI (the layout check nightly on main), and by hand with `bun check`. Rules in [`docs/testing.md`](docs/testing.md)
- Prefer `Bun.file(path).text()` / `Bun.file(path).json()` over `node:fs` for file reads. The Bun API is idiomatic in this runtime and supports both sync and async patterns cleanly.
- Run the full `bun check` only when the person explicitly asks: the pull request's CI catches the rest
- Only add comments when strictly necessary, never obvious/redundant ones. Comments must have a tag: `// TODO:`, `// NOTE:`, or `// FIXME:`
- **Cursor styles**: `cursor: pointer` is set globally on `button`, `select`, `[role="button"]` in `public/index.css`. Never use `cursor-pointer` on individual elements. Only use cursor utilities for overrides like `cursor-not-allowed` on disabled states
- **Viewport height units**: always use `dvh` (dynamic viewport height), never `vh` or the Tailwind aliases that resolve to `vh` (`h-screen`, `min-h-screen`). On mobile browsers, `100vh` includes the browser chrome (address bar, toolbar) and causes overflow; `dvh` reflects the visible area. Use `h-dvh`, `min-h-dvh`, `max-h-[calc(100dvh-...)]`, `top-[50dvh]`, etc.
- Use the `cn` utility for component classNames. For conditional classNames, use object syntax `cn("base", { "active": isActive })`, not ternary operators
- Add `aria-*` attributes for accessibility on interactive elements
- **Never use the HTML `title` attribute** (the native browser tooltip: unstyled, no touch/keyboard support, inconsistent across browsers, and it collides with our `<Tooltip>`). When a hover/focus hint *labels* a control, use the `<Tooltip>` primitive (`src/client/components/Tooltip.tsx`): `<Tooltip content={hint}><button …/></Tooltip>`. When it *explains* something (a `?` next to a label or heading), use `<HelpPopover>`, see [`docs/help-and-tooltips.md`](docs/help-and-tooltips.md). It wraps a single child via Radix `asChild`, so native elements (`<button>`/`<span>`/`<a>`/`<div>`) go directly inside, but components that don't `forwardRef` (e.g. `<Button>`) need a `<span>` wrapper inside the `<Tooltip>` (see `Sidebar.tsx`). This does NOT apply to the `title` **prop** of components (e.g. `<Modal>`) or the document `<title>` — those are legitimate
- Always check `.env.example` when adding new environment variables to ensure consistency
- A pull request documents its feature in a file under `docs/` (the area's, or a new one), never in this file: here goes at most the rule every task needs, the test that holds it and the link

## Branding

- "fazer.ai" is always lowercase. "fazer-ai" is acceptable in slugs/identifiers. Never "Fazer.ai" or "Fazer.AI"

## UX

- Always consider UX for backend requests: loading states, debouncing, error handling, and user feedback

### Loading states: skeletons over spinners

- **Skeletons are the default** for content that is loading: page data, lists, tables, cards, anything whose final layout shape is known ahead of time. They preserve layout (no content shift when data arrives), communicate the shape of what's coming, and lower perceived latency. Use the `<Skeleton>` primitive (`src/client/components/Skeleton.tsx`): it's a single styled `div`, so compose several to mirror the real layout (`<Skeleton className="h-4 w-32" />`). It carries `animate-pulse`, which the global `prefers-reduced-motion` rule in `public/index.css` already neutralizes, and `aria-hidden` (mark the surrounding region with `role="status"` + an sr-only `t("common.loading")` label so screen readers still get an announcement). See `AdminUsersPage` (stats cards + users table) for the reference usage.
- **`<DataBoundary>` is the chokepoint** for anything that loads ([`src/client/components/DataBoundary.tsx`](src/client/components/DataBoundary.tsx)): it owns the loading / error / empty / content switch so no screen re-implements it. Loading renders a skeleton (generic rows by default, `skeleton={...}` for a distinctive layout) inside the `role="status"` region with the sr-only announcement, so a caller-supplied skeleton stays purely visual. The error branch shows a retry (pass `onRetry`, otherwise the only way out is a page reload) and takes `errorStatus` so a 429 says something more useful than "could not load"; a retry shown in place of the error rather than as `loading` passes `retrying`, which makes Retry busy and disabled. The empty branch takes an `<EmptyState>` through `empty`. See [`AdminUsersPage`](src/client/pages/admin/AdminUsersPage.tsx) for the reference usage
- **Do not nest a `<Skeleton>` inside a `bg-bg-tertiary` shell**: the bars are `bg-bg-tertiary` themselves and vanish. Drop the shell's background and let them read against the card
- **Spinners are the exception, used sparingly**, reserved for: button loading states (`<Button loading>` renders an inline spinner), and the app-boot / auth-resolution splash (`AuthContext` and `ProtectedRoute`, where we can't skeleton the shell yet because we don't know whether to render the app or redirect to `/login`). Both are intentional, not inconsistencies. Reach for a spinner only when there's no meaningful layout shape to stand in for.
- **Don't skeleton sub-perceptible or unknown-shape loads.** A skeleton that flashes for a single frame is worse than nothing. For very fast loads (<~300ms) prefer no indicator; for genuine waits on known layout, prefer a skeleton.
