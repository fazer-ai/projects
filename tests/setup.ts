// NOTE: happy-dom must already be registered when this file is evaluated, which
// is why it lives in a separate preload (`tests/happy-dom.ts`) listed first in
// bunfig.toml instead of a statement at the top of this file. Since 6.10.0
// `@testing-library/jest-dom` statically imports `@testing-library/dom`, whose
// `screen.js` binds its queries to `document.body` at module-evaluation time;
// evaluating it before the DOM globals exist leaves `screen` permanently
// throwing "For queries bound to document.body a global document has to be
// available". Import hoisting makes a single-file ordering impossible.
import "@testing-library/jest-dom";
import { afterEach, beforeEach, setDefaultTimeout } from "bun:test";
import { cleanup } from "@testing-library/react";
import { resetConnectivityForTests } from "@/client/lib/connectivity";
import { clearNudgeHolds } from "@/client/lib/nudgeHolds";
import { setAnswerStoreForTests } from "@/client/lib/offlineCache";
import { resetOfflineQueueForTests } from "@/client/lib/offlineQueue";
import { clearPostedComments } from "@/client/lib/postedComments";
import { resetPwaUpdatesForTests } from "@/client/lib/pwa";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import { waitForBackGuardSettled } from "@/client/lib/unsavedGuard";
import { guardClock } from "@/tests/utils/clock-guard";
import { guardDomPrototypes } from "@/tests/utils/dom-guard";
import { restoreHighlightRuntime } from "@/tests/utils/highlight-worker";
import { releaseMouse } from "@/tests/utils/mouse-release";
import { forbidRawModuleMocks } from "@/tests/utils/stub-module";
import { testDatabaseName } from "@/tests/utils/test-database-url";
import { onTestFileLoad } from "@/tests/utils/test-file-load";
import { TEST_ROLES, urlAsRole } from "@/tests/utils/test-roles";

// NOTE: guardClock first: it wraps bun:test's clock functions through mock.module, which
// forbidRawModuleMocks then closes to every test file.
guardClock();
forbidRawModuleMocks();
guardDomPrototypes();
// NOTE: fazer-ai/projects#347. Each file starts on a plain history entry.
// Bun runs every unit file in one happy-dom window, so a file starts on whatever entry the last left:
// NavGuard.test.tsx leaves a Back-guard sentinel it delivered its own popstate for, over its router's
// entries, and its afterAll moves the address to about:blank without moving the entry. The next
// file's guard then found a sentinel already in place, and its cleanup popped back to an entry of
// another address, a traversal that never answers with a popstate. Every guard is gone by then (the
// last file's components were unmounted after each of its tests).
onTestFileLoad(() => {
  window.history.replaceState(null, "");
});
// NOTE: fazer-ai/projects#1364. And each file starts with no offline store and nothing in the offline queue. Both live in their
// modules for the whole process, and QueuedWrites.test.tsx left its store in place, one that answers
// every person alike, with a title waiting for task 12: MergeTaskDialog.test.tsx, signing someone in
// later, read that title. Per file, not per test: a file installs its store once, at its top level.
onTestFileLoad(() => {
  setAnswerStoreForTests(null);
  resetOfflineQueueForTests();
});
// NOTE: fazer-ai/projects#1278. And each test starts on an entry at the address it runs at. A test
// that moves the address with `happyDOM.setURL` moves no entry, so TaskPanel.test.tsx's markdown case,
// putting the address back to about:blank on an entry the file had started on at an http address,
// left the next test's guard pushing its sentinel at about:blank over an entry of another origin.
// happy-dom answers that traversal with a navigation, never a popstate, so the cleanup never landed
// and the panel never closed. Rewriting the entry at the current address keeps its state.
beforeEach(() => {
  window.history.replaceState(window.history.state, "");
});
// NOTE: fazer-ai/projects#304. Highlighting runs in a worker; the browser's starts it from a URL the
// build hands the page, so the suite starts the real worker module from source instead.
restoreHighlightRuntime();

