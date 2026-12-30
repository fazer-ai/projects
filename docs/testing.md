# Testing

## In short

`bun test` conventions, the **two-suite split** (unit runs with Prisma mocked, `integration-tests/` runs in its own process against a real PostgreSQL), and **why a module is stubbed only with `stubModule`** (`tests/utils/stub-module.ts`: complete, since it spreads the real module, and handed back when the file ends): Bun's `mock.module` leaks into every later file of the process (oven-sh/bun#11762), which failed up to 111 tests per `--randomize` seed, so the preload makes a direct `mock.module` throw. Also why **no test may read the wall clock**: complexity is a CPU-time growth ratio (`growthRatio`, n against 32n, an exponent between 0.5 and 1.6, pure functions in a worker with a hang ceiling and their exact result compared), a guard is a count, a UI waits on its condition, fixtures go in bulk. Also the **layout check in a real browser** (`layout-tests/layout.test.ts`, Playwright + Chromium): it fails naming any visible control another element paints over, `pointer-events: none` layers included, since happy-dom has no layout (#97, #194), on every route the app registers (the same file fails on a route neither swept nor exempted in `layout-tests/helpers/layout-pages.ts`, #198) and on the task panel, the mobile drawer and the toolbar's menus; it is **not** in the CI of a PR: it runs once a night on main in `layout-nightly.yml`, which turns a failure into a `ci-noturno` issue, never in the release, in `bun check`, and in the pre-commit hook only with `PRECOMMIT_LAYOUT=1`, when the change reaches what it sweeps. Also the CI, in two flavors with the same jobs, Forgejo Actions (`.forgejo/workflows/`) and GitHub Actions (`.github/workflows/`), each edition carrying the one of its forge: a `changes` job decides whether code changed (`docs/` counts as code here, because tests read it), the suites run as `unit` shards in random order and a `ci` job, and **`ci-required`** (an `always()` aggregator) is the one name the branch protection requires. The Forgejo flavor also skips both suites on a push to main, or on a PR's ready label, when this exact tree already passed on its PR, failing open. The section lists what differs between the two. Also **what the pre-commit hook runs** (fazer-ai/projects#280): the tests the staged change reaches through the import graph or by reading a staged file, the fences and sweeps on every commit, and, for a change that reaches a whole root (`bunfig.toml`, the preloads, `package.json`, `prisma/`), only the staged, direct and fence tests of it, the root itself left to CI; the whole suite is CI's, and `bun check` runs it by hand. Read before stubbing any module, before adding an integration test, before writing a test that measures time, or when a test passes locally but fails in CI with `Export named X not found`.

Conventions and load-bearing gotchas for `bun test` in this template and in projects derived from it.

## Two suites, two processes

`bun run test` runs the suite in separate `bun test` processes: unit and integration, below, plus the real-module and real-i18n ones and, last, the Chromium layout check (`layout-tests/`, its own process on the same test database as the integration one). The two that matter for the split:

