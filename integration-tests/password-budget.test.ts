import {
  beforeAll,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { Elysia } from "elysia";
import api from "@/api";
import { authController } from "@/api/features/auth/auth.controller";
import {
  hashPassword,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import {
  accountSubject,
  addressSubject,
  checkPasswordWithinBudget,
  DUMMY_PASSWORD_HASH,
  enterPasswordPruneScope,
  PASSWORD_FAILURES_PER_DAY,
  PASSWORD_FAILURES_PER_HOUR,
  type PasswordCheck,
  PRUNE_BATCH,
  PRUNE_EVERY_MS,
  passwordPruneRunning,
  passwordPruneSettled,
  resetPasswordPruneInterval,
  startDuePasswordPrune,
} from "@/api/features/auth/password-budget.service";
import { authPlugin, LEGACY_COOKIE_NAME } from "@/api/lib/auth";
import { localeMiddleware } from "@/api/middlewares/locale";
import { strictRateLimitMiddleware } from "@/api/middlewares/rateLimit";
import app from "@/app";
import config from "@/config";
import {
  appPrisma,
  describeIntegration,
  prisma,
} from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { waitUntilBlocked } from "@/tests/utils/pg-waits";
import { until } from "@/tests/utils/poll";

// NOTE: fazer-ai/projects#1188, ported from fullstack-master#811. The per-account budget of wrong
// passwords against a real database: the windows, the lock that keeps concurrent guesses from all
// reading "under budget", and the routes that share it (docs/rate-limiting.md).

const PASSWORD = "right-password-123";
const WRONG = "wrong-password-123";
const MINUTE = 60 * 1000;

async function sessionFor(user: { id: bigint; passwordHash: string | null }) {
  const minter = new Elysia()
    .use(authPlugin)
    .post("/mint", ({ setAuthCookie }) =>
      setAuthCookie(
        { id: user.id, email: "", role: "USER" },
        user.passwordHash,
      ),
    );
  const token = await (
    await minter.handle(
      new BunRequest("http://localhost/mint", { method: "POST" }),
    )
  ).text();
  return `${LEGACY_COOKIE_NAME}=${token}`;
}

async function call(
  cookie: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await withNativeResponse(() =>
    api.handle(
      new BunRequest(`http://localhost${path}`, {
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ),
  );
  const text = await res.text();
  const setCookie = res.headers.get("set-cookie");
  return {
    status: res.status,
    session:
      setCookie?.match(new RegExp(`${LEGACY_COOKIE_NAME}=[^;]+`))?.[0] ?? null,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    limits: limitHeaders(res.headers),
  };
}

const limitHeaders = (headers: Headers) => ({
  limit: headers.get("RateLimit-Limit"),
  remaining: headers.get("RateLimit-Remaining"),
  reset: headers.get("RateLimit-Reset"),
  retryAfter: headers.get("Retry-After"),
});

// NOTE: a login through the root app, with its three IP limiters in front, as a browser sends it.
async function loginThroughApp(email: string, password: string) {
  const res = await app.handle(
    new BunRequest(`${config.publicUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: config.publicUrl },
      body: JSON.stringify({ email, password }),
    }),
  );
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
    limits: limitHeaders(res.headers),
  };
}

// NOTE: #1196 (fullstack-master#915). Date frozen for the routes, which read the clock themselves, so
// the wait they report is an exact number and two answers can be compared to the second.
async function atFrozenTime<T>(at: number, run: () => Promise<T>): Promise<T> {
  setSystemTime(new Date(at));
  try {
    return await run();
  } finally {
    setSystemTime();
  }
}

async function createUser(email: string, extra: { deactivatedAt?: Date } = {}) {
  const user = await prisma.user.create({
    data: {
      email,
      handle: email.split("@")[0] as string,
      passwordHash: await hashPassword(PASSWORD),
      emailVerifiedAt: new Date(),
      ...extra,
    },
  });
  return {
    ...user,
    email: user.email as string,
    cookie: await sessionFor(user),
  };
}

const login = (email: string, password: string) =>
  call(null, "POST", "/auth/login", { email, password });

// NOTE: recorded failures at a given age, so a window test does not pay for a hundred bcrypt checks.
async function seedFailures(subject: string, ages: number[], now = Date.now()) {
  await prisma.passwordFailure.createMany({
    data: ages.map((age) => ({ subject, createdAt: new Date(now - age) })),
  });
}

async function isolationOfNew(url: string | undefined): Promise<string> {
  const connection = new Bun.SQL(url as string, { max: 1 });
  try {
    const [row] = await connection`SHOW default_transaction_isolation`;
    return row.default_transaction_isolation;
  } finally {
    await connection.close();
  }
}

const repeat = (n: number, age: number) => Array.from({ length: n }, () => age);

// NOTE: a stand-in for a database that refuses a delete. `older` picks which rows it guards: the
// expired ones only the prune deletes, or the recent ones only a cleanup on a password change would.
async function refuseFailureDeletes(older: boolean) {
  const guard = older
    ? "OLD.created_at <= (now() AT TIME ZONE 'UTC') - interval '1 day'"
    : "OLD.created_at > (now() AT TIME ZONE 'UTC') - interval '1 day'";
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION refuse_failure_delete() RETURNS trigger AS $$
    BEGIN
      IF ${guard} THEN
        RAISE EXCEPTION 'database refused the delete';
      END IF;
      RETURN OLD;
    END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(
    "CREATE TRIGGER refuse_failure_delete BEFORE DELETE ON password_failures FOR EACH ROW EXECUTE FUNCTION refuse_failure_delete()",
  );
  return async () => {
    await prisma.$executeRawUnsafe(
      "DROP TRIGGER IF EXISTS refuse_failure_delete ON password_failures",
    );
    await prisma.$executeRawUnsafe(
      "DROP FUNCTION IF EXISTS refuse_failure_delete()",
    );
  };
}

// NOTE: the prune's DELETE as the server sees it, in this checkout's database only (#1194): every
// local worktree runs its suite on the same PostgreSQL, and another checkout's prune is not this
// one's. A query that only mentions the DELETE (this one, or another checkout's copy of it) reads
// pg_stat_activity, which a prune never does.
const activePrunes = async () =>
  Number(
    (
      await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND state = 'active'
          AND query LIKE '%DELETE FROM password_failures f USING picked%'
          AND query NOT LIKE '%pg_stat_activity%'`
    )[0]?.n ?? 0,
  );

// NOTE: holds every prune that starts until `open()` (#1194). A per-statement trigger waits on a row
// the test writes, so a second prune would be held too, with no row left to take. The prune's
// statement_timeout cancels the wait once, at 200 ms, and the trigger takes that cancel and keeps
// waiting: without it a loaded machine could end the first prune before the second check, and the
// one-at-a-time test would pass without one prune ever overlapping another. The hold gives up on its
// own after 10 s, well past the test, so a check that came to await its
// prune again fails the test instead of hanging the run with the table locked, and a gate left by an
// interrupted run is dropped before a new one is made. The function runs as the test's owner role,
// since the app's role, which runs the prune, may not read the gate.
async function holdPrunes() {
  await prisma.$executeRawUnsafe("DROP TABLE IF EXISTS prune_gate");
  await prisma.$executeRawUnsafe(
    "CREATE TABLE prune_gate (open boolean NOT NULL)",
  );
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION hold_failure_delete() RETURNS trigger AS $$
    DECLARE
      deadline timestamptz := clock_timestamp() + interval '10 seconds';
    BEGIN
      LOOP
        BEGIN
          EXIT WHEN EXISTS (SELECT 1 FROM prune_gate WHERE open);
          IF clock_timestamp() > deadline THEN
            RAISE EXCEPTION 'prune held past its deadline';
          END IF;
          PERFORM pg_sleep(0.02);
        EXCEPTION WHEN query_canceled THEN
          NULL;
        END;
      END LOOP;
      RETURN NULL;
    END $$ LANGUAGE plpgsql SECURITY DEFINER`);
  await prisma.$executeRawUnsafe(
    "DROP TRIGGER IF EXISTS hold_failure_delete ON password_failures",
  );
  await prisma.$executeRawUnsafe(
    "CREATE TRIGGER hold_failure_delete BEFORE DELETE ON password_failures FOR EACH STATEMENT EXECUTE FUNCTION hold_failure_delete()",
  );
  return async () => {
    await prisma.$executeRawUnsafe("INSERT INTO prune_gate VALUES (true)");
    await pruneSettled();
    await dropPruneHold();
  };
}

async function dropPruneHold() {
  await prisma.$executeRawUnsafe(
    "DROP TRIGGER IF EXISTS hold_failure_delete ON password_failures",
  );
  await prisma.$executeRawUnsafe(
    "DROP FUNCTION IF EXISTS hold_failure_delete()",
  );
  await prisma.$executeRawUnsafe("DROP TABLE IF EXISTS prune_gate");
}

// NOTE: #1194. Inside a request the prune starts in the route's `onAfterResponse`, which Elysia runs
// on the next turn of the event loop after the response, so a test lets that turn pass before it
// waits for the prune.
const afterResponses = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

async function pruneSettled() {
  await afterResponses();
  await passwordPruneSettled();
}

// NOTE: the most prunes seen deleting at once over `ms`: a second prune that wrongly started is held
// by the same hold, or waits on the same lock, so it shows up within that time.
async function mostPrunesFor(ms: number) {
  let most = 0;
  const end = performance.now() + ms;
  while (performance.now() < end) {
    most = Math.max(most, await activePrunes());
  }
  return most;
}

const prunesStarting = () =>
  until("the prune to start", async () => (await activePrunes()) === 1);

// NOTE: takes the subject's advisory lock in a transaction of its own, the one the check takes, and
// keeps it until `release()`, with the holder's backend pid for `waitUntilBlocked`.
async function holdSubjectLock(subject: string) {
  let letGo = () => {};
  const released = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let held: (pid: number) => void = () => {};
  const isHeld = new Promise<number>((resolve) => {
    held = resolve;
  });
  const holder = prisma.$transaction(
    async (tx) => {
      const [row] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${subject}, 1188))`;
      held(row?.pid ?? -1);
      await released;
    },
    { timeout: 15_000 },
  );
  const pid = await isHeld;
  return {
    pid,
    release: async () => {
      letGo();
      await holder;
    },
  };
}

const failureIds = async () =>
  (
    await prisma.passwordFailure.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    })
  ).map((row) => row.id);

const RATE_LIMITED = { error: "Rate limit exceeded. Please try again later." };

describeIntegration("per-account password budget", () => {
  // NOTE: a run cut short inside a held prune leaves its trigger behind, and every later delete
  // would wait on it, so a new run starts without one.
  beforeAll(() => dropPruneHold());
  beforeEach(() => resetPasswordPruneInterval());

  // NOTE: #1196 (fullstack-master#915). The hour is full with its oldest failure half a second short of
  // 17 minutes old, so a slot frees in 43 minutes and half a second, which the headers round up to 2581
  // seconds. Through the root app, whose IP limiter has room and already wrote its own one-minute
  // window into these headers, an account and an address with no account with the same history get
  // the same body and the same headers, to the second.
  test("over budget, the 429 tells when a slot frees, the same for an account and an address with no account", async () => {
    const at = Date.now();
    const ana = await createUser("ana@example.com");
    const ghost = "ghost@example.com";
    const history = [
      17 * MINUTE - 500,
      ...repeat(PASSWORD_FAILURES_PER_HOUR - 1, MINUTE),
    ];
    await seedFailures(accountSubject(ana.id, ana.passwordHash), history, at);
    await seedFailures(addressSubject(ghost), history, at);
    const [real, none] = await atFrozenTime(at, async () => [
      await loginThroughApp(ana.email, PASSWORD),
      await loginThroughApp(ghost, WRONG),
    ]);
    const expected = {
      limit: String(PASSWORD_FAILURES_PER_HOUR),
      remaining: "0",
      reset: "2581",
      retryAfter: "2581",
    };
    expect(real.status).toBe(429);
    expect(real.limits).toEqual(expected);
    expect(none.status).toBe(429);
    expect(none.limits).toEqual(expected);
    expect(none.json).toEqual(real.json);
    expect(real.json).toEqual(RATE_LIMITED);
  });

  test("over the daily budget with a quiet hour, the wait is until the day frees a slot", async () => {
    const now = new Date();
    const subject = addressSubject("daily@example.com");
    await seedFailures(
      subject,
      [
        19 * 60 * MINUTE,
        ...repeat(PASSWORD_FAILURES_PER_DAY - 1, 2 * 60 * MINUTE),
      ],
      now.getTime(),
    );
    expect(await checkPasswordWithinBudget(subject, WRONG, null, now)).toEqual({
      outcome: "limited",
      wait: {
        freesAt: now.getTime() + 5 * 60 * MINUTE,
        limit: PASSWORD_FAILURES_PER_DAY,
      },
    });
  });

  test("with both windows full, the wait is the longer one", async () => {
    const now = new Date();
    const subject = addressSubject("both@example.com");
    await seedFailures(
      subject,
      [
        40 * MINUTE,
        ...repeat(PASSWORD_FAILURES_PER_HOUR - 1, MINUTE),
        22 * 60 * MINUTE,
        ...repeat(
          PASSWORD_FAILURES_PER_DAY - PASSWORD_FAILURES_PER_HOUR - 1,
          3 * 60 * MINUTE,
        ),
      ],
      now.getTime(),
    );
    expect(await checkPasswordWithinBudget(subject, WRONG, null, now)).toEqual({
      outcome: "limited",
      wait: {
        freesAt: now.getTime() + 2 * 60 * MINUTE,
        limit: PASSWORD_FAILURES_PER_DAY,
      },
    });
  });

  // NOTE: #1196 (fullstack-master#915). Generated on first use, the dummy hash cost the first unknown
  // address on a fresh replica a generation on top of the verification. It is a constant now, and the
  // test ties it to the algorithm and cost hashPassword really uses.
  test("an address with no account costs exactly one verification, against a hash like hashPassword's", async () => {
    const [, algorithm, cost] = (await hashPassword("anything")).split("$");
    expect(DUMMY_PASSWORD_HASH.split("$").slice(1, 3)).toEqual([
      algorithm as string,
      cost as string,
    ]);
    expect(await Bun.password.verify("anything", DUMMY_PASSWORD_HASH)).toBe(
      false,
    );
    const hash = spyOn(Bun.password, "hash");
    const verify = spyOn(Bun.password, "verify");
    try {
      const result = await checkPasswordWithinBudget(
        addressSubject("first@example.com"),
        WRONG,
        null,
      );
      expect(result.outcome).toBe("wrong");
      expect(hash).not.toHaveBeenCalled();
      expect(verify).toHaveBeenCalledTimes(1);
      expect(verify.mock.calls[0]?.[1]).toBe(DUMMY_PASSWORD_HASH);
    } finally {
      hash.mockRestore();
      verify.mockRestore();
    }
  });

  test("a few typos and then the right password signs in, and only the typos count", async () => {
    const ana = await createUser("ana@example.com");
    for (let i = 0; i < 3; i++) {
      expect((await login(ana.email, WRONG)).status).toBe(401);
    }
    const ok = await login(ana.email, PASSWORD);
    expect(ok.status).toBe(200);
    expect(ok.session).not.toBeNull();
    expect(await prisma.passwordFailure.count()).toBe(3);
  });

  test("past the hourly budget the right password is refused like the IP limiter, and another account is untouched", async () => {
    const ana = await createUser("ana@example.com");
    const bia = await createUser("bia@example.com");
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR - 1, 10 * MINUTE),
    );
    expect((await login(ana.email, WRONG)).status).toBe(401);

    const refused = await login(ana.email, PASSWORD);
    expect(refused.status).toBe(429);
    expect(refused.json).toEqual(RATE_LIMITED);
    expect(refused.session).toBeNull();

    expect((await login(bia.email, PASSWORD)).status).toBe(200);
  });

  // NOTE: verifier on #1189. The IP limiter answers before the locale middleware, in the server's
  // default locale, so the account's refusal must not follow the caller's language either.
  test("in another language the account's 429 still reads exactly like the IP limiter's", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
    );
    // NOTE: through the locale middleware, which src/app.ts mounts in front of the API.
    const localized = new Elysia().use(localeMiddleware).use(api);
    const refused = await localized.handle(
      new BunRequest("http://localhost/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept-language": "pt-BR",
        },
        body: JSON.stringify({ email: ana.email, password: PASSWORD }),
      }),
    );
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual(RATE_LIMITED);
  });

  test("an address with no account runs out at the same point, with the same answers, and is never stored as typed", async () => {
    const ana = await createUser("ana@example.com");
    const ghost = "ghost@example.com";
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR - 1, 10 * MINUTE),
    );
    await seedFailures(
      addressSubject(ghost),
      repeat(PASSWORD_FAILURES_PER_HOUR - 1, 10 * MINUTE),
    );
    for (const expected of [401, 429]) {
      const real = await login(ana.email, WRONG);
      const none = await login(ghost, WRONG);
      expect([real.status, none.status]).toEqual([expected, expected]);
      expect(none.json).toEqual(real.json);
    }
    const subjects = await prisma.passwordFailure.findMany({
      select: { subject: true },
    });
    expect(subjects.some((s) => s.subject.includes(ghost))).toBe(false);
  });

  // NOTE: projects refuses more rows than the template: a deactivated account and a pending one (an
  // agent holds no password at all, users_agent_has_no_credentials_check). Each is checked against no
  // hash, so even its right password is a wrong one that costs budget, and neither tells itself apart
  // from an address with no account.
  test("an account that may not sign in answers like an unknown address, and its attempts count", async () => {
    const gone = await createUser("gone@example.com", {
      deactivatedAt: new Date(),
    });
    const pending = await prisma.user.create({
      data: {
        email: "pending@example.com",
        handle: "pending",
        pendingPasswordHash: await hashPassword(PASSWORD),
      },
    });
    const answers = new Set<string>();
    for (const email of [
      gone.email,
      pending.email as string,
      "nobody@example.com",
    ]) {
      const r = await login(email, PASSWORD);
      expect(`${email}: ${r.status}`).toBe(`${email}: 401`);
      answers.add(JSON.stringify(r.json));
    }
    expect(answers.size).toBe(1);
    expect(await prisma.passwordFailure.count()).toBe(3);
  });

  test("the hourly window rolls: a failure older than an hour frees its slot", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures(accountSubject(ana.id, ana.passwordHash), [
      61 * MINUTE,
      ...repeat(PASSWORD_FAILURES_PER_HOUR - 1, 30 * MINUTE),
    ]);
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
  });

  test("the daily budget holds even when the last hour is quiet, rolls after a day, and the check prunes what expired", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures(
      subject,
      repeat(PASSWORD_FAILURES_PER_DAY, 2 * 60 * MINUTE),
    );
    expect((await login(ana.email, PASSWORD)).status).toBe(429);

    await prisma.passwordFailure.updateMany({
      where: { subject },
      data: { createdAt: new Date(Date.now() - 25 * 60 * MINUTE) },
    });
    const other = addressSubject("someone-else@example.com");
    await seedFailures(other, [25 * 60 * MINUTE, 10 * MINUTE]);
    await pruneSettled();
    resetPasswordPruneInterval();
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
    await pruneSettled();
    const left = await prisma.passwordFailure.findMany({
      select: { subject: true },
    });
    expect(left).toEqual([{ subject: other }]);
  });

  test("a refused attempt is not counted, so a locked account drains on schedule", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures(
      subject,
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
    );
    for (let i = 0; i < 3; i++) {
      expect((await login(ana.email, WRONG)).status).toBe(429);
    }
    expect(await prisma.passwordFailure.count({ where: { subject } })).toBe(
      PASSWORD_FAILURES_PER_HOUR,
    );
  });

  test("concurrent wrong guesses stop exactly at the budget", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures(
      subject,
      repeat(PASSWORD_FAILURES_PER_HOUR - 3, 10 * MINUTE),
    );
    // NOTE: #1196 (fullstack-master#915). The subject's lock is held from another connection until every check is parked
    // behind it, so the transactions provably overlap: each check awaits bcrypt before its
    // transaction, and without the hold they could run one after another and pass with no lock.
    // NOTE: the app's pool here is seven connections (`DATABASE_POOL_MAX` 10, split by pool-budget.ts,
    // the holder and the poll on the system client's three), and the first check's prune takes one
    // of them, so six checks park without any of them waiting for a connection past Prisma's two
    // seconds to start a transaction.
    const holding = await holdSubjectLock(subject);
    let checks: Promise<PasswordCheck[]>;
    try {
      checks = Promise.all(
        Array.from({ length: 6 }, () =>
          checkPasswordWithinBudget(subject, WRONG, ana.passwordHash),
        ),
      );
      expect(
        await waitUntilBlocked(prisma, holding.pid, 6),
      ).toBeGreaterThanOrEqual(0);
    } finally {
      await holding.release();
    }
    const wrong = await checks;
    expect(wrong.filter((r) => r.outcome === "wrong").length).toBe(3);
    expect(wrong.filter((r) => r.outcome === "limited").length).toBe(3);
    expect(await prisma.passwordFailure.count({ where: { subject } })).toBe(
      PASSWORD_FAILURES_PER_HOUR,
    );
  });

  // NOTE: #1196 (fullstack-master#915). A check parked on the lock under REPEATABLE READ keeps the snapshot it took before
  // the lock was its own, and counts without the failure the holder committed meanwhile. The default is
  // moved for this test only, and the app's pool reconnects so it applies.
  // NOTE: fazer-ai/projects#1421. It is moved for the app's role in this database, never for the whole
  // database: a connection keeps the default it was opened with, so one of the system's pool opened
  // here by background work stayed in REPEATABLE READ after the reset, and a later file's concurrent
  // writes answered 500 (40001). The app's pool is the only one that reconnects on the way out.
  // NOTE: the move goes through the superuser URL the suite was given (tests/utils/test-roles.ts).
  test("on a database that defaults to REPEATABLE READ, a check that waited on the lock counts the failure committed meanwhile", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures(
      subject,
      repeat(PASSWORD_FAILURES_PER_HOUR - 1, 10 * MINUTE),
    );
    const [{ db, role } = { db: "", role: "" }] = await appPrisma.$queryRaw<
      { db: string; role: string }[]
    >`SELECT current_database() AS db, current_user AS role`;
    const superuser = new Bun.SQL(process.env.TEST_DATABASE_URL as string);
    await superuser.unsafe(
      `ALTER ROLE "${role}" IN DATABASE "${db}" SET default_transaction_isolation = 'repeatable read'`,
    );
    try {
      await appPrisma.$disconnect();
      expect(await isolationOfNew(config.databaseUrl)).toBe("repeatable read");
      expect(await isolationOfNew(config.migrationDatabaseUrl)).toBe(
        "read committed",
      );
      const holding = await holdSubjectLock(subject);
      let check: Promise<PasswordCheck>;
      try {
        check = checkPasswordWithinBudget(subject, WRONG, ana.passwordHash);
        expect(
          await waitUntilBlocked(prisma, holding.pid, 1),
        ).toBeGreaterThanOrEqual(0);
        await seedFailures(subject, [MINUTE]);
      } finally {
        await holding.release();
      }
      expect((await check).outcome).toBe("limited");
      expect(await prisma.passwordFailure.count({ where: { subject } })).toBe(
        PASSWORD_FAILURES_PER_HOUR,
      );
    } finally {
      await superuser.unsafe(
        `ALTER ROLE "${role}" IN DATABASE "${db}" RESET default_transaction_isolation`,
      );
      await superuser.close();
      await passwordPruneSettled();
      await appPrisma.$disconnect();
    }
  });

  test("the right password never writes a failure, even one short of the budget and side by side", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures(
      subject,
      repeat(PASSWORD_FAILURES_PER_HOUR - 1, 10 * MINUTE),
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        checkPasswordWithinBudget(subject, PASSWORD, ana.passwordHash),
      ),
    );
    expect(results.map((r) => r.outcome)).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
    expect(await prisma.passwordFailure.count({ where: { subject } })).toBe(
      PASSWORD_FAILURES_PER_HOUR - 1,
    );
  });

  test("with two-step verification on, the password step past the budget hands out no token", async () => {
    const ana = await createUser("ana@example.com");
    await prisma.user.update({
      where: { id: ana.id },
      data: { totpEnabledAt: new Date() },
    });
    expect((await login(ana.email, PASSWORD)).json.twoFactorRequired).toBe(
      true,
    );
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
    );
    const refused = await login(ana.email, PASSWORD);
    expect(refused.status).toBe(429);
    expect(refused.json.twoFactorToken).toBeUndefined();
  });

  test("a wrong current password on the two-step and passkey routes spends the login's budget", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR - 2, 10 * MINUTE),
    );
    expect(
      (await call(ana.cookie, "POST", "/auth/2fa/enroll", { password: WRONG }))
        .status,
    ).toBe(400);
    expect(
      (
        await call(ana.cookie, "POST", "/auth/passkeys/register/options", {
          password: WRONG,
        })
      ).status,
    ).toBe(400);
    expect((await login(ana.email, PASSWORD)).status).toBe(429);
  });

  test("over budget, every route that takes the current password refuses even the right one and changes nothing", async () => {
    const ana = await createUser("ana@example.com");
    const at = Date.now();
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
      at,
    );
    // NOTE: #1196 (fullstack-master#915). The same answer on every route, with the wait that applies:
    // the seeded failures are ten minutes old, so the hour frees a slot in fifty.
    const refusedLike = (r: Awaited<ReturnType<typeof call>>, path: string) => {
      expect(`${path}: ${r.status}`).toBe(`${path}: 429`);
      expect(r.json).toEqual(RATE_LIMITED);
      expect(r.limits).toEqual({
        limit: String(PASSWORD_FAILURES_PER_HOUR),
        remaining: "0",
        reset: String(50 * 60),
        retryAfter: String(50 * 60),
      });
    };
    const [enroll, passkey] = await atFrozenTime(at, async () => [
      await call(ana.cookie, "POST", "/auth/2fa/enroll", {
        password: PASSWORD,
      }),
      await call(ana.cookie, "POST", "/auth/passkeys/register/options", {
        password: PASSWORD,
      }),
    ]);
    refusedLike(enroll, "/auth/2fa/enroll");
    expect(enroll.json.secret).toBeUndefined();
    refusedLike(passkey, "/auth/passkeys/register/options");
    expect(passkey.json.challenge).toBeUndefined();
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
      select: { totpPendingSecret: true },
    });
    expect(row.totpPendingSecret).toBeNull();

    await prisma.user.update({
      where: { id: ana.id },
      data: { totpEnabledAt: new Date() },
    });
    for (const path of ["/auth/2fa/disable", "/auth/2fa/recovery-codes"]) {
      const r = await atFrozenTime(at, () =>
        call(ana.cookie, "POST", path, { password: PASSWORD, code: "123456" }),
      );
      refusedLike(r, path);
    }
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
      select: { totpEnabledAt: true },
    });
    expect(after.totpEnabledAt).not.toBeNull();
  });

  // NOTE: fazer-ai/fullstack-master#893. Nothing deletes the old password's rows on a change: they no
  // longer count, and a delete that failed in the swap's transaction would abort the change.
  test("a new password ends the count, and the change goes through even when no failure can be deleted", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
    );
    const release = await refuseFailureDeletes(false);
    try {
      const newHash = await hashPassword("brand-new-password");
      expect(await updatePasswordHash(ana.id, ana.passwordHash, newHash)).toBe(
        true,
      );
      expect((await login(ana.email, "brand-new-password")).status).toBe(200);
      expect(await prisma.passwordFailure.count()).toBe(
        PASSWORD_FAILURES_PER_HOUR,
      );
    } finally {
      await release();
    }
  });

  test("a hash changed by any writer starts a fresh budget, even with the old failures left behind", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
    );
    // NOTE: what an operator's write to the row, or a replica still on the code before the budget, does:
    // it swaps the hash and knows nothing of password_failures.
    await prisma.user.update({
      where: { id: ana.id },
      data: { passwordHash: await hashPassword("brand-new-password") },
    });
    expect((await login(ana.email, "brand-new-password")).status).toBe(200);
    expect(await prisma.passwordFailure.count()).toBe(
      PASSWORD_FAILURES_PER_HOUR,
    );
  });

  // NOTE: fazer-ai/fullstack-master#892. The prune is housekeeping: the windows never count an expired row, so a refused
  // delete is logged and the check answers as it would have.
  test("when the database refuses the prune, the right password signs in and a wrong one still counts", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures(subject, [30 * 60 * MINUTE]);
    const [expired] = await failureIds();
    const release = await refuseFailureDeletes(true);
    try {
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
      await pruneSettled();
      expect((await login(ana.email, WRONG)).status).toBe(401);
      await pruneSettled();
      const rows = await prisma.passwordFailure.findMany({
        where: { subject },
        orderBy: { id: "asc" },
      });
      expect(rows.map((row) => row.id)[0]).toBe(expired as bigint);
      expect(rows).toHaveLength(2);
    } finally {
      await release();
    }
  });

  // NOTE: fazer-ai/fullstack-master#892. A row another transaction holds is skipped, not waited on: the check would
  // otherwise hang the login for as long as that lock lives.
  test("an expired row held by another transaction neither holds up a check nor stops the rest of the prune", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures("e:held", [30 * 60 * MINUTE]);
    await seedFailures("e:free", [30 * 60 * MINUTE]);
    await seedFailures("e:recent", [2 * 60 * MINUTE]);
    const [held, , recent] = await failureIds();
    let letGo = () => {};
    const released = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM password_failures WHERE id = ${held} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 8_000 },
    );
    try {
      await isLocked;
      // NOTE: a prune that waited on the lock would sit here until the holder's transaction times
      // out and rolls back, and then delete the held row too, which the next line refuses.
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
      await pruneSettled();
      expect(await failureIds()).toEqual([held as bigint, recent as bigint]);
    } finally {
      letGo();
      await holder;
    }
    resetPasswordPruneInterval();
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
    await pruneSettled();
    expect(await failureIds()).toEqual([recent as bigint]);
  });

  // NOTE: fazer-ai/fullstack-master#892. SKIP LOCKED passes over a held row, not a lock on the whole table: a plain CREATE
  // INDEX holds SHARE, which the counts pass and the DELETE waits on. The statement_timeout bounds it.
  test("a lock on the whole table makes the prune give up in a moment, and the expired row waits", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures("e:expired", [30 * 60 * MINUTE]);
    let letGo = () => {};
    const released = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE password_failures IN SHARE MODE`;
        locked();
        await released;
      },
      { timeout: 8_000 },
    );
    try {
      await isLocked;
      // NOTE: a prune with no statement_timeout would sit here until the holder's transaction times out,
      // and then delete the expired row, which the next line refuses.
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
      await pruneSettled();
      expect(await prisma.passwordFailure.count()).toBe(1);
    } finally {
      letGo();
      await holder;
    }
  });

  // NOTE: fazer-ai/fullstack-master#897. A delete that takes long (a slow scan, a slow trigger) is
  // not a lock wait: the statement_timeout is what keeps it from holding the check.
  test("a slow prune gives up instead of holding up the check, and the expired row waits", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures("e:expired", [30 * 60 * MINUTE]);
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION slow_failure_delete() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_sleep(3);
        RETURN OLD;
      END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(
      "DROP TRIGGER IF EXISTS slow_failure_delete ON password_failures",
    );
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER slow_failure_delete BEFORE DELETE ON password_failures FOR EACH ROW EXECUTE FUNCTION slow_failure_delete()",
    );
    try {
      // NOTE: a prune with no statement_timeout sleeps the 3 s and deletes the row, which the
      // elapsed time and the count refuse.
      const started = performance.now();
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
      expect(performance.now() - started).toBeLessThan(1500);
      await pruneSettled();
      expect(await prisma.passwordFailure.count()).toBe(1);
    } finally {
      await prisma.$executeRawUnsafe(
        "DROP TRIGGER IF EXISTS slow_failure_delete ON password_failures",
      );
      await prisma.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS slow_failure_delete()",
      );
    }
  });

  // NOTE: #1194. The prune is housekeeping and the answer never waits on its delete: a held delete is
  // still running when the login has answered.
  test("the login answers while a slow prune is still deleting", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures("e:expired", [30 * 60 * MINUTE]);
    const open = await holdPrunes();
    try {
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
      await prunesStarting();
      // NOTE: a prune that outlives the minute (stuck waiting for a connection, say) is still the
      // only one: the next check leaves it alone instead of starting a second.
      resetPasswordPruneInterval();
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
      await afterResponses();
      expect(await mostPrunesFor(300)).toBe(1);
    } finally {
      await open();
    }
    expect(await prisma.passwordFailure.count()).toBe(0);
  });

  // NOTE: #1194. The prune starts once the check has its answer, so it never takes a pool connection
  // ahead of the check it came with. A check held on its account's lock has started none yet.
  test("a check waiting on its account's lock has started no prune, and starts one once it answers", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures("e:expired", [30 * 60 * MINUTE]);
    const open = await holdPrunes();
    let letGo = () => {};
    const released = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${subject}, 1188))`;
        locked();
        await released;
      },
      { timeout: 8_000 },
    );
    try {
      await isLocked;
      const answer = login(ana.email, PASSWORD);
      const waiting = async () =>
        Number(
          (
            await prisma.$queryRaw<{ n: bigint }[]>`
              SELECT count(*) AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND wait_event = 'advisory'`
          )[0]?.n ?? 0,
        );
      await until("the check to wait on its account's lock", waiting);
      expect(await activePrunes()).toBe(0);
      letGo();
      await holder;
      expect((await answer).status).toBe(200);
      await prunesStarting();
    } finally {
      letGo();
      await holder;
      await open();
    }
  });

  // NOTE: #1194. The prune is due from the check whatever the route answers next, and a wrong password
  // is what writes failures: a 401, a 429 and a login that fails after its check each start it once
  // the response is out.
  test("a 401, a 429 and a login that fails after its check each start the prune once the response is out", async () => {
    const ana = await createUser("ana@example.com");
    const bia = await createUser("bia@example.com");
    await seedFailures(
      accountSubject(bia.id, bia.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, MINUTE),
    );
    const startsAPrune = async (
      status: (code: number) => boolean,
      email: string,
      password: string,
    ) => {
      resetPasswordPruneInterval();
      // NOTE: the status alone, since a route that failed answers no JSON.
      const res = await withNativeResponse(() =>
        api.handle(
          new BunRequest("http://localhost/auth/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, password }),
          }),
        ),
      );
      expect(status(res.status)).toBe(true);
      await afterResponses();
      expect(passwordPruneRunning()).toBe(true);
      await passwordPruneSettled();
    };
    await startsAPrune((code) => code === 401, ana.email, WRONG);
    await startsAPrune((code) => code === 429, bia.email, PASSWORD);
    // NOTE: with two-step verification on, a right password writes a pending challenge after the
    // check, and a database that refuses that write fails the route after the check marked the prune.
    await prisma.user.update({
      where: { id: ana.id },
      data: { totpEnabledAt: new Date() },
    });
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION refuse_challenge_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'database refused the challenge';
      END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER refuse_challenge_insert BEFORE INSERT ON two_factor_challenges FOR EACH ROW EXECUTE FUNCTION refuse_challenge_insert()",
    );
    try {
      await startsAPrune((code) => code >= 500, ana.email, PASSWORD);
    } finally {
      await prisma.$executeRawUnsafe(
        "DROP TRIGGER IF EXISTS refuse_challenge_insert ON two_factor_challenges",
      );
      await prisma.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS refuse_challenge_insert()",
      );
    }
  });

  // NOTE: #1194. DATABASE_POOL_MAX=2 leaves the app's client one connection, and a prune started during
  // the login, before or after the check, took it from the rest of the login for its 200 ms bound. In
  // a process with that pool and a lock on the table, the login answers with no prune running, and
  // the prune starts after it.
  test("with the app's pool down to one connection, the login answers before its prune starts", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures("e:expired", [30 * 60 * MINUTE]);
    let letGo = () => {};
    const released = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE password_failures IN SHARE MODE`;
        locked();
        await released;
      },
      { timeout: 60_000 },
    );
    try {
      await isLocked;
      const child = Bun.spawn(
        ["bun", "integration-tests/helpers/password-prune-pool-of-two.ts"],
        {
          cwd: `${import.meta.dir}/..`,
          env: {
            ...process.env,
            DATABASE_POOL_MAX: "2",
            JOBS_ENABLED: "false",
            LOGIN_EMAIL: ana.email,
            LOGIN_PASSWORD: PASSWORD,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(`${code}: ${err.slice(-400)}`).toStartWith("0:");
      const line = out.split("\n").find((l) => l.startsWith("REPORT ")) ?? "";
      const report = JSON.parse(line.slice("REPORT ".length) || "{}");
      expect(report).toMatchObject({
        status: 200,
        runningAtAnswer: false,
        startedAfter: true,
      });
    } finally {
      letGo();
      await holder;
    }
    expect(await prisma.passwordFailure.count()).toBe(1);
  });

  // NOTE: #1194. Logins at once under a lock on the table would each queue a prune for a pool
  // connection, and a small pool hands the checks out only after them. One prune per process at a
  // time keeps that queue to one.
  test("logins at once under a table lock start one prune, not one each", async () => {
    const users = await Promise.all(
      ["ana", "bia", "cris", "duda", "edu"].map((name) =>
        createUser(`${name}@example.com`),
      ),
    );
    await seedFailures("e:expired", [30 * 60 * MINUTE]);
    let letGo = () => {};
    const released = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE password_failures IN SHARE MODE`;
        locked();
        await released;
      },
      { timeout: 8_000 },
    );
    try {
      await isLocked;
      let most = 0;
      let done = false;
      const logins = Promise.all(
        users.map((user) => login(user.email, PASSWORD)),
      ).finally(() => {
        done = true;
      });
      while (!done) {
        most = Math.max(most, await activePrunes());
      }
      expect((await logins).map((res) => res.status)).toEqual(
        users.map(() => 200),
      );
      await afterResponses();
      // NOTE: the prunes start once the responses are out, and one gives up only at its 200 ms bound,
      // so sampling for that long sees any second one.
      most = Math.max(most, await mostPrunesFor(200));
      expect(most).toBe(1);
    } finally {
      letGo();
      await holder;
      await pruneSettled();
    }
  });

  // NOTE: #1194. The windows are filtered in the count itself, so an expired row that no prune has
  // removed yet never counts, now that the prune runs at most once a minute and off the response path.
  test("a day's worth of expired failures left in the table does not limit the account", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    await seedFailures(
      subject,
      repeat(PASSWORD_FAILURES_PER_DAY, 25 * 60 * MINUTE),
    );
    const release = await refuseFailureDeletes(true);
    try {
      expect((await login(ana.email, PASSWORD)).status).toBe(200);
      await pruneSettled();
      expect(await prisma.passwordFailure.count({ where: { subject } })).toBe(
        PASSWORD_FAILURES_PER_DAY,
      );
    } finally {
      await release();
    }
  });

  // NOTE: #1194. A process with constant logins prunes at most once a minute, so the prune does not
  // keep a pool connection busy between batches. The check's own `now` stands in for the clock.
  test("a check within a minute of the last prune starts none, and one a minute later does", async () => {
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    const start = new Date();
    const at = (ms: number) => new Date(start.getTime() + ms);
    await checkPasswordWithinBudget(subject, PASSWORD, ana.passwordHash, at(0));
    await pruneSettled();
    await seedFailures("e:expired", [30 * 60 * MINUTE]);
    await checkPasswordWithinBudget(
      subject,
      PASSWORD,
      ana.passwordHash,
      at(PRUNE_EVERY_MS - 1),
    );
    await pruneSettled();
    expect(await prisma.passwordFailure.count()).toBe(1);
    await checkPasswordWithinBudget(
      subject,
      PASSWORD,
      ana.passwordHash,
      at(PRUNE_EVERY_MS),
    );
    await pruneSettled();
    expect(await prisma.passwordFailure.count()).toBe(0);
  });

  // NOTE: fazer-ai/fullstack-master#892. A day of attack leaves a backlog; each prune drains one bounded batch of it.
  test("a backlog of expired rows is drained one batch per prune, and a recent row stays", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures("e:backlog", repeat(PRUNE_BATCH + 1, 30 * 60 * MINUTE));
    await seedFailures("e:recent", [2 * 60 * MINUTE]);
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
    await pruneSettled();
    expect(await prisma.passwordFailure.count()).toBe(2);
    resetPasswordPruneInterval();
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
    await pruneSettled();
    expect(
      await prisma.passwordFailure.findMany({ select: { subject: true } }),
    ).toEqual([{ subject: "e:recent" }]);
  });
  // NOTE: fazer-ai/fullstack-master#893. The operator's way back for a lost phone keeps the password, so emptying the count
  // is what lets the person in at once. The script talks to its own PrismaClient, so the test runs
  // it against the test database.
  test("bun reset-2fa empties the account's count, and fails loudly when the database refuses", async () => {
    const ana = await createUser("ana@example.com");
    const bia = await createUser("bia@example.com");
    for (const user of [ana, bia]) {
      await seedFailures(
        accountSubject(user.id, user.passwordHash),
        repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
      );
      await prisma.user.update({
        where: { id: user.id },
        data: { totpSecret: "x", totpEnabledAt: new Date() },
      });
    }
    const run = (email: string) =>
      Bun.spawnSync(["bun", "scripts/reset-2fa.ts", email], {
        env: process.env,
      }).exitCode;
    expect(run(ana.email)).toBe(0);
    expect((await login(ana.email, PASSWORD)).status).toBe(200);

    const release = await refuseFailureDeletes(false);
    try {
      expect(run(bia.email)).not.toBe(0);
      expect((await login(bia.email, PASSWORD)).status).toBe(429);
      // NOTE: one transaction: the refused delete leaves the 2FA on too.
      expect(
        await prisma.user.findUniqueOrThrow({
          where: { id: bia.id },
          select: { totpSecret: true, totpEnabledAt: true },
        }),
      ).toEqual({ totpSecret: "x", totpEnabledAt: expect.any(Date) });
    } finally {
      await release();
    }
  });

  // NOTE: #1233 (fullstack-master#944). The request's scope stays visible to the caller of `app.handle()` after the response,
  // and a check there found it, marked it and started nothing, since its `onAfterResponse` had run.
  test("a check in the caller's chain after a request answered starts its prune at once", async () => {
    const ana = await createUser("ana@example.com");
    resetPasswordPruneInterval();
    const res = await withNativeResponse(() =>
      api.handle(
        new BunRequest("http://localhost/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: ana.email, password: WRONG }),
        }),
      ),
    );
    expect(res.status).toBe(401);
    await pruneSettled();
    resetPasswordPruneInterval();
    const check = await checkPasswordWithinBudget(
      accountSubject(ana.id, ana.passwordHash),
      WRONG,
      ana.passwordHash,
    );
    expect(check.outcome).toBe("wrong");
    expect(passwordPruneRunning()).toBe(true);
    await passwordPruneSettled();
  });

  // NOTE: #1233 (fullstack-master#939). Both IP limiters charge a login, and the strict one wrote its headers over the global
  // one's, so with the global window spent first and resetting last the 429 promised the strict
  // window's 20 s and the retry met the global limiter's 429. Measured through the root app in a
  // process of its own, with budgets of 3 and 2, in both orders.
  // NOTE: #1299 (fullstack-master#952). "sub-second": the account frees a slot 59.5 s after the
  // login and the strict window resets 59.9 s after it. Both deadlines were rebuilt in whole
  // seconds and tied at 60, and the tie named the account's budget, so a retry at 60 s met the
  // strict limiter still closed.
  test.each([
    ["global-last", { limit: "3", reset: "51" }, 70_000, 5_000],
    ["strict-last", { limit: "2", reset: "50" }, 20_000, 5_000],
    ["sub-second", { limit: "2", reset: "60" }, 1_000, 59_500],
  ] as const)(
    "with both IP windows spent, the 429 waits for the one that resets last (%s)",
    async (scenario, expected, last, accountWait) => {
      const bia = await createUser("bia@example.com");
      const start = Date.now();
      // NOTE: the hour frees its oldest slot `accountWait` after the last login.
      await seedFailures(
        accountSubject(bia.id, bia.passwordHash),
        repeat(PASSWORD_FAILURES_PER_HOUR, 60 * MINUTE - accountWait),
        start + last,
      );
      const child = Bun.spawn(
        ["bun", "integration-tests/helpers/password-budget-both-limiters.ts"],
        {
          cwd: `${import.meta.dir}/..`,
          env: {
            ...process.env,
            RATE_LIMIT_PER_MIN: "3",
            STRICT_RATE_LIMIT_PER_MIN: "2",
            SCENARIO: scenario,
            START: String(start),
            LOGIN_EMAIL: bia.email,
            LOGIN_PASSWORD: PASSWORD,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(`${code}: ${err.slice(-400)}`).toStartWith("0:");
      const line = out.split("\n").find((l) => l.startsWith("REPORT ")) ?? "";
      expect(JSON.parse(line.slice("REPORT ".length) || "{}")).toEqual({
        status: 429,
        limit: expected.limit,
        reset: expected.reset,
        retryAfter: expected.reset,
      });
    },
  );

  // NOTE: #1233. A signed-in request skips the global limiter and spends the per-person one, which
  // writes its headers after the strict one, so the 429 read the per-person window alone: with the
  // strict window resetting last it promised a retry the strict limiter refuses. Both orders, through
  // the root app in a process of its own.
  test.each([
    ["strict-last", { limit: "2", reset: "50" }],
    ["person-last", { limit: "3", reset: "50" }],
  ] as const)(
    "signed in, with the strict and per-person windows spent, the 429 waits for the one that resets last (%s)",
    async (scenario, expected) => {
      const bia = await createUser("bia@example.com");
      const start = Date.now();
      const last = scenario === "strict-last" ? 50_000 : 20_000;
      // NOTE: the hour frees its oldest slot 5 s after the enrollment.
      await seedFailures(
        accountSubject(bia.id, bia.passwordHash),
        repeat(PASSWORD_FAILURES_PER_HOUR, 60 * MINUTE - 5_000),
        start + last,
      );
      const child = Bun.spawn(
        [
          "bun",
          "integration-tests/helpers/password-budget-signed-in-limiters.ts",
        ],
        {
          cwd: `${import.meta.dir}/..`,
          env: {
            ...process.env,
            RATE_LIMIT_PER_MIN: "997",
            STRICT_RATE_LIMIT_PER_MIN: "2",
            USER_RATE_LIMIT_PER_MIN: "3",
            SCENARIO: scenario,
            START: String(start),
            SESSION_COOKIE: bia.cookie,
            SESSION_PASSWORD: PASSWORD,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(`${code}: ${err.slice(-400)}`).toStartWith("0:");
      const line = out.split("\n").find((l) => l.startsWith("REPORT ")) ?? "";
      expect(JSON.parse(line.slice("REPORT ".length) || "{}")).toEqual({
        status: 429,
        limit: expected.limit,
        reset: expected.reset,
        retryAfter: expected.reset,
      });
    },
  );

  // NOTE: #1233 (fullstack-master#939). The once-a-minute bound counted from the check's time, so a prune that started at the
  // response, 50 s after its check, let a check 10 s later start a second one.
  test("a prune started at the response bounds the next one from that start", async () => {
    resetPasswordPruneInterval();
    const ana = await createUser("ana@example.com");
    const subject = accountSubject(ana.id, ana.passwordHash);
    const start = Date.now();
    const at = (ms: number) => setSystemTime(new Date(start + ms));
    const request = new BunRequest("http://localhost/auth/password");
    try {
      at(0);
      // NOTE: in a callback of its own, so the request's scope stays out of this test's chain.
      await new Promise<void>((resolve, reject) =>
        setImmediate(() => {
          enterPasswordPruneScope(request);
          checkPasswordWithinBudget(subject, PASSWORD, ana.passwordHash).then(
            () => resolve(),
            reject,
          );
        }),
      );
      expect(passwordPruneRunning()).toBe(false);
      at(50_000);
      startDuePasswordPrune(request);
      expect(passwordPruneRunning()).toBe(true);
      await passwordPruneSettled();
      at(60_000);
      await checkPasswordWithinBudget(subject, PASSWORD, ana.passwordHash);
      expect(passwordPruneRunning()).toBe(false);
      at(50_000 + PRUNE_EVERY_MS);
      await checkPasswordWithinBudget(subject, PASSWORD, ana.passwordHash);
      expect(passwordPruneRunning()).toBe(true);
      await passwordPruneSettled();
    } finally {
      setSystemTime();
    }
  });

  // NOTE: #1225 (fullstack-master#928). The account's wait rides on the IP limiter's headers, so when this request took the
  // last strict IP slot and that window resets later, the 429 keeps the IP window: a retry at the
  // account's wait would still be refused by the limiter.
  test("over budget on the last IP slot, the 429 keeps the IP window when it resets later", async () => {
    const bia = await createUser("bia@example.com");
    // NOTE: the hour frees its oldest slot in about 5 s.
    await seedFailures(
      accountSubject(bia.id, bia.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 60 * MINUTE - 5_000),
    );
    const limited = new Elysia()
      .use(strictRateLimitMiddleware(2))
      .group("/api", (group) => group.use(authController));
    const attempt = async () => {
      const res = await limited.handle(
        new BunRequest("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: bia.email, password: PASSWORD }),
        }),
      );
      await res.text();
      return { status: res.status, limits: limitHeaders(res.headers) };
    };
    const first = await attempt();
    expect(first.status).toBe(429);
    expect(first.limits.limit).toBe(String(PASSWORD_FAILURES_PER_HOUR));
    expect(Number(first.limits.retryAfter)).toBeLessThanOrEqual(5);
    const last = await attempt();
    expect(last.status).toBe(429);
    expect(last.limits.limit).toBe("2");
    expect(last.limits.remaining).toBe("0");
    expect(Number(last.limits.retryAfter)).toBeGreaterThan(5);
    expect(last.limits.reset).toBe(last.limits.retryAfter);
  });
});