process.env.NODE_ENV = "test";
// NOTE: Unit tests mock `@/api/lib/prisma`, so this URL is deliberately dead:
// a file that forgets to mock fails loudly instead of quietly reaching a real
// server. The integration and layout processes (`bun run test:integration` and `test:layout`, which
// Bun runs separately because `integration-tests/` and `layout-tests/` sit outside the test root)
// are the only ones that get TEST_DATABASE_URL, and there it must reach a real PostgreSQL.
//
// The redirect happens HERE, at runtime, rather than by editing `.env`, because
// Bun gives an exported shell variable precedence over `.env`: a dev shell that
// exports DATABASE_URL would otherwise silently win. The `_test` guard sits on
// the redirect itself, so no test file can reach a non-test database by
// skipping the integration helper. See docs/test-db-isolation.md.
const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
if (testDatabaseUrl) testDatabaseName(testDatabaseUrl);
// NOTE: Every test and hook in integration-tests/ and layout-tests/ runs against a real PostgreSQL shared by
// several worktrees testing at once, and lock contention (a concurrent CREATE/DROP DATABASE, a
// TRUNCATE waiting behind one) has measured past Bun's 5s default with no bug in the code under
// test (fazer-ai/projects#35: a DROP DATABASE measured at 12s, and separately two ORDINARY
// integration tests with no DB-creation of their own tripping the 5s default under the same
// contention). This preload call covers the common case of running a single integration file
// directly (`bun test ./integration-tests/<file>.test.ts`, see docs/testing.md), which is the
// only file in that process and so gets the raised default; `test:integration` additionally
// passes `--timeout 30000` on the CLI, because a `setDefaultTimeout()` call from a preload does
// NOT carry over to the 2nd+ file in a multi-file run (measured on Bun 1.4.2). The two together
// close the class for every invocation shape; a test that is genuinely stuck still fails, just
// at 30s instead of 5s. The unit suite (TEST_DATABASE_URL unset) keeps the 5s default: it mocks
// Prisma and never touches Postgres, so a real hang there should still fail fast.
if (testDatabaseUrl) setDefaultTimeout(30_000);
// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.4). The app under test connects as
// the test app role, made like `projects_app`, the role production runs as, so a query that passes
// only because a superuser bypasses row-level security fails here first; the system client and the
// fixtures connect as the test owner (BYPASSRLS) (`tests/utils/test-roles.ts`). Both on the server and database TEST_DATABASE_URL names, created
// by `bun db:test:setup`.
process.env.DATABASE_URL = testDatabaseUrl
  ? urlAsRole(testDatabaseUrl, TEST_ROLES.app)
  : "postgresql://test:test@localhost:5432/dead_test";
process.env.MIGRATION_DATABASE_URL = testDatabaseUrl
  ? urlAsRole(testDatabaseUrl, TEST_ROLES.owner)
  : process.env.DATABASE_URL;
// NOTE: fazer-ai/projects#210. The attachments bucket follows the same rule as the database: the app
// under test only ever sees `TEST_ATTACHMENTS_S3_*` (a local MinIO, docs/attachments.md), whose bucket
// name must say "test", and the unit process sees none, so a developer's `.env` bucket is never
// written by a test. Without them the feature is off and the tests that need a bucket skip.
const ATTACHMENT_VARS = [
  "ENDPOINT",
  "BUCKET",
  "ACCESS_KEY_ID",
  "SECRET_ACCESS_KEY",
  "REGION",
] as const;
const testBucket = testDatabaseUrl
  ? (process.env.TEST_ATTACHMENTS_S3_BUCKET?.trim() ?? "")
  : "";