| | **unit** (`tests/`) | **integration** (`integration-tests/`) |
| --- | --- | --- |
| `@/api/lib/prisma` | mocked (`setupPrismaMock()`) | the real client |
| database | none; `DATABASE_URL` is deliberately dead | a real PostgreSQL at `TEST_DATABASE_URL` |
| coverage | on demand, `bun run test:coverage` (nothing reads the report, so neither `test:unit` nor CI makes one) | no (Bun cannot merge two runs' reports) |
| no database available | n/a | skips locally, **fails in CI** |

The split is not organizational tidiness. The unit suite runs with `DATABASE_URL` pointed at a dead server and Prisma stubbed in every file that reaches it, the integration suite needs the real client at `TEST_DATABASE_URL`, and a process holds one of those two settings. Before stubs were scoped to their file (see `stubModule` below), sharing a process also meant whichever suite loaded first decided what `@/api/lib/prisma` meant for every file after it, and an integration test that drew the mock passed while proving nothing; `integration-tests/` still refuses to run if it is handed the mock.

**The separation is the directory layout, not a flag.** `bunfig.toml` sets
`[test] root = "./tests"`, so a bare `bun test` cannot discover anything outside
`tests/`; `integration-tests/` is therefore excluded by construction, and is
reached only by naming it explicitly. Note the `./` in `test:integration`: Bun
treats a bare argument as a substring filter against discovered files and only
treats it as a path when it starts with `./`, so `bun test integration-tests`
would find nothing.

```json
"test": "bun run test:ci && bun run test:layout",
"test:ci": "bun run test:unit && bun run test:real-modules && bun run test:real-i18n && bun run test:integration",
"test:unit": "TEST_DATABASE_URL= bun test",
"test:coverage": "TEST_DATABASE_URL= bun test --coverage",
"test:integration": "bun test --timeout 30000 ./integration-tests",
"test:layout": "bun test --timeout 30000 ./layout-tests"
```

```bash
bun run db:test:setup     # create + migrate the test database (reads TEST_DATABASE_URL)
bun run test              # unit, then integration
bun run test:integration  # integration only
bun test tests/api/lib    # any subset: Bun's own arguments, nothing wrapping them
```

`bun run test` chains with `&&`, so a failing unit suite stops the integration
one from running.

### What belongs in `integration-tests/`

Only what a mock **cannot** prove. The mocked suite asserts on values the test
itself handed back, so anything enforced by PostgreSQL is invisible to it:

- constraints and indexes that live in raw SQL rather than in `schema.prisma`: the `LOWER(email)` unique index and the `users_agent_has_no_credentials_check` CHECK are both invisible to `prisma migrate dev`, which regenerates from the schema;
- concurrency: the advisory lock that serializes first-run setup, the conditional `updateMany` that closes the Google-link TOCTOU;
- that the migrations still apply to an empty database at all (`bun run db:test:setup` is a CI step, so a migration that no longer applies from scratch fails the job).

**A test of what a migration does to rows that already exist takes a scratch schema, never a database** (`integration-tests/helpers/scratch-schema.ts`, used by `migration-backfill.test.ts` and `agents-migration.test.ts`). `fresh()` creates a schema in the test database and hands back a handle whose connections have `search_path` set to it alone, so the migration files' unqualified names land there and never in the test database's `public`; `release()` in `afterEach` and `dropAll()` in `afterAll` drop it. On the shared local cluster `DROP DATABASE` forces a checkpoint, measured at one per drop, and one took 44 s with the worktrees' databases on the cluster (#43), past the 30 s integration timeout; a schema is created and dropped in a few milliseconds, forces none, and keeps everything inside the worktree's own test database. A catalog query in such a test filters by `table_schema = current_schema()`, since the test database's own `public` has the same tables. **Who owns a scratch schema is a session advisory lock, not its age.** The helper's maintenance connection takes a lock keyed by the schema's name before creating it and holds it for the schema's whole life, so the lock is held exactly while the run that made it is alive; a run killed with `kill -9` loses its connection and PostgreSQL releases the lock. The first `fresh()` of a run sweeps the schemas under its prefix, in its own test database only, and drops each one whose lock it can take (`pg_try_advisory_lock`): no live owner. One it cannot take belongs to a run still going, concurrent or in another process, and is left alone. So a killed run's schema is gone by the end of the next run of a migration file, and two runs never drop each other's. **Every catalog query in any integration test filters by schema too** (`pg_indexes` by `schemaname`, `information_schema` by `table_schema`): a migration test's schema holds every table and index the migrations make while it runs, and after a kill until the next run sweeps it, and an unfiltered query then counts each index and column twice. `schema.test.ts` and `activity.test.ts` run with such an orphan present (`withOrphanSchema()`, `integration-tests/helpers/orphan-schema.ts`); a new file that reads the catalog calls it too.

Everything else belongs in the unit suite, which is far faster. If the mock ever
reaches this suite, the harness throws rather than asserting against canned
values, so a suite that runs is a suite that talked to PostgreSQL.

**Write the negative control before trusting the test.** Break the production
code the test claims to cover and confirm the test fails. This is not optional
here: the first version of the concurrency test fired 8 concurrent
first-run setup calls (`createInitialAdmin`, the password bootstrap that has since been removed) and asserted exactly one admin existed, and it passed
with `pg_advisory_xact_lock` deleted, because the winner commits before the
losers reach their `count()`. It proved nothing. The test that replaced it holds
the advisory key from outside and asserts the bootstrap (`createInitialAdminFromGoogle` today) blocks until it
is released, which does fail when the lock is removed.

### `TEST_DATABASE_URL` and the dead-URL fence

`tests/setup.ts` points `DATABASE_URL` at `TEST_DATABASE_URL` when set, and at a
dead URL otherwise. The unit script blanks it (`TEST_DATABASE_URL= bun test`) so
the fence holds there: a unit file that forgets to mock Prisma fails loudly
instead of quietly reaching a real server.

It must be blanked to an empty value, not unset. Bun re-reads `.env` in the
process, so removing the key just lets the developer's `.env` put it back; an
explicitly set value takes precedence over `.env`.

The integration suite empties its tables between tests, so the redirect in
`tests/setup.ts` and the provisioning script both refuse any database whose name
does not **end in `_test`**. A substring check is not enough: `contest_db` is a
plausible development database for a project named `contest`. The guard sits on
the redirect rather than in the integration helper, so a test file cannot reach a
non-test database by importing Prisma directly. Details and the two-role question
in [`test-db-isolation.md`](test-db-isolation.md).

The reset (`resetUsers` in `tests/utils/integration-db.ts`) empties `users`, `attachment_attempts` and every table that references one of them, the set a `TRUNCATE ... CASCADE` of the two takes, and restarts their sequences. It locks them as that `TRUNCATE` would and then deletes the rows, because a `TRUNCATE` gives every table and index a new file: about 70 ms on the CI runner against about 3 ms for the DELETEs, twice per test. Deleting with the triggers off takes a superuser, which the test connection is (`test-db-isolation.md`). A test that left more than 1,000 rows behind still gets the `TRUNCATE`, so the next tests never query tables full of dead rows.

Before it, the reset waits for the work the app started past a response and did not
wait for (`backgroundSettled` from `src/api/lib/background.ts`). That work is still inside its own
transaction when the next test starts, holding rows the reset needs while it waits for tables
the reset already locked, and Postgres ends one of them as a deadlock (fazer-ai/projects#471).
App code that fires work without awaiting it goes through `inBackground`, so the reset sees it.

The layout tests run the app as a server in another process, whose leftover work the reset cannot see. They open with `describeBesideServer` instead of `describeIntegration`: when Postgres ends the reset as the deadlock, it runs again, up to five times (fazer-ai/projects#1645). The integration suite does not use it, because there a deadlock names work nothing waited for.

### The attachments bucket (`TEST_ATTACHMENTS_S3_*`)

The attachment tests need an S3-compatible bucket, a local MinIO in practice, and `tests/setup.ts` treats it like the database: with `TEST_DATABASE_URL` set it points the app's `ATTACHMENTS_S3_*` at `TEST_ATTACHMENTS_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` and `_REGION`, and refuses a bucket whose name does not contain `test`, since the tests write and delete objects; in the unit process it blanks all of them, so no unit test can reach a bucket. Without those variables, the tests that need a bucket skip with a warning (`describeWithBucket` in `integration-tests/helpers/attachments.ts`). Setup in [`attachments.md`](attachments.md#local-setup-and-tests).

## A fixture's address is in a reserved example domain

An e-mail address outside the domains reserved for examples may be a real mailbox: `fazer.ai` ones are, some of them name real people, and a generic-looking address at a webmail provider or at a one-letter domain proves nothing. The derived editions publish this tree (the Free on GitHub), and the server's guard refuses a push that carries one, as it refused the first sync of the Pro after fazer-ai/projects#765 (fazer-ai/projects#782 and #791). A fixture, an example in a comment or a doc uses `example.com`, `example.org`, `example.net` (or a subdomain of them) or a reserved TLD (`.test`, `.example`, `.invalid`, `.localhost`). When a test needs several domains (an address outside an allowlist, two people with the same local part, a parser case that depends on the labels), it keeps the labels and swaps the last one for `example` (`ana@gmail.example`, `a+@ana-.example`). The one exception is `prisma/migrations/20260918120000_lowercase_emails/migration.sql`, an applied migration whose checksum Prisma checks.

Any literal holding such an address (a string, a template, a regex, a JSX attribute or text, an object key, a string type) in `src/`, `scripts/` or any test root fails lint (`biome-plugins/no-unreserved-address.grit`). The rule is generated by `scripts/generate-address-rule.ts` from the guard's own reserved list, because Biome's regexes have no lookaround and "not reserved" has to be spelled as the complement of that list. After editing the list, regenerate it with `bun scripts/generate-address-rule.ts > biome-plugins/no-unreserved-address.grit`. A URL or an origin is not an address and stays.

## The pre-commit hook runs the tests near the change, CI runs the rest

The hook (`.husky/pre-commit`) runs `bun biome check --error-on-warnings --staged --no-errors-on-unmatched` (the `lint` script on the staged files only), `bun run openapi:check`, `bun run migrations:check`, `bun run i18n:check` (the reporting spelling: a hook that rewrites the catalogs would leave the repair unstaged) and then `bun scripts/test-staged.ts`, which runs the test files the staged change can reach. The whole-tree lint and `bun run build-check` (`tsc` over the whole tree) are not in the hook since #718: the `ci` job runs both and the merge gate needs it green, and `bun check` still runs them by hand. It used to run `bun check`, the whole suite: 10 to 15 minutes a commit on a loaded machine, and about one commit in three failed on a test the diff did not touch (fazer-ai/projects#280).

**The selection is best effort; the whole suite is the gate.** What keeps a broken test out of main is CI (`ci.yml` runs every root on a PR that is ready, or in the master on the merge queue's dispatch before every merge, and again every night on main, `layout-tests/` every night on main instead, see "Layout is checked in a real browser") and `bun check` by hand, which runs all five, which is what to run before asking for review on a change that reaches far, and after a rebase onto a base that overlaps. The hook is there to catch early what is near the change. A static reading of JavaScript cannot know every path a test touches at runtime, so the selector follows a fixed set of forms, listed below, and a test that reaches a file any other way can be left out of a commit's run; CI runs it.

What the hook runs, decided from the index and never from the working tree (an unstaged edit, an untracked file or an import added only on disk selects nothing; the tests themselves run on the working tree, like Biome):

- **The staged test files themselves**, and every test file that imports a staged file **directly or transitively**: a module between the two counts, and so does a string that names a module without importing it (`stubModule("@/client/x")`). A specifier into the generated Prisma client stands for `prisma/schema.prisma`, and an alias is normalized once expanded (`@/../scripts/lib/x` is `scripts/lib/x`). An `import()` or `require()` of a computed path is followed to its exact module names when its value is one of the forms below, and resolved like a static specifier. A deleted file is still a node, so the tests that import it (and now fail) are selected; a deleted test runs nothing and a renamed one runs at its new path.
- **Every test file that reads a staged file as text**: a doc, a stylesheet, a locale, `openapi.json`, a fixture. In a file under a test root, every string is matched against the index: a path from the root or relative to the file, a directory above it, a path it ends with (`fixtures/source/api.json`), a bare file name (the static half of `${DIR}api.json`) or a glob with a literal first segment. A read is followed back like an import, since a test that reads a module's source may walk its imports too (`cli-app-independence.test.ts` does).
- **The fences and sweeps, on every commit, a docs-only one included**: every `*-fence.test.ts(x)`, every test that lists a directory (`Glob`, `readdir`) itself or through a helper under a test root, and every test with even one read (`Bun.file`, `readFile`, `readFileSync`) whose path is not one of the forms below, however many of its other reads are. They read the tree without naming the file they trip on, which is exactly what a narrow selection would miss, and together they take seconds. Today that makes `pwa-manifest` (its icons are read through a path out of the manifest's JSON), `sticky-section-gap`, `theme-emission` (these two read `package.json` under `node_modules/`) and `cli-app-independence` (it walks the CLIs' import graph by computed paths) always run. In `integration-tests/` and `layout-tests/` a sweep runs only when a staged path falls under the directory or glob it names (the layout check boots servers and Chromium), unless it names nothing the selector finds. Four tests that start dozens of processes each are the exception (`OWN_INPUTS` in `scripts/lib/test-selection.ts`, #669): `projects-sh`, `check-before-stop`, `layout-nightly` and `test-memory-guard` read scratch folders of their own, which the selector took for the tree, and cost minutes per commit on a loaded machine. They run when a staged path is one of the inputs listed for them there, or a file they import, and always in CI. A file name in their text selects nothing. A new read of the tree in one of them goes into its line of that list.
- **Never a whole root** (#750, from fazer-ai/bunfire#582). When the change reaches every file of a root (`bunfig.toml`, `package.json`, `bun.lock`, `tsconfig.json`, `scripts/test-memory-guard.ts`, the preloads and everything they import, read from the staged `bunfig.toml` so a new preload needs no list, reach all five roots; `prisma/`, `prisma.config.ts` and `scripts/test-db-setup.ts` reach `tests/`, `integration-tests/` and `layout-tests/`), the hook prints one line per root saying which staged path reaches all of its test files and that the whole root is left to CI, and runs there only the staged test files, the test files with an import or a read straight into a staged path (one edge, not the transitive closure), the fences and sweeps, and the tests past an unresolved import. It used to run every test file of such a root, so a migration, `src/api/index.ts` or a dependency bump ran the 535 suites on the developer's machine, and on a loaded one UI tests timed out at random, a different set each run, every one green alone, blocking commits whose diff touched none of them (#747, #712). CI runs every root but `layout-tests/` on the PR and the merge gate needs it green; `layout-tests/` runs every night on main (a failure opens a `ci-noturno` issue); `bun check` runs all five by hand, and is the thing to run before review on a change like this.

**A local import the selector cannot resolve is reported and fenced.** Every test that reaches the file holding it runs, in every root, the hook prints the import and the file, and `tests/scripts/local-imports-fence.test.ts` fails on any in the repository, source and tests alike, so a new way of spelling a static path breaks there instead of going unseen. A computed import outside the forms below counts as one. The two helpers whose `import()` loads what their caller names (`stubModule`, the growth worker) are listed in `DELEGATED_IMPORTS` with the reason: their callers already name the module as a string the selector follows.

### The forms the selector follows

- A string, and a template of strings (a query after the name, `${RUNTIME}?reload=${Date.now()}`, loads the same module).
- `import.meta.dir`.
- A `const` holding one of these, and a `const` loop variable over an array literal of them.
- For a read or a listing, also the pieces of one path: a template, a `+`, `join()`, `resolve()`, `new URL()`, a `Glob` with the directory its `.scan()` goes over. One piece naming a file names the path.
- For a read or a listing, also what a name takes inside the file: its declaration, its assignments, what a loop goes over, what each call of a local function passes a parameter, a `test.each` table, the property a destructuring or a `.key` picks out of an object, every `return` of a local function.
- Both branches of a `?:`, both sides of `||`, `??` and `&&`, every element of an array: the path is followed only when each of them is.
- The readers `Bun.file`, `readFile`, `readFileSync` and `createReadStream`, by those names or the one an `import { readFileSync as read }` gives them; the listings `Glob`, `readdir`, `readdirSync`, `opendir`, `opendirSync` and `globSync`.

A value read from a file is content, not a path, and a path built on `mkdtemp`/`tmpdir` reads nothing in the index. A name whose object or array is written after it is declared (a property assigned or deleted, a `+=`, a destructuring target, `push`, `Object.assign`), and an object with a spread, a getter or a computed name after the key, is not followed: a read through it counts as one the selector cannot follow. One evaluator answers reads, listings and computed imports, with either the files of the index a path can name or "not followed", so what decides and the edges the graph gets cannot disagree; `tests/scripts/test-staged.test.ts` checks that over generated expressions.

### Known limits

These the selector does not see, and a test that depends on one is left to CI:

- **A function reassigned after it is declared** (`let target = () => "docs/a.md"; target = () => process.env.DOC!`): the selector reads the first body only.
- **An object changed through another name** (`const alias = paths; alias.doc = ...`): only a write through the name a read uses marks the object as changed.
- **A reader under a name the selector does not know**: one destructured with a rename (`const { readFileSync: read } = await import("node:fs")`), or a package's own function that reads a file it is handed.
- **Reads outside a test root**: code under `src/` or `scripts/` that reads a file at runtime is followed as an import, never as a read, so a test that reaches a doc through the app's own code is selected by that code and not by the doc.

Each root runs in its own process exactly as `bun run test` runs it, with the `bun` the developer's PATH resolves once the project's `node_modules/.bin` (which husky puts first) is taken out, when that `bun` is the pinned version, so a machine that fronts `bun` with a queue for test runs keeps the hook's runs in it; when it is another version, the tests keep the pinned bun from `node_modules/.bin`, outside that queue, because `bun run test` runs on the pinned one: under `scripts/test-memory-guard.ts`, every root with `--timeout 30000` (in CI a unit test has Bun's 5 s, which a loaded machine passes with nothing wrong), the unit-side ones with `TEST_DATABASE_URL` blanked, `integration-tests/` with the `.env`'s test database (still skipped locally without one). The tests run without the `GIT_*` variables git hands a hook: with `GIT_DIR` and `GIT_INDEX_FILE` inherited, a test that runs `git` in a scratch repository acts on the one being committed to (the selector's own tests, before the strip, wrote a `user.email` into the shared repository config and committed on the branch). The index's absolute path goes on as `TEST_STAGED_INDEX_FILE`, which the import fence reads with `readIndex()`, so `git commit -a`, whose index is a temporary one holding the unstaged edits, is fenced on what it commits and not on the ordinary index. It prints how many test files run per root and why (staged, import a staged file, read a staged file, fences and sweeps), and for a root the change reaches whole, the staged path that reaches it and that the rest of the root is left to CI, and stops at the first root that fails. A selection of `tests/` above 50 files runs in several processes, one after the other, each with at most 50 files and under the guard's own limit, and a failure in any of them stops the commit (#1371): in one process, selections of about 180 files passed 3072 MB on a Mac with no failing test. A selection it cannot make (no repository, git failing) fails the commit with `[test-staged] selection failed:`, and so does any failing check before it. `bun scripts/test-staged.ts --list` prints, file by file, exactly what would run (the same list the command gets, never Bun's discovery, so an untracked test runs in neither) and runs nothing.

Measured on the tree of this change, out of 351 test files: a doc runs 34 (the fences and sweeps), a component in the app shell (`src/client/components/OfflineBanner.tsx`) 49, a module everything reaches (`src/api/lib/prisma.ts`) 245, since `src/app.ts` imports every feature and most tests import it. The selection itself takes about a second.

## A module is stubbed with `stubModule`, never with `mock.module`

In Bun, `mock.module(specifier, factory)` mutates the **shared module registry for the whole `bun test` process**. The override is not scoped to the file that registered it, has no teardown (`mock.restore()` does not undo it), and reaches every file that runs afterward in the same process ([oven-sh/bun#11762](https://github.com/oven-sh/bun/issues/11762)). Under `bun test --randomize` that is a different set of files on every seed: at 3992610c the unit suite failed 94, 111, 64 and 58 of its 2,335 tests on seeds 1 to 4, most of them `fresh is not a function` from a `TasksLiveContext` stub without `fresh`, or raw keys from a `react-i18next` stub (fazer-ai/projects#120). The same leak is what used to make the suite green locally and red in CI, since the two discover files in a different order.

**The rule: a test file replaces a module only through `stubModule` (`tests/utils/stub-module.ts`).**

```ts
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1", role: "USER" } }),
});
```

- **The stub is complete.** It spreads the real module and replaces only the exports named in `overrides`, so a consumer that imports anything else gets the real export, and an override the real module does not export is refused by name (a typo would otherwise stub nothing), as is an override set to `undefined` (that takes the export away, the incomplete stub this rule exists to prevent).
- **The stub ends with its file.** The first `stubModule` for a specifier registers an `afterAll` at the file's top level that hands the registry the real module back; Bun runs one file at a time, so no other file ever sees the stub. The real module is taken with `import()`, not `require()`, because for a package the two resolve to different builds (react-i18next's `main` is CommonJS, its `module` is ESM) and handing back the CommonJS copy would leave the app with a second instance.
- **It is `await`ed at the top of the file**, before the dynamic `import()` of whatever consumes the stub. App code is never a static import in such a file: since Bun 1.5 a module stubbed for the first time is evaluated again together with everything an earlier file had loaded on top of it, so a static import can keep the old copy while the code under test gets the new one, on the seeds that run another file of the same area first. `setupPrismaMock()` is a `stubModule` too, so it is `await setupPrismaMock()` and the same rule holds. `tests/stub-order-fence.test.ts` refuses a static import of app code in either kind of file.
- **The restore hands back the module, not what other modules did with the stub.** A module that registers itself through an export when first imported keeps whatever it got: `@/client/lib/i18n` runs `i18n.use(initReactI18next)` once, and under a fake `initReactI18next` the real react-i18next never got an instance, so every later file rendered raw keys (`NO_I18NEXT_INSTANCE`; `SettingsAgentsPage.test.tsx` before `TaskPanelBody.test.tsx` on seed 11). Override only what the file needs; the spread keeps the real export for everything else, and `tests/utils/stub-module.test.ts` fails on any test file that overrides `initReactI18next`.
- Calling it again for the same specifier in the same file (a scenario per test, as in `tests/api/lib/origin.test.ts`) replaces the stub and still restores the real module once, at the end.

**A direct `mock.module` fails the file that makes it.** `tests/setup.ts` calls `forbidRawModuleMocks()`, which replaces `mock.module` in every `bun test` process with a function that throws, naming `stubModule`. That covers a module of ours and a package alike, and it fails the file that wrote the stub, before any of its tests run, instead of failing whichever file runs next on some seed. `tests/utils/stub-module.test.ts` runs the fixtures in `tests/fixtures/stub-module/` in a process of their own: a stub of one of our modules and of `react-i18next` in one file, the real modules in the next, and a raw `mock.module` that must fail.

**Other shared state leaks the same way, and is put back the same way.** The i18next singleton, `window`, `localStorage` and the module-level maps of the app are one per process. A test that changes one restores it before it ends: `tests/api/lib/i18n.test.ts` re-inits the singleton with a foreign catalogue to prove the server does not use it, and puts the previous catalogue back in a `finally`, because left in place it answered `Loading…` to `DataBoundary.test.tsx` and raw keys to every page test after it.

**A DOM prototype a test changes is defined back, never deleted, and the preload checks it.** happy-dom does not lay anything out, so a test stands in a width or a `getBoundingClientRect` on `HTMLElement.prototype` or `Element.prototype`. Where the real one lives varies: `clientWidth`, `clientHeight` and `offsetWidth` are own properties of `HTMLElement.prototype`, while `scrollWidth`, `scrollTop` and `getBoundingClientRect` come from `Element.prototype`. So `delete` on the stand-in is right for some and takes happy-dom's own getter away for the others: `ProjectPage.test.tsx` deleted its `clientWidth`, every later file read `undefined`, and the Gantt's day window went NaN on 8 of 15 seeds with `RangeError: Invalid Date` (fazer-ai/projects#151). Keep the descriptor from `Object.getOwnPropertyDescriptor` and define it back when the test ends. `tests/setup.ts` calls `guardDomPrototypes()` (`tests/utils/dom-guard.ts`), which snapshots the own properties of `Node.prototype`, `Element.prototype` and `HTMLElement.prototype` and, after every test (once the file's own `afterEach` ran), puts back anything left changed and fails that test naming the file and the property. A stand-in therefore lives in a `beforeEach`/`afterEach` pair or a `try`/`finally` inside one test, never across a whole file.

**A faked clock is put back in the test that faked it, and the preload checks it too.** `setSystemTime(date)` and `jest.useFakeTimers()` change the one clock of the process, so a file that leaves either on hands every later file a date years off, a clock that does not move, or timers that never fire (fazer-ai/projects#155). `tests/setup.ts` calls `guardClock()` (`tests/utils/clock-guard.ts`) next to `guardDomPrototypes()`. It knows who faked the clock: `setSystemTime`, `useFakeTimers` and `useRealTimers` are wrapped (the `bun:test` export through the preload's own `mock.module`, which is why `guardClock()` runs before `forbidRawModuleMocks()`, and the `jest`/`vi` methods by assignment), and each call records the file (`Bun.main`) and whether it ran inside a test or at file level. A clock faked inside a test and still fake after it fails that test. A clock a file fixes for itself in a `beforeAll` and puts back in its `afterAll` is legitimate and passes. A system time or timers a file leaves fake reach no other file, because since Bun 1.5 Bun puts both back between two test files, and nothing is reported (`tests/utils/clock-guard.test.ts` fails if a later Bun stops doing it). The API clock, below, is ours: one still pinned when the next file loads is put back before any code of that file runs, its `beforeAll` included, and the file that pinned it is reported when the process ends, failing no test of the innocent one. A preload's `beforeAll`/`afterAll` run once per process, not per file (measured), so that point is seen through `onTestFileLoad` (`tests/utils/test-file-load.ts`): Bun loads each test file when its turn comes, after the previous file's `afterAll`, and an `onLoad` plugin for test files runs right then (measured on Bun 1.4.2, with `--randomize` too). What the last file leaves is put back and reported when the process ends. `setSystemTime(date)` freezes `Date.now()` (measured on Bun 1.4.2), so a clock that does not move while `performance.now()` does is a faked one, whatever date it reads, the present included; it is tracked as a state, never against a reference taken from the clock. If a Bun release makes a set time tick, the guard's own fixtures stop being caught and `tests/utils/clock-guard.test.ts` fails. Fake the clock in a `beforeEach` and put it back in the matching `afterEach` (or a `finally`), as `TaskBoard-gantt.test.tsx` and `useLiveResource.test.tsx` do. **The API clock follows the same rules** (fazer-ai/projects#187): `clock.now` in `src/api/lib/clock.ts`, which every calendar-relative answer reads (`today` in GET /me and in filters, `hoje`/`amanhã` in task dates), is pinned by assigning it, so the guard turns the property into an accessor that records who assigned it, reads whether it is pinned from the value itself (is it still the real function), and puts it back the same way; a file that left it at 2026-12-01 failed six tests of other files in #92. Pin it through the helpers that restore it (`pinClock`/`releaseClock` in `integration-tests/helpers/search.ts`, or `setClock` with `afterEach(restoreClock)` from `integration-tests/helpers/clock.ts`).

**State the app keeps for the tab is put back after every test, in `tests/setup.ts`.** A client module that holds something for the whole tab holds it for the whole `bun test` process, so the preload's `afterEach` clears each one: the "Cobrar" holds (`clearNudgeHolds`), the comments a test posted (`clearPostedComments`), whether requests fail (`resetConnectivityForTests`), whether an update was announced (`resetPwaUpdatesForTests`) and React's pressed mouse (`releaseMouse`, `tests/utils/mouse-release.ts`). The last three are fazer-ai/projects#548, each found on a seed: a move that failed with "Failed to fetch" left the connection failing and the next test's first answer told every reconnect listener, so a board grouped by assignee read its statuses twice (seed 424242); an update announced in one test was shown by the next updater mounted (seeds 1, 3 and 7 of `ServiceWorkerUpdater.test.tsx`); and a `mouseDown` with no `mouseUp` left react-dom's own flag set, which silences every later `onSelect`, so MarkdownEditor's mention list never searched (seed 7). The offline store and the offline queue (`setAnswerStoreForTests`, `resetOfflineQueueForTests`, #1364) are put back as each file loads instead, since a file installs its store once, at its top level. A new module of that kind gets its reset there, and a test that runs two fixture files in one process (as `tests/client/lib/connectivity.test.ts`, `tests/client/lib/pwa.test.ts` and `tests/utils/mouse-release.test.ts` do) proves it.

**Check a change to the suite with `--randomize` on several seeds** (`TEST_DATABASE_URL= bun test --randomize --seed=N`), besides running each file you touched on its own.

### Why `real-module-tests/` and `real-i18n-tests/` exist

Before `stubModule`, a stub and a test of the real module could not share a process, so the file that needed the real module moved to a directory outside the test root with its own script. `real-module-tests/` holds `useGoogleSignIn.test.tsx` (the real hook, which `LoginPage.test.tsx` and `SetupPage.test.tsx` stub), run by `test:real-modules`; `real-i18n-tests/` holds `TaskPanelSections.test.tsx` (real interpolated translations, which several unit files stub), run by `test:real-i18n`. Both are chained into `bun run test`. With stubs scoped to their file they no longer need to be apart, and they stay where they are only because moving them back is not needed for anything.

**Do not write a custom runner to do this.** An earlier version of this template
shipped a `scripts/test.ts` that globbed the test files, split them into isolated and
shared groups, and spawned `bun test` for each. It was deleted, and the reason is worth
keeping: the runner has to forward the developer's arguments to two child processes,
and that means reimplementing Bun's CLI semantics. Six successive bugs came out of that
one requirement, each introduced by the fix for the previous one:

- a filter meant for the unit suite was forwarded to both children, pulling integration
  files into the mocked process (the exact failure the split exists to prevent);
- Bun accepts both `--timeout=1` and `--timeout 1`, so a flag's *value* cannot be told
  from a filter by shape, and any hand-maintained list of value-taking flags goes stale
  on the next Bun release;
- per-process flags (`--watch`, `--bail`, `--coverage`, `--reporter-outfile`) mean
  different things when applied twice.

Two package.json script lines have none of those failure modes, and `bun test <args>`
keeps working unwrapped for any subset. The cost is that `bun test` alone runs only the
unit suite, which is why `bun run test` is the documented entry point.

## Layout is checked in a real browser (`layout-tests/layout.test.ts`)

happy-dom has no layout: every box is 0 by 0, so nothing in the unit suite can see one element painted over another. Two of those reached the screen and were caught by eye (#97, then #194: the first group header's sticky strip, 16px from `md`, over the bottom of the toolbar on My tasks). `layout-tests/layout.test.ts` boots the dev server against the test database (the same way `bun dev:smoke` does, with `JOBS_ENABLED=false`), seeds a person, a project with tasks in every My tasks section and in more than one status, a saved view and an OAuth client, opens Chromium through Playwright, and visits every route the layout table sweeps at 390, 768 and 1280px in both themes. On each, `occlusions()` (`layout-tests/helpers/occlusion.ts`) hit-tests five points 1px inside every visible control and fails naming the control and what paints over it.

**Every route the app registers is swept or exempted, and the same file enforces it (#198).** The routes live in one element, `appRoutes` (`src/client/routes.tsx`), which `App` renders inside `ViewRoutes`. The first block of `layout-tests/layout.test.ts` reads that tree through react-router's `createRoutesFromChildren` (so a path built from a constant counts and a route left in a comment does not) and fails naming any route that `LAYOUT_ROUTES` (`layout-tests/helpers/layout-pages.ts`) neither sweeps nor exempts, and any entry the app no longer registers. Each sweep entry says how to reach the page from the seed and which text proves its data rendered; each exemption says why, and today they are all redirects. Those tests need neither Chromium nor the database, and sit beside the sweep so the one command a developer runs for the layout check also fails on a page it does not cover; a new page fails until it gets one or the other. Each interaction is its own test.

**Two servers, because which signed-out screen exists is decided at boot.** The users table is emptied before the file's hooks, so the first server boots in first-run setup and sweeps `/setup`; the second boots after the seed created a person and sweeps everything else, `/login` included.

**What opens on a click is swept too, but only where it has a page's worth of layout:** the task panel over My tasks, the mobile sidebar drawer at 390px, and the toolbar's search and Display menu (the row #194 broke). Modals are left out on purpose: Radix portals holding plain forms, where this bug class has not shown up, and 30-40 click scripts would cost more in upkeep and CI time than they catch. Each interaction waits for what it opened, then for every finite animation to finish (a layer still fading in sits near opacity 0, and its controls would be skipped as invisible).

- **It turns `pointer-events` on for everything first.** The layers that cause this are decorative and usually `pointer-events: none` (the strip in #194 is), and `elementFromPoint` looks straight through those. A hit only counts when the box on top paints at that point (a background on itself or a pseudo-element, or an image) and sits above the control there, so a transparent wrapper is not an occlusion.
- **Only the active layer is examined.** With a dialog open (the task panel, the drawer, a popover) only the topmost open dialog is examined, and nothing inside an `aria-hidden` or `inert` subtree. Not `aria-hidden` alone: Radix spares from it every ancestor of an `aria-live` region, and the app root holds one, so the page behind the task panel is not marked. An open popover covers what is under it by design.
- **A label around a hidden input is the control.** Each segment of a `SegmentedControl` is a label around a transparent radio that covers it; the label is what is examined.
- **What it leaves alone, on purpose:** a control nobody can see (`visibility: hidden`, opacity 0 on it or an ancestor, an `sr-only` element clipped to nothing), a point an ancestor's overflow clips away (measured at the padding box, inside the border: a tab with `-mb-px` in a tab bar with a bottom border has its last pixel cut off, not covered), a point outside the viewport, a glyph the control's wrapper draws inside it, and a sticky element that is actually stuck. The first `describe` pins each of those on fixtures, plus the #194 shape, so the detector cannot quietly stop catching anything.
- **An open of the task panel waits on the panel having loaded, with no ceiling of its own (#316).** The task's detail carries `data-task-loaded` with the task's id, rendered only once the task arrived, and `taskPanelLoaded()` waits on it with `timeout: 0`; a control the detail renders is then read at once (`inLoadedPanel()`), since it comes in the same commit. A ceiling per open (15 s) was a budget, and a slow CI runner spent it on one of the toast test's eight opens. A panel that never loads still fails, at the test's own timeout, which is a ceiling on a hang. `LAYOUT_CPU_THROTTLE=<n>` runs the page's main thread `n` times slower (Chromium's CPU throttling, the DevTools one) in the toast test and in the check of the modals that load on open, to reproduce a slow runner locally: the toast test passes at 60, and the modal check reproduced its release failure at 8 (fazer-ai/projects#612).
- **Only the page as loaded.** A stuck header legitimately covers rows once the list scrolls, so scrolled states are not swept.
- **The toast has a file of its own** (`layout-tests/toast.test.ts`, fazer-ai/projects#1417, from fullstack#1084): no screen shows every kind of toast, so it bundles the app's `ToastProvider` and styles into a page and raises them there, to prove where the button goes, that a long word stays inside the card and that a double click runs the action once.
- **A test that runs out of time fails alone** (#1144, from fullstack#794). When a test passes Bun's per-test timeout, Bun ends it by killing every child process of the test process, not only the test's own (measured on Bun 1.4.4 and 1.4.5), and that is the shared Chromium, the layout servers and the frame servers: one slow test used to fail every test after it with `browser has been closed`. `layout.test.ts`, `frame-ancestors.test.ts` and `toast.test.ts` therefore register their tests through `deadlineTest` (`layout-tests/helpers/deadline.ts`). A test's last argument is still its own budget, and without one it is the 30 s of `test:layout`. At that deadline the helper closes the contexts the test opened in the shared browser and every browser it launched through `owns`, waits up to 5 s for the body to unwind, and fails the test with the deadline in the message. Bun's own timeout is set 20 s later and only fires for a body that ignores all of that. `layout-tests/deadline.test.ts` proves it in a `bun test` of its own, on a fixture (`helpers/deadline-fixture.ts`).
- **Chromium is required.** Locally, `bunx playwright install chromium` once; without it the file skips. In CI it fails instead (`layout-nightly.yml` installs it), for the same reason the database does.
- **Where it runs: once a night on main, and on your machine when asked; never in a pull request's CI, in the release, nor in the default pre-commit.** Its own root, `layout-tests/` (`bun run test:layout`), keeps it out of `bun run test:integration` and of `bun run test:ci`. It runs in **`layout-nightly.yml`** (in `.forgejo/workflows/`, and in `.github/workflows/` for the GitHub flavor) every night at 06:00 UTC (03:00 in São Paulo) on main, and by hand with `workflow_dispatch`, as in the template (fullstack#705, #711). A scheduled run first asks whether main moved a file the sweep can reach since the commit the last successful run of the workflow covered (a sweep that passed, or a gate that found nothing to sweep), or, with no such run on record, in the last 25 hours. The sweep boots the whole app on a real database, so the gate names what cannot reach it (documentation, the other roots' test files and fixtures, `deploy/`, `licensing/`, `tooling/`, `workers/`, the other workflows) and every other path sweeps, a new directory included (fazer-ai/projects#845). `tests/scripts/layout-nightly.test.ts` runs every tracked path through the gate and asks the import graph of `scripts/lib/test-selection.ts` that none it skips reaches a layout test. When nothing did, and no failure issue is open, the run ends green without starting Chromium. Every doubt sweeps, and a manual run always sweeps: a lookup that fails, a run entry the lookup cannot read, a branch whose runs all ended without success (a first sweep that failed and never reached an issue leaves that behind, fullstack#708), and a rerun with no successful run on record, since a rerun takes the failed run it retries out of the history (fullstack#873). A manual run (`workflow_dispatch`) sweeps any branch, and reports to an issue only on main. Main's scheduled and manual runs share one concurrency group, queued and never cancelled, and a manual run on another branch has a group of its own, so on GitHub it cannot replace a pending scheduled run (fullstack#708). The steps are inline in this one workflow, never a reusable `uses:` call (one ran as a skipped inner job under a caller that published `success` on Forgejo, fullstack#660), and `tests/scripts/layout-nightly.test.ts` holds that no other workflow, the release included, runs the sweep. Locally it runs in **`bun check`** and `bun run test`, which end with it, and in the **pre-commit hook** only with `PRECOMMIT_LAYOUT=1` (in the shell or in `.env`), and then when the staged change reaches what it sweeps (it imports `appRoutes`, so any change under the client's import graph selects it). It is off in the hook by default, as in the template (fullstack#653): on a machine with the browsers the sweep was most of a commit, and on one without them it skipped anyway, so the same commit behaved differently per machine.
- **A failure on main becomes an issue.** The last step of the sweep job runs `bun scripts/layout-issue.ts report` (`scripts/lib/layout-issue.ts`, unit-tested against a stand-in forge API in `tests/scripts/layout-issue.test.ts`) and reads the log on its own runner: Forgejo's runner sends a job's outputs only when the job succeeds, so a failed sweep job cannot hand its log to another job (fullstack#710). A `report` job covers a sweep job whose steps never started, and a `report-gate` job a failed gate. A red run opens one issue titled `Nightly layout sweep failing on main`, with the labels `type/Bug` and `ci-noturno` (created when missing), the link to the run, the commit and the names of the failed tests read from the `(fail)` lines of the log, or comments on the one already open; the first green run comments `passes again at <commit>` and closes it. The two fallback jobs have no log, so their issue names the job that failed instead of tests: the gate, whose run never started the sweep, or the `layout` job. When a fallback job cannot install Bun, `node scripts/layout-issue-fallback.mjs` reports instead, on the Node every runner has for its JavaScript actions, with the same title, labels and marker, so the next Bun report takes the issue over (fullstack#708). The issue is looked up first among the open issues labelled `ci-noturno`, a filter both forges apply on the server, so a repository with more open issues than the pages the reporter reads still finds it, and labels match in any case. A run the issue already links gets no second comment, but still adds back a managed label the issue lacks and finishes a body update that failed after its comment, and a rewritten body keeps a `First reported in` line with the run that opened the issue, so a rerun of that run still finds itself (fullstack#872). The issue is recognised by a marker in its body and by its author, the job token's account, never by its title, and a run of a commit that is no longer the tip of main touches no issue. `type/Bug` puts it in the backlog the autonomous loop picks from. To test that path, run the workflow by hand on main with `force_failure` on (`forja workflow run layout-nightly.yml --ref main -f force_failure=true`): the job fails right after the checkout with one made-up failed test and opens the issue like a real failure would, and a manual run without the input then sweeps and, green, closes it. The issue it opens is real and wakes the loop, so use it only to prove the path. The Pro gets the same workflow through the derive and reports to its own repository.
- **Why it left the pull request CI: cost.** The sweep was the longest job of a PR run that reached the screens. A screen a merge breaks now shows up the next morning as an issue, and `PRECOMMIT_LAYOUT=1` or `bun run test:layout` gives the red before the merge to whoever asks for it.
- **It left the release in December 2026** (fazer-ai/projects#1138, as in fazer-ai/collab#1887). The image workflow used to call it (as `layout.yml`, since deleted) before any upload, CDN worker or image, and a red sweep on the released ref held releases back. The release now publishes without it, `release-gate` alone decides whether an event publishes, and a screen a merge breaks is the next morning's issue like any other. `tests/deploy/release-workflow.test.ts` keeps the sweep out of the release and every publishing job behind `release-gate`.
- **Seeding goes through Playwright's HTTP client, not `fetch`.** The preload installs happy-dom's `fetch`, which drops a `cookie` header the way a browser would.

## CI

In the Free edition, the workflows run on GitHub Actions, from `.github/workflows/`: the GitHub flavor of the CI ("The GitHub flavor" below), with the jobs and the steps of the Forgejo workflows the project is developed with. `.github/workflows/ci.yml` has five jobs, and one of them carries the only name that means "this PR may merge". The Chromium layout check is not one of them: it runs every night on main, and not in the release (see "Layout is checked in a real browser" above).

- **`changes`** lists the files the PR or push changed and decides whether code changed. Prose is what no test reads, spelled by a shell `case`: `.claude/*` (but `.claude/hooks/` and `.claude/settings.json`, the Stop hook that `tests/scripts/check-before-stop.test.ts` runs) and the Markdown at the root of the repository (`README.md`, `HEALTHCHECK.md`), but `AGENTS.md` and `CLAUDE.md`, which `tests/scripts/agents-md.test.ts` reads; every other path is code. A prose path the change removes (deleted, or the old name of a rename) that `AGENTS.md` still links at the head is code too (`HEALTHCHECK.md` is one), since the change breaks that link without touching `AGENTS.md` and only `agents-md.test.ts` in the suite sees it (fullstack#787). Removing any other prose file stays prose. `docs/` is code here, unlike in the template, because tests read it (the docs fences), and so are the Markdown fixtures under `tests/` and `LICENSE`. A rename counts both names, so moving a file from `src/` into `.claude/` still runs everything. Every doubt counts as code: a manual run, the nightly run, a push that is not a fast-forward, a base commit that is missing, a listing that fails or comes back empty. The step never ends red, because a red `changes` would skip the suites and leave the PR with nothing measured.
- **`unit`** runs the unit process as a matrix of four shards under the memory guard (`scripts/test-memory-guard.ts`, fazer-ai/projects#118), as `bun run test:unit` does locally (below).
- **`integration`** runs the integration suite as a matrix of five shards, in a random order on every run (`integration seed: N (replay: ...)` is the first line of its step, fazer-ai/projects#539). Each shard has its own PostgreSQL service and its own MinIO container, started on the job's network under the name `minio` (`TEST_ATTACHMENTS_S3_ENDPOINT=http://minio:9000`) and removed at the end, because the attachment tests need a bucket and a service container cannot pass MinIO its `server /data` arguments. The container's name carries the run, the attempt and the shard, since every shard of a run shares the runner host's Docker daemon.
- **`ci`** runs lint, the type check, i18n and OpenAPI checks, the dev and production smokes, then the real-module and real-i18n suites. It has no database and no bucket of its own: the integration suite moved to its own job.
- **`ci-required`** (the Free's GitHub flavor) runs `always()`, needs every other job, and fails when any of them failed or was cancelled, when `changes` did not succeed, when a suite was skipped although code changed, and on a draft. On a prose-only PR the suites are skipped on purpose and `ci-required` is green.

The workflow has no `paths` or `paths-ignore` filter, and it must not get one back. A filter stops the workflow from starting at all, and a required check that never appears blocks the merge exactly like a red one: fazer-ai/agents needed `--admin` merges twice for docs-only PRs. Starting always and letting `changes` decide costs one short job on a prose PR.



### The GitHub flavor

In the Free edition, `.github/workflows/` is the repository's CI: `ci.yml`, `docker-smoke.yml` and `layout-nightly.yml` keep the jobs, the steps and the commands of their Forgejo twins in the project's own forge, and `publish_github_package.yml` is the twin of its image workflow. What differs from the Forgejo flavor:

- **A push to main runs the suites again** in the Free, since a public repository's GitHub minutes are free. `ci-required` needs `changes`, `unit`, `integration` and `ci` only.
- **Drafts are GitHub's.** A PR workflow listens to `ready_for_review`, never to `edited`, and reads `github.event.pull_request.draft`.
- **A job runs on the runner itself.** A service publishes its port (`5432:5432`) and answers on `localhost`, MinIO is started with `-p 9000:9000`, and `docker-smoke` boots the image on the host's network and probes `localhost:3000`.
- **The image goes to `ghcr.io/<owner>/<repo>`** (`ghcr.io/fazer-ai/projects` for the Free) with the job token, on GitHub's `released` event (no `release-gate`: the version stamp, ahead of every build and push, fails on a tag that is not a version), with both architectures built natively (`ubuntu-latest` and `ubuntu-24.04-arm`), GitHub's own artifact actions and the `type=gha` cache. Like the Forgejo release, it does not run the layout check.
- **`permissions` is declared**, where GitHub enforces it: the release's token gets `packages: write`, and in `layout-nightly.yml` only the jobs that report write issues. The Forgejo flavor declares none, since Forgejo ignores the field.




### `ci-required` is the required check

In the Free edition, the branch protection of `main` requires the `ci-required` check, and only that one, with no direct push and squash merges. The one exception is the mirror's `Sync free` commit, which the master pushes straight to `main`: the protection is a ruleset, and a team holding only the account that owns the mirror's token has "Always allow" bypass on it, covering both the pull request rule and the status check, and nobody else does. Never require `lint + type-check + test`, a `unit (shard …)` or an `integration (shard …)` check: they are skipped on a prose-only PR (and a skip is published as a success, so requiring them proves nothing), and a shard's name changes with the shard count. Renaming the aggregator or the workflow means changing the required context in the same move, or every open PR blocks. A derived project sets the same rule when it is created.

### Shards, order, and no `--parallel`

The `unit` and `integration` jobs are matrices over `matrix.shard`, four and five shards, with `fail-fast: false` so one red shard does not cancel the others. Each entry spells its total (`"1/4"`) because Forgejo has no `strategy.job-total`: the server named the job `unit (shard 1/)` and the runner passed `--shard=1/`, which failed the job on fazer-ai/collab. A test holds the entries to `k/N` with N the number of entries. Coverage is not made in CI (`bun run test:coverage` makes it on demand), since Bun cannot merge shard reports. The real-module and real-i18n suites are not sharded: they are short next to the other two.

**Files are spread by their measured time, not by count.** Each step passes `--timings=test-timings/<suite>.json`, a map from file to milliseconds (`{"version":1,"files":{...}}`), and Bun places the files so the shards' sums come out even; a file missing from the map gets the median. Without it the split is by file count, and one heavy file can leave a shard several minutes behind the rest. The maps live in `test-timings/`, at the root, because the Pro edition drops all of `.github/` and still runs the Forgejo workflow. They were taken from the per-file times of a full CI run; refresh them when a shard drifts well past the others, with `bun run test:timings:unit` and `bun run test:timings:integration` (both under the memory guard; the second needs `TEST_DATABASE_URL` and the whole `TEST_ATTACHMENTS_S3_*` bucket, refuses to start without them and runs with `CI=1`, so a database or a bucket that does not answer fails the run instead of skipping files, which would be recorded as instant). Both write to a `.new` file and move it into place only when the run passed, so a red run never leaves a half-written map. Times measured on a laptop are lower than the runner's, which does not matter: only their proportions decide the split.

**How the counts were chosen.** On run 21650 of main, before the split, the unit job took 543 s (474 s of test files) and the `ci` job 757 s, of which about 610 s were the integration suite's files, run after lint, the type check and both smokes. Each shard pays a fixed cost (checkout, install, and for an integration shard the database, the migrations and MinIO) of one to two minutes, so a count past the point where a shard's tests take about as long as that cost buys almost nothing. Four unit shards and five integration shards leave each one about two minutes of tests. To change a count, change the one `shard:` line of the job; the job name, `--shard=k/N` and the aggregator's check of every shard follow from the entries.

**The prerequisite for a second shard is order independence**, so the `unit` job runs in a random order on every run: it draws a seed, prints it with the command that replays it (`unit seed: N (replay: ...)`, the first line of the step), and runs `bun test --randomize --seed=N` (fazer-ai/projects#548). A red `unit` job that the same commit passed before is an order dependence until shown otherwise: replay the printed seed, and "Diagnosing a failure that depends on the order" below is the checklist. `bun run test:unit` keeps the fixed order, so a local run reproduces only with the seed. The integration suite runs the same way in the `ci` job (fazer-ai/projects#539), and `bun run test:integration` keeps the fixed order too.

**Never `--parallel` on a small runner.** fazer-ai/agents measured 257 s with `--parallel` against 187 s serial on a 4 vCPU runner: the workers compete for the same cores and each pays its own preload. Shards on separate runners are the way to buy time back.

## The integration suite's 30s timeout

Every test and hook in `integration-tests/` runs against a real PostgreSQL that several worktrees
share while testing locally, and plain lock contention (a concurrent `CREATE`/`DROP DATABASE`, a
`TRUNCATE` waiting behind one) has measured past Bun's 5s default with no bug in the code under
test (fazer-ai/projects#35: a `DROP DATABASE` measured at 12s; separately, two *ordinary*
integration tests with no database-creation hook of their own tripped the same 5s default under
the same contention). Two mechanisms close this, for different invocation shapes:

- **`tests/setup.ts` calls `setDefaultTimeout(30_000)`** (from `bun:test`), gated on
  `TEST_DATABASE_URL` being set. This preload runs before every `bun test` process, so it covers
  running a single integration file directly — `bun test ./integration-tests/<file>.test.ts`, the
  pattern this doc recommends above for isolating a failure — and the *first* file of any
  multi-file run.
- **`test:integration` also passes `--timeout 30000`** on the CLI. This is not redundant:
  measured on Bun 1.4.2, a `setDefaultTimeout()` call made from a preload only takes effect for
  the first test file in a multi-file `bun test` run; every subsequent file silently reverts to
  the 5s default. `bun run test:integration` runs a dozen-plus files in one process, so without
  the flag only the first would be protected. The CLI flag configures the process once and has no
  such per-file reset, so it covers every file the script runs.

Together the two cover: the full suite via `bun run test:integration`, and any single integration
file run directly. **The one case they do not cover is naming two or more specific integration
files directly, bypassing the script** (`bun test ./integration-tests/a.test.ts
./integration-tests/b.test.ts`): the second and later files still get the 5s default (measured).
Run the whole suite via the script instead of hand-picking several files if you need the raised
timeout; there is no per-hook workaround here that would not mean adding an explicit timeout to
every hook and test in the suite individually, which the class-wide flag makes unnecessary for
every invocation shape that matters day to day.

A test that is genuinely stuck still fails, just at 30s instead of 5s. The unit suite
(`test:unit`, `TEST_DATABASE_URL` unset) keeps Bun's 5s default on purpose: it mocks
`@/api/lib/prisma` and never touches Postgres, so a test that actually hangs there is a real bug
and should fail fast.

## No test may depend on the machine being idle

Several worktrees commit at once on the same machine, each running its hook and often the whole `bun check`, and a test that reads the wall clock fails there with no bug in the code under test (fazer-ai/projects#96: `544 ms vs 500 ms` on a load average of 70 to 150). The rules:

- **Complexity is a growth ratio, not a budget.** A test that guards against quadratic or catastrophic cost uses `growthRatio` (`tests/utils/growth.ts`): the CPU time of the test's own thread (`process.threadCpuUsage`, so neither other processes nor the JIT's and GC's threads count) at `n` and at `32n`, each sample repeated until it has spent 5ms of CPU (a call of a fraction of a millisecond is mostly rounding), best of three after a warm-up. Linear code grows about 32 times, quadratic about 1,024, and `LINEAR_GROWTH` accepts an exponent of 0.5 to 1.6 (5.7 to 256), about twice away from both the worst linear case measured (118) and a quadratic pass that is still small at `n` (over 400). The upper bound is what a quadratic pass fails; at 8 times a quadratic pass that is still small at `n` grew only 32 to 42 times and slipped past a limit of 32. The lower bound is what a fixed cost fails, such as a regex whose backtracking JSC cuts off at the same step count at any size. The climb to `32n` stops at `4n`, `8n` or `16n` once the exponent is already past 1.75, so a heavy quadratic fails in seconds instead of running a whole call at the large size. Pick sizes that stay on the same side of every guard, or the ratio compares two different code paths. Each such test must still fail on a mutation that makes the code quadratic.
- **A pure function under a complexity test runs in a worker, with a hang ceiling, and its exact result is compared.** A synchronous exponential blowup never yields, so Bun's per-test timeout cannot stop it and the runner hangs; `measureGrowthInWorker` terminates the worker past `HANG_CEILING_MS` (30s, a ceiling on a hang, never a budget) and fails with "did not finish within 30s: super-linear blowup". The cases live in a module the worker imports by path (`tests/shared/markdown-growth-cases.ts`), each with its expected result at a size, compared at both sizes: a cut-off regex fails its match, which changes the result even when the cost looks flat.
- **Where our own code owns the loop, complexity is a count, not a growth ratio.** `markdownToText`'s code span and HTML tag scans take an optional `ScanMeter` and report every character they read; `tests/shared/markdown.test.ts` (`linearScanTest`) asserts at `n` and `32n` that each scan read at most four characters per input character and at least as many as the result has, and the test's meter throws past that ceiling, so a quadratic scan fails at once and the same way on any machine. A CPU ratio is for code we cannot instrument (a regex, micromark). The ratio is also how this was missed: the code span scan re-read the rest of the input from every opener without a partner, the input's length to the power 1.5 in characters read, and its CPU ratio sat at about 108 (exponent 1.37) idle, under `LINEAR_GROWTH.max`, until a loaded CI runner pushed it past 256 (#174).
- The same holds for the autolink literal constructs (`src/shared/autolinkLiteral.ts`, fazer-ai/projects#289): `autolinkLiteralStats.steps` counts every character their states look at, and `tests/shared/autolinkLiteral.test.ts` holds it under ten per input character at 10,000 and 320,000 characters on each pathological shape (runs of dots inside an address and a www domain, trailing marks, `www.`, `http://`, `@`, `(`, `)`, character references, failed domains, `www.a_` runs, e-mail domains, brackets). The server's parse runs the same constructs (fazer-ai/projects#296), so `tests/shared/markdown.test.ts` holds the same count on `extractMentionHandles` at 49,000 characters and its growth factor, and `integration-tests/autolink-literal.test.ts` drives 49,000 dots inside an address through a task create, a description PATCH and a comment, at least one step per dot and at most ten per character for every parse the request ran (`markdownParseStats.parses`).
- **A guard that must stop work before it starts is a count.** `markdownParseStats.parses` tells "rejected before the parse" from "parsed, overflowed and caught", which a timing never could.
- **UI waits on the condition, not on a delay.** `waitFor`/`findBy*` poll until the condition holds. A fixed `setTimeout(resolve, 10)` that waits for work done on a chain of timers loses the race when the first timer runs late; when the order of timers is the thing being waited for, wait for the timer turns themselves (see `settle` in `tests/client/lib/unsavedGuard.test.ts`). The library's default ceiling on those polls is 1 s, which is a budget, not a hang ceiling, for a wait behind a chain of reads (the task panel reads the task, then its comments, files or history, and a live round adds its debounce): a loaded runner spent it on `TaskPanelBody.test.tsx` (#390, #349). `raiseWaitCeiling()` (`tests/client/utils/waitCeiling.ts`) raises it to 4.5 s, and the test's own limit from Bun's 5 s to 20 s (several waits in a row pass 5 s between them), only for the file or the `describe` that calls it, never for the whole suite. That file's "what opening a panel reads" block uses it, and so do the files a slow runner was measured to break (fazer-ai/projects#1382). `FAKE_API_DELAY_MS=<n>` makes `installFakeApi` answer every call `n` ms later, to reproduce a slow runner locally: at 300 the block failed seven tests at about 1 s on the old ceiling. Run it with `TEST_DATABASE_URL=` empty: with a test database in `.env`, `tests/setup.ts` gives every test 30 s and hides the limit CI has.
- **A timestamp is bounded by when the request went out**, never by how long ago it was.
- **A test that writes its expectations from "today" fixes the clock** (`setSystemTime` in `beforeEach`, reset in `afterEach`). Read at load, the test's today and the one the component reads when it renders straddle a midnight in the user's zone, and every date lands a day off (see `tests/client/components/TaskBoard-gantt.test.tsx`). The live provider arms a reread of every view for the reader's midnight, so a test that counts reads or captures timers under it depends on the hour too, with no date in sight (fazer-ai/projects#1330): such a file calls `holdMidday()` (`tests/client/utils/middayClock.ts`), one that advances the clock by hand turns fake timers on with `fakeTimersAtMidday()`, and a `today` read at load is computed from `MIDDAY`, not from the machine's clock. An integration file that counts its dates from today does the same with the API clock: `holdMidday()` and `todayOf(zone)` from `integration-tests/helpers/clock.ts`. What compares a day against a column the database stamps (a nudge's limit, `task_waits.created_at`) cannot be pinned there, so the test puts the person in a zone where it is noon now (`sceneAtNoon` in `reviews.reminders.test.ts`).
- **Fixtures go in bulk.** A chain of 1,000 projects is one statement (`createProjectChain`), not 1,000 round trips; a list of independent requests goes a few at a time.

`.ship-exceptions.json` at the root declassifies `integration_strong` for `integration-tests/helpers/**` only: the ship tier reads the word "integration" in that path as an external integration, but those files are fixture helpers for the local test database (`createProjectChain` among them), and a change there talks to no outside system. A new integration test that does is outside the glob and still asks for a live exercise.

## A test run has a memory ceiling, and a DOM node prints small

A GitHub runner that runs out of memory does not fail the step: it is shut down ("The runner has received a shutdown signal"), with no test output and nothing saying which file did it. That is how every CI run of 29/09/2026 died in `tests/client/components/TaskRow.test.tsx`, which alone reached 10 GB (fazer-ai/projects#118). Two things keep it from happening again:

- **A DOM node prints as its type and the start of its markup** (`tests/happy-dom.ts`, `Bun.inspect.custom` on `Node.prototype`). Bun prints what a failed assertion compared, and by default it walked a happy-dom node's own properties, which reach its document, its window and everything they hold: one button printed as 5 MB. A `waitFor` retrying `expect(document.activeElement).toBe(item)` until the focus moved printed two such nodes on every failed attempt, 14 s and 10 GB for one test; a warning that logs a node paid the same. With the preload the file runs in about 1 s and 250 MB, and the whole unit suite peaked at 1.3 GB against 11 GB. `tests/client/inspect-dom-nodes.test.ts` holds the printed size down. One test turned out to depend on that slowness: it waited for a result that was already on screen and passed only while the printing outlasted a 250 ms debounce (`ProjectSharingModal.test.tsx`, now waiting for the newer answer itself).
- **Every suite runs under `scripts/test-memory-guard.ts`** (the `test:*` scripts). It samples the command's resident memory and, past `TEST_RSS_LIMIT_MB` (default 3072, above the suite's 1.4 GB and under what a 7 GB runner can spare), kills it and fails naming the test file that was running; otherwise it prints the peak and passes the exit code through. The name comes from `tests/test-progress.ts`, not from the output: piped, `bun test` prints a file's results only when it ends and prints nothing at all for a file that passes silently, so the output cannot say which file was running. That preload writes each test file's path to `TEST_PROGRESS_FILE` (a file the guard creates and passes down) as Bun loads it, before any of the file's code runs; a plain `bun test` without the variable skips it. The guard's own tests capture its output, so a green suite never prints a line shaped like a real trip; It cannot tell which test in a file: piped, `bun test` prints a file's results when the file ends.

## Diagnosing a failure that depends on the order

- **Run each test file in isolation** (`bun test path/to/file.test.ts`). If it fails alone, its own stubs are incomplete for its own graph. If it passes alone but fails in the full suite, something an earlier file left behind reached it.
- **Reproduce with the seed.** `bun test --randomize` prints the seed it used; `--seed=N` replays the same order.
- "Every file green in isolation, and the suite green on several seeds" is the invariant that guarantees immunity to discovery order.

## The preloads (`tests/test-progress.ts`, `tests/happy-dom.ts`, `tests/setup.ts`)

`bunfig.toml` lists three preloads, in this order:

```toml
preload = ["./tests/test-progress.ts", "./tests/happy-dom.ts", "./tests/setup.ts"]
```

`tests/test-progress.ts` only records which test file is running for the memory guard (see above) and does nothing without `TEST_PROGRESS_FILE`. It and the clock guard both see each file load through `onTestFileLoad` (`tests/utils/test-file-load.ts`), the one `onLoad` plugin for test files: Bun calls only the first plugin whose filter matches a path (measured, a second one never ran), so a preload that needs the hook subscribes there instead of registering its own. The split between the other two is load-bearing, not cosmetic. `import` statements are hoisted to the top of their module, so a single file **cannot** express "register the DOM globals, *then* import a testing-library package". Two preloads is the only ordering primitive available.

- **`tests/happy-dom.ts`** preserves Bun's native globals (`BunRequest`, `BunResponse`, `BunWebSocket`) **before** happy-dom's `GlobalRegistrator.register()`, then registers. They are declared in `tests/types.d.ts`, so use them as plain globals (`new BunRequest(...)`) with no cast. Otherwise backend tests that hit `Bun.serve` fail with spec-strict `Response`/`fetch` (parse errors, SOP-blocked local calls) and integration tests lose the `Cookie` header (happy-dom strips it as a forbidden request header).
- **`tests/setup.ts`** imports `@testing-library/jest-dom` and sets `DATABASE_URL`, `JWT_SECRET`, `ENCRYPTION_KEY` defaults; do not rely on a `.env` being loaded under test.

### Why `@testing-library/jest-dom` must not be imported before the DOM exists

`@testing-library/dom`'s `screen.js` binds its queries to `document.body` **at module-evaluation time**:

```js
const screen = typeof document !== 'undefined' && document.body
  ? getQueriesForElement(document.body)
  : /* an object whose every property throws */
```

If that module is evaluated before happy-dom installs the globals, `screen` is *permanently* the throwing variant, and every DOM test dies with:

```
TypeError: For queries bound to document.body a global document has to be available...
```

Nothing re-evaluates it later, so registering happy-dom afterwards does not help.

This is easy to trip over by accident: `@testing-library/jest-dom` did **not** import `@testing-library/dom` until 6.10.0, when it started pulling in `queries` and `prettyDOM` for the new `toContainAnyBy*` / `toContainOneBy*` matchers. A patch-looking dependency bump silently turned a working single-file preload into 69 failing tests. (Upstream then republished the same change as 7.0.0, which correctly declares `@testing-library/dom` a required peer dependency — hence the explicit `@testing-library/dom` devDependency in `package.json`.)

**Rule: any package that touches the DOM at import time belongs in `tests/setup.ts`, never in `tests/happy-dom.ts` and never above `GlobalRegistrator.register()`.**

### A `Cookie` header needs `BunRequest`, or the test proves nothing

happy-dom's `Request` **drops `Cookie`** (a forbidden request header, per the fetch spec) and says nothing about it:

```ts
new Request(url, { headers: { Cookie: "app_auth_token=abc" } }).headers.get("cookie");
// → null   (with the happy-dom global)
```

The failure mode is not a red test, it is a green one. A suite that only asserts *rejections* keeps passing, because "invalid cookie" and "no cookie at all" produce the same 401:

```ts
// Looks like it exercises an invalid session. Actually exercises an anonymous request.
const response = await app.handle(
  new Request("http://localhost/protected", { headers: { Cookie: "…=invalid" } }),
);
expect(response.status).toBe(401); // passes either way
```

That is exactly what happened in `tests/api/lib/auth.test.ts`: five cookie-bearing tests were duplicates of the no-cookie ones, and no test could cover the authenticated path at all.

**Rule: build any request that must carry a session with `BunRequest`**, and keep one canary assertion on the header itself so a future refactor back to the spec `Request` fails loudly:

```ts
function cookieRequest(url: string, token: string, init: RequestInit = {}): Request {
  return new BunRequest(url, {
    ...init,
    headers: { ...init.headers, Cookie: `${COOKIE_NAME}=${token}` },
  });
}

expect(cookieRequest("http://localhost/x", "abc").headers.get("cookie")).toBe(
  `${COOKIE_NAME}=abc`,
);
```

Import `COOKIE_NAME` from `@/api/lib/auth` instead of hardcoding it: `bun setup` rewrites the name per project.

The mirror image applies to responses: happy-dom also strips `Set-Cookie` from a `Response`, so assert the cookie side effect through what the handler returns (the signed JWT) rather than through the response headers.

### `mock.module` in a preload

- `tests/setup.ts` replaces `mock.module` with a function that throws (see `stubModule` above), so no file, preload or not, registers a process-wide stub.
