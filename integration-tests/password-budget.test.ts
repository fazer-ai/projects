import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import api from "@/api";
import {
  hashPassword,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import {
  accountSubject,
  addressSubject,
  checkPasswordWithinBudget,
  PASSWORD_FAILURES_PER_DAY,
  PASSWORD_FAILURES_PER_HOUR,
  PRUNE_BATCH,
} from "@/api/features/auth/password-budget.service";
import { authPlugin, LEGACY_COOKIE_NAME } from "@/api/lib/auth";
import { localeMiddleware } from "@/api/middlewares/locale";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";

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
  };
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
async function seedFailures(subject: string, ages: number[]) {
  const now = Date.now();
  await prisma.passwordFailure.createMany({
    data: ages.map((age) => ({ subject, createdAt: new Date(now - age) })),
  });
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

const failureIds = async () =>
  (
    await prisma.passwordFailure.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    })
  ).map((row) => row.id);

const RATE_LIMITED = { error: "Rate limit exceeded. Please try again later." };

describeIntegration("per-account password budget", () => {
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
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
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
      repeat(PASSWORD_FAILURES_PER_HOUR - 5, 10 * MINUTE),
    );
    const wrong = await Promise.all(
      Array.from({ length: 20 }, () =>
        checkPasswordWithinBudget(subject, WRONG, ana.passwordHash),
      ),
    );
    expect(wrong.filter((r) => r === "wrong").length).toBe(5);
    expect(wrong.filter((r) => r === "limited").length).toBe(15);
    expect(await prisma.passwordFailure.count({ where: { subject } })).toBe(
      PASSWORD_FAILURES_PER_HOUR,
    );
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
    expect(results).toEqual(["ok", "ok", "ok", "ok", "ok"]);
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
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
    );
    const enroll = await call(ana.cookie, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    expect(enroll.status).toBe(429);
    expect(enroll.json).toEqual(RATE_LIMITED);
    const passkey = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    expect(passkey.status).toBe(429);
    expect(passkey.json).toEqual(RATE_LIMITED);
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
      const r = await call(ana.cookie, "POST", path, {
        password: PASSWORD,
        code: "123456",
      });
      expect(`${path}: ${r.status}`).toBe(`${path}: 429`);
      expect(r.json).toEqual(RATE_LIMITED);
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
      expect((await login(ana.email, WRONG)).status).toBe(401);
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
      expect(await failureIds()).toEqual([held as bigint, recent as bigint]);
    } finally {
      letGo();
      await holder;
    }
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
    expect(await failureIds()).toEqual([recent as bigint]);
  });

  // NOTE: fazer-ai/fullstack-master#892. SKIP LOCKED passes over a held row, not a lock on the whole table: a plain CREATE
  // INDEX holds SHARE, which the counts pass and the DELETE waits on. The statement_timeout bounds it.
  test("a lock on the whole table holds up a check for a moment at most, and the expired row waits", async () => {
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

  // NOTE: fazer-ai/fullstack-master#892. A day of attack leaves a backlog; each check drains one bounded batch of it.
  test("a backlog of expired rows is drained one batch per check, and a recent row stays", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures("e:backlog", repeat(PRUNE_BATCH + 1, 30 * 60 * MINUTE));
    await seedFailures("e:recent", [2 * 60 * MINUTE]);
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
    expect(await prisma.passwordFailure.count()).toBe(2);
    expect((await login(ana.email, PASSWORD)).status).toBe(200);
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
});