if (testBucket !== "" && !testBucket.includes("test")) {
  throw new Error(
    `TEST_ATTACHMENTS_S3_BUCKET must name a test bucket (its name must contain "test"), got "${testBucket}". The suite writes and deletes objects in it.`,
  );
}
for (const name of ATTACHMENT_VARS) {
  process.env[`ATTACHMENTS_S3_${name}`] =
    testBucket === ""
      ? ""
      : (process.env[`TEST_ATTACHMENTS_S3_${name}`]?.trim() ?? "");
}
// NOTE: fazer-ai/projects#1027. And the switch empty, so those variables alone decide, whatever a
// developer's `.env` says.
process.env.ATTACHMENTS_ENABLED = "";
process.env.JWT_SECRET = "test-secret-key-for-testing-only";
// NOTE: fazer-ai/projects#1032. The suites predate ACCOUNT_VERIFICATION and sign people up with the mailed
// code, so they run with `email` (mail is the in-memory outbox here); the tests of the pending sign-up set
// `config.accountVerification = "admin"` around themselves.
process.env.ACCOUNT_VERIFICATION = "email";
// NOTE: and password sign-in on, whatever a developer's `.env` says (the internal instance's is off): the
// tests of it off set `config.passwordLoginEnabled = false` around themselves.
process.env.PASSWORD_LOGIN_ENABLED = "true";
// NOTE: and the sign-in by code off, its default, whatever a developer's `.env` says: its own suite turns
// `config.emailCodeLoginEnabled` on around itself (Codex r10 on #1036).
process.env.EMAIL_CODE_LOGIN_ENABLED = "false";
// NOTE: Force a deterministic Google client id so the auth controller registers
// `/auth/google` regardless of the developer's local `.env` and so tests can
// exercise the enabled-mode code path.
process.env.GOOGLE_CLIENT_ID = "test-google-client.apps.googleusercontent.com";
// NOTE: Every request in this process shares ONE rate-limit key. The plugin derives the key from
// `server.requestIP()`, and `app.handle()` has no server, so it resolves to the empty string for
// all of them. The whole suite therefore spends a single budget, and the strict credential one
// (10/min by default) is small enough that the ~9 login/signup/setup calls already in the suite sit
// just under it: adding one more would fail an unrelated file with a 429 that names nothing.
// Pinned out of the way here so a shared bucket can never be the reason a test fails. The limiters'
// actual behaviour is covered in tests/api/middlewares/rateLimit.test.ts, which builds its own app
// with its own budget instead of leaning on these.
process.env.RATE_LIMIT_PER_MIN = "100000";
process.env.STRICT_RATE_LIMIT_PER_MIN = "10000";
// NOTE: Same reasoning for the per-key budget: distinct from the three above (the app refuses to
// boot on a collision) and high enough that no test spends it.
process.env.API_KEY_RATE_LIMIT_PER_MIN = "50000";
// NOTE: And for the Bearer lookup ceiling, which every request with a Bearer spends: at its default
// (1200) the integration suite's agent and MCP calls inside one minute reached it, and a 429 failed
// whichever file came next (fazer-ai/projects#647, the person page after the numbering tests).
process.env.API_KEY_VERIFY_RATE_LIMIT_PER_MIN = "70000";
// NOTE: And for the per-person budget (fazer-ai/projects#300): every test that signs in shares it.
process.env.USER_RATE_LIMIT_PER_MIN = "60000";
// NOTE: And the agents' request budget per person (fazer-ai/projects#804) is off: a value in a
// developer's `.env` or shell would refuse unrelated requests with a 429. The budget's own tests
// set `config.limits.agentRequestsPerMinPerPerson` themselves.
process.env.AGENT_REQUESTS_PER_MIN_PER_PERSON = "";
// NOTE: No test gets a job tick it did not ask for. A suite that imported the entrypoint, or any
// future caller of `startJobs()`, would otherwise start claiming rows from the test database in the
// background. Tests that exercise the runtime drive it themselves (`runTickOnce`, or `startJobs`
// with the flag flipped on `config`).
process.env.JOBS_ENABLED = "false";
// NOTE: the update check off, whatever the developer's `.env` or shell says (fazer-ai/projects#739):
// with a URL set, every suite that reaches GET /api/updates (the app, the controller, a page an
// operator opens) would call it for real. A test of the check builds its own checker with a fake
// fetch (tests/api/features/updates/updates.service.test.ts).
process.env.UPDATE_CHECK_URL = "";
process.env.UPDATE_CHECK_TTL_MS = "";
// NOTE: the fazer.ai hub off, whatever the developer's `.env` or shell says (fazer-ai/projects#700):
// a suite must never ask the real hub about anyone. A test of the community grant points
// `hubSettings` at a fake hub (`hubFetch.impl`) itself.
process.env.HUB_URL = "";
process.env.HUB_GRANT_TOKEN = "";
process.env.HUB_GRANT_WEBHOOK_SECRET = "";
// NOTE: who may frame the app is read when it is imported; a value in a developer's shell or .env
// would change the headers every test that does not set it expects (`frame-ancestors 'self'`,
// `X-Frame-Options`). A test that wants it sets it itself.
process.env.FRAME_ANCESTORS = "";
// NOTE: the signup policy is read when `src/config.ts` is imported, and the example `.env` restricts
// sign-up to fazer.ai: a test that creates accounts passed or failed by whose machine ran it, while
// CI, which sets none of it, stayed green (fazer-ai/projects#561). Pinned to the defaults here; a
// test that exercises a rule sets it on `config` itself and restores it.
process.env.SIGNUP_ENABLED = "false";
process.env.DEFAULT_LOCALE = "";
process.env.DEFAULT_TIME_ZONE = "";
process.env.ALLOWED_SIGNUP_DOMAINS = "";
process.env.ALLOWED_SIGNUP_EMAILS = "";
process.env.ADMIN_SIGNUP_DOMAINS = "";
process.env.ADMIN_SIGNUP_EMAILS = "";
// NOTE: mail goes to the in-memory outbox (`mailOutbox` in `@/api/lib/mail`), whatever the
// developer's `.env` points at, so no test can send a real message and a test reads what was sent
// instead of stubbing the mail module. Blanking every mail variable is enough: with nothing
// configured and NODE_ENV=test the provider is `memory`. MAIL_PROVIDER is blanked rather than set,
// because a process a test spawns inherits it and would refuse `memory` booting as development.
for (const name of [
  "MAIL_PROVIDER",
  "MAIL_FROM",
  "MAIL_REPLY_TO",
  "RESEND_API_KEY",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASSWORD",
]) {
  process.env[name] = "";
}

