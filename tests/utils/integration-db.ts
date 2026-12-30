import { afterAll, beforeAll, beforeEach, describe } from "bun:test";
import { backgroundSettled } from "@/api/lib/background";
import { runInOrganization } from "@/api/lib/org-context";
import appPrisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import { PRISMA_MOCK_MARKER } from "@/tests/utils/prisma-mock";
import { describeDatabaseUrl } from "@/tests/utils/test-database-url";

// NOTE: The integration suite runs in its own `bun test` process (see
// `bun run test:integration`), which is the whole reason it can import the real
// `@/api/lib/prisma`. `setupPrismaMock()` replaces it only until the end of the
// file that calls it (tests/utils/stub-module.ts), and this check stays as the
// last line of defence against running both suites in one process.
//
// Importing the mock module here does NOT register the mock: only
// `setupPrismaMock()` does.
// NOTE: fazer-ai/projects#648. What a test writes and reads to set up and check its world goes
// through the system client (the test owner role, BYPASSRLS), across organizations, the way a fixture
// must; the app under test keeps its own client, the app role, which row-level security binds.
const prisma = systemPrisma;

if ((appPrisma as unknown as Record<string, unknown>)[PRISMA_MOCK_MARKER]) {
  throw new Error(
    "The integration suite was handed the MOCKED Prisma client, so it would " +
      "assert against canned values. This happens when both suites share one " +
      "process: run `bun run test` (two processes), not `bun test`.",
  );
}

const rawUrl = process.env.TEST_DATABASE_URL?.trim();

async function canConnect(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

const dbUp = rawUrl ? await canConnect() : false;

// NOTE: In CI an unreachable database must FAIL, never skip. A skipped
// integration suite reports green while having proven nothing, which is exactly
// the failure mode this suite exists to remove.
if (!dbUp && process.env.CI) {
  throw new Error(
    "Integration tests require a reachable PostgreSQL. " +
      (rawUrl
        ? `Could not connect to ${describeDatabaseUrl(rawUrl)}.`
        : "TEST_DATABASE_URL is not set.") +
      " In CI this is a hard failure: a skipped integration suite proves nothing.",
  );
}

if (!dbUp) {
  console.warn(
    "\n[integration] SKIPPED: no database at TEST_DATABASE_URL. " +
      "Start one and run `bun run test:integration` to exercise these tests.\n",
  );
}

// NOTE: `appPrisma` is the app's own client, for a test that watches what the app does with it
// (counting its transactions); everything a test sets up goes through `prisma`.
export { appPrisma, dbUp, prisma };

// NOTE: fazer-ai/projects#648. A service called straight from a test, outside any request or job,
// has no organization, and under row-level security reads nothing; this runs it in one, as the
// request or the job that calls it in the app would.
export function inOrganization<T>(
  orgId: bigint,
  fn: () => T,
  userId: bigint | null = null,
): T {
  return runInOrganization(orgId, userId, fn);
}

// NOTE: For assertions on work the request deliberately does NOT await, such
// as the fire-and-forget `updateLastLogin` in the login handler. Reading right
// after the response is a race that a fast local database hides and a loaded
// CI runner does not.
export async function waitFor<T>(
  probe: () => Promise<T | null | undefined>,
  description: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value != null) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
}

