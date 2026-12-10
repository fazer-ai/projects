# Test database isolation

## In short

why the integration suite runs against a dedicated `*_test` database, where the guard lives (on the runtime redirect in `tests/setup.ts`, not in the helper), and why projects deliberately does **not** have the downstream two-role model (no RLS to exercise). Read before pointing tests at a database, or when adding the first RLS policy.

## Status

**Implemented.** projects now has DB-backed integration tests under `integration-tests/`, running
against a real PostgreSQL in their own `bun test` process. What follows is the trap this note was
written to prevent, and how the implementation answers each point. See
[`docs/testing.md`](testing.md) for the unit/integration split itself.

What shipped, against the fix pattern below:

| point | shipped |
| --- | --- |
| dedicated `*_test` database | `TEST_DATABASE_URL`, e.g. `projects_test` |
| non-colliding env var name | `TEST_DATABASE_URL` (a dev shell exports `DATABASE_URL`, not this) |
| runtime redirect + `_test` guard | `tests/setup.ts`, via `testDatabaseName()` |
| guarded provisioning script | `bun run db:test:setup` (`scripts/test-db-setup.ts`), same guard |
| scoped teardown | emptying `users` and every table that references it, inside a dedicated test database |

**The two-role model, since fazer-ai/projects#648.** Row-level security (docs/organizations.md, section 7) is the first policy, so the suite runs as production does: `bun run db:test:setup` creates, from the superuser in `TEST_DATABASE_URL`, the roles `projects_test_app` (no superuser, no `BYPASSRLS`, DML only, as production's `projects_app`) and `projects_test_owner` (`BYPASSRLS`, owner of every object the migrations made, as `projects_owner`), with fixed passwords (`tests/utils/test-roles.ts`). They carry names of their own because a role belongs to the whole server, not to the `_test` database: under the production names the setup would rewrite the password of an application's role on a shared server. For the same reason it marks each role it creates with a comment and refuses, by name, to alter a role of those names it did not create. `tests/setup.ts` points `DATABASE_URL` at the test app role and `MIGRATION_DATABASE_URL` at the test owner, on the same server and database; the app under test connects as the first, and the fixtures and the teardown (`tests/utils/integration-db.ts`, which exports the system client) as the second. A query that passes only because a superuser bypasses a policy therefore fails here. The owner also holds what the suite's plumbing needs of a superuser: `SET` on `session_replication_role` for the teardown, `pg_signal_backend` for the outage tests, `pg_read_all_stats` for the lock tests.

## The problem (observed downstream, in `secretaria-v4`)

Once integration tests connect to a **real** Postgres and run destructive setup/teardown (create/drop
tenants, `DELETE FROM <table>`), they MUST run against a **dedicated, disposable** test database —
never the dev database. Two specific traps bit us:

1. **Unscoped deletes wipe live data.** A test that does `DELETE FROM scheduler_jobs` (no `WHERE`) to
   get a clean slate for a cross-tenant assertion erases the dev tenant's rows if it is pointed at the
   dev DB. This silently broke the dev workflow on every `bun test` / `bun check` run (e.g. a live
   feature's background jobs vanished mid-testing).
2. **Shell exports shadow `.env`.** Bun gives an exported environment variable precedence over `.env`.
   A dev shell that exports `DATABASE_URL` / `MIGRATION_DATABASE_URL` / `TEST_APP_DATABASE_URL`
   (pointing at the dev DB) silently overrides any `.env` edit — so "just point the test var at a test
   DB in `.env`" does NOT work on its own. The override must happen at runtime, in `tests/setup.ts`.

## The fix pattern (apply when adding DB-backed integration tests)

1. **Dedicated test DB.** A separate database whose name ends in `_test` (e.g. `projects_test`) on the
   same Postgres instance.
2. **Non-colliding env var for the test superuser connection:** `TEST_MIGRATION_DATABASE_URL`. The dev
   shell is unlikely to export this exact name, so `.env` wins for it. Tests read
   `TEST_APP_DATABASE_URL` (app role) and `MIGRATION_DATABASE_URL` (superuser).
3. **Force the test URLs at runtime in `tests/setup.ts`** (the env-var preload), overriding any inherited
   shell export. Identify the test DB **solely** by `TEST_MIGRATION_DATABASE_URL`, reuse the app-role
   creds and only swap in the test DB name, and **GUARD that the DB name ends in `_test`** (throw
   otherwise) so the destructive suite can never touch a non-test DB. This preload never runs for
   `prisma migrate`, so the Prisma CLI keeps targeting the dev DB.

   The guard belongs on the **redirect itself**, not in the integration helper, so a test file cannot
   reach a non-test database by importing Prisma directly. And it must be a `_test` **suffix**, not a
   "contains test" substring: `contest_db` is a plausible development database for a project named
   `contest`, and it passes a substring check.
4. **Provisioning script** (`bun db:test:setup`): create the DB if missing, bootstrap roles/grants,
   run `prisma migrate deploy` — all guarded to a `*_test` target. This depends on a
   `scripts/db-bootstrap.ts` + a non-superuser runtime role (the "two-role" model), which projects does
   **not** have yet — introduce them together with the first integration test.
5. **Prefer tenant-scoped deletes** in teardown (`DELETE ... WHERE tenant_id = <test tenant>`) over
   unscoped ones, as defense in depth.

## Reference implementation

A working implementation lives in the downstream `secretaria-v4` project:

- `scripts/test-db-setup.ts` — idempotent create + bootstrap + migrate, guarded to `*_test`.
- `tests/setup.ts` — the runtime redirect block (`TEST_MIGRATION_DATABASE_URL` → `MIGRATION_DATABASE_URL`,
  app URL DB-name swap, `_test` guard).
- `package.json` — the `db:test:setup` script.
- `.env.example` — the `TEST_APP_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` documentation.