// NOTE: registered here, once, for the WHOLE unit suite (a preload's top-level hooks apply to
// every test file, not just this one) instead of in each file that renders a <Modal>. Bun runs
// the whole suite in one process sharing ONE happy-dom `window` (tests/happy-dom.ts registers it
// once), so `unsavedGuard.ts`'s Back-button trap is module-level state that outlives any single
// test. A test that leaves a dirty modal mounted disarms it only when React Testing Library's
// `cleanup()` runs its effect cleanups; `disarm()`'s `window.history.back()` then completes
// asynchronously with no bound this file can predict (see waitForBackGuardSettled's own NOTE), so
// without this, that traversal can land during a LATER test, in another file, and get read as
// that test's own cleanup pop, swallowing a real Back press it was never meant to guard (measured:
// `Modal.test.tsx`'s "Back addresses the modal opened last, dirty from the start" flaked under
// `bun test --randomize --seed=3` from exactly this leak, sourced in
// `SettingsAgentsPage.test.tsx`'s in-flight-submission test (formerly `AdminAgentsPage.test.tsx`), which leaves its dirty modal mounted on
// purpose). `cleanup()` is idempotent (a no-op once nothing is left mounted), so calling it again
// here is safe for files that already call it themselves in a narrower `afterEach`; the ordering
// that matters is that this one, registered at the top level, runs LAST (bun, like Jest, runs
// `afterEach` innermost-first), after any in-file `cleanup()` has already triggered the disarm.
afterEach(async () => {
  cleanup();
  await waitForBackGuardSettled();
  // NOTE: "Cobrar" holds by request id live in the module for the tab, so a test's hold would
  // otherwise hold a LATER test's request of the same id.
  clearNudgeHolds();
  // NOTE: #400. So are the comments a test posted, per thread.
  clearPostedComments();
  // NOTE: #548. So is whether requests fail: a test whose last request got no answer left the next
  // one failing, and its first answer made the board reread its statuses.
  resetConnectivityForTests();
  // NOTE: #548. And whether an update was announced: an updater mounted after one shows its toast.
  resetPwaUpdatesForTests();
  // NOTE: #1279. And the task snapshots, write queues and busy marks of `taskMutations.ts`: a save
  // in MyTasksPage.test.tsx left its answer for task 1, and the snapshot file's case about a task the
  // cache never held found it there when it ran first in its file.
  resetTaskMutationsForTests();
  // NOTE: #548. And React's pressed mouse: a `mouseDown` with no `mouseUp` silenced every later
  // `onSelect`, and MarkdownEditor's mention list never searched (tests/utils/mouse-release.ts).
  releaseMouse();
});