// NOTE: What `TRUNCATE "users", "attachment_attempts" RESTART IDENTITY CASCADE` did, without its
// cost. A TRUNCATE gives every table and index it empties a new file, some 150 of them here, and
// measured on the CI runner that took about 70 ms each time, run before and after every one of
// some 1,250 tests: close to two minutes of each run. On tables a test left a handful of rows in,
// a DELETE takes about 3 ms. The same tables, read from the catalog on every call so a new one is
// never missed: `users`, `attachment_attempts` (no foreign key on purpose, it must outlive its
// attachment for the sweep, so the CASCADE never reached it), `signup_codes` (keyed by an address
// that has no account yet, fazer-ai/projects#632), `webauthn_consumed_challenges` (the spent
// passkey sign-in challenges, which name no account, fazer-ai/projects#633), `access_records` (no
// foreign key on purpose, the records outlive the account, fazer-ai/projects#820), `deletion_requests` (no
// foreign key on purpose, the record outlives what it deleted, fazer-ai/projects#885), `operator_audit` (no foreign
// key on purpose either, the operator's record outlives the person and the organization, fazer-ai/projects#887), `password_failures` (no foreign key on purpose, an address with no account has them too, fazer-ai/projects#1188), `bug_report_destinations` (the install's own, with no owner: one a test left enabled took the next file's reports, fazer-ai/projects#1182) and every table that references one
// of them, at any distance, which is the set CASCADE took. They are locked first, ACCESS EXCLUSIVE
// as TRUNCATE took them and the two it named ahead of the rest, so the reset still waits for every
// transaction that holds one of their rows and nothing written by one survives it. The rows go with
// the triggers off
// (`session_replication_role = replica`), so neither a foreign key action nor a trigger runs in a
// table being emptied anyway; that setting takes a superuser, which the test connection is
// (docs/test-db-isolation.md), and a connection that is not fails the reset loudly. Then every
// sequence those tables own restarts, which RESTART IDENTITY did.
//
// A test that left more than `RESET_TRUNCATE_ABOVE` rows behind (the ones that write thousands of
// tasks or projects to measure a query) still gets the TRUNCATE: deleting them would leave the
// tables full of dead rows and the planner's counts of the big table until autovacuum came round,
// and the next tests would run their queries against that.
const RESET_TRUNCATE_ABOVE = 1000;
const RESET_SQL = `DO $reset$
DECLARE
  tables regclass[];
  rel regclass;
  seq record;
  found bigint;
  total bigint := 0;
BEGIN
  WITH RECURSIVE reach(oid) AS (
    SELECT 'users'::regclass::oid
    UNION SELECT 'attachment_attempts'::regclass::oid
    UNION SELECT 'signup_codes'::regclass::oid
    UNION SELECT 'webauthn_consumed_challenges'::regclass::oid
    UNION SELECT 'access_records'::regclass::oid
    UNION SELECT 'deletion_requests'::regclass::oid
    UNION SELECT 'operator_audit'::regclass::oid
    UNION SELECT 'password_failures'::regclass::oid
    UNION SELECT 'bug_report_destinations'::regclass::oid
    UNION
    SELECT c.conrelid FROM pg_constraint c JOIN reach ON c.confrelid = reach.oid
    WHERE c.contype = 'f'
  )
  SELECT array_agg(
    oid::regclass
    ORDER BY oid NOT IN ('users'::regclass, 'attachment_attempts'::regclass), oid::regclass::text
  ) INTO tables FROM reach;
  EXECUTE 'LOCK TABLE ' || array_to_string(tables, ', ') || ' IN ACCESS EXCLUSIVE MODE';
  FOREACH rel IN ARRAY tables LOOP
    EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM %s LIMIT ${RESET_TRUNCATE_ABOVE + 1}) t', rel)
      INTO found;
    total := total + found;
    EXIT WHEN total > ${RESET_TRUNCATE_ABOVE};
  END LOOP;
  IF total > ${RESET_TRUNCATE_ABOVE} THEN
    EXECUTE 'TRUNCATE ' || array_to_string(tables, ', ') || ' RESTART IDENTITY';
    RETURN;
  END IF;
  SET LOCAL session_replication_role = replica;
  FOREACH rel IN ARRAY tables LOOP
    EXECUTE format('DELETE FROM %s', rel);
  END LOOP;
  FOR seq IN
    SELECT d.objid::regclass AS name, s.seqstart FROM pg_depend d
    JOIN pg_sequence s ON s.seqrelid = d.objid
    WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
      AND d.deptype IN ('a', 'i') AND d.refobjid = ANY (tables)
  LOOP
    PERFORM setval(seq.name, seq.seqstart, false);
  END LOOP;
END
$reset$`;

// NOTE: First, what the last test left running past its responses (`backgroundSettled`): the reset
// locks the people and then the tasks, and an ending still in its transaction holds a task and then
// reads the people, so the two would deadlock (fazer-ai/projects#471).
export async function resetUsers(): Promise<void> {
  await backgroundSettled();
  await prisma.$executeRawUnsafe(RESET_SQL);
}

function isDeadlock(error: unknown): boolean {
  const cause = (
    error as { meta?: { driverAdapterError?: { cause?: unknown } } } | null
  )?.meta?.driverAdapterError?.cause as { originalCode?: string } | undefined;
  return cause?.originalCode === "40P01";
}

// NOTE: fazer-ai/projects#1645. For a suite whose app is a server in another process (the layout
// tests): `backgroundSettled` cannot see what that server still runs for a page the last test closed,
// and such a write holds a task and then reads the people. Postgres ends one of the two, and when it
// is the reset, the write goes on, so the reset runs again. The integration suite keeps `resetUsers`,
// where a deadlock names work that nothing waited for.
export async function resetUsersBesideServer(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await resetUsers();
    } catch (error) {
      if (attempt >= 5 || !isDeadlock(error)) throw error;
    }
  }
}

// NOTE: Single entry point so every integration file gets the same isolation
// (empty users table before each test) and the same skip/fail policy. Tests
// must not share rows: several of them assert on the whole table.
export function describeIntegration(name: string, fn: () => void): void {
  describeWithReset(name, fn, resetUsers);
}

export function describeBesideServer(name: string, fn: () => void): void {
  describeWithReset(name, fn, resetUsersBesideServer);
}

function describeWithReset(
  name: string,
  fn: () => void,
  reset: () => Promise<void>,
): void {
  describe.skipIf(!dbUp)(name, () => {
    beforeAll(reset);
    beforeEach(reset);
    afterAll(reset);
    fn();
  });
}
