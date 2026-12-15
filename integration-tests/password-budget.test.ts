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

  test("a new password ends the count, so the owner who reset it signs in at once", async () => {
    const ana = await createUser("ana@example.com");
    await seedFailures(
      accountSubject(ana.id, ana.passwordHash),
      repeat(PASSWORD_FAILURES_PER_HOUR, 10 * MINUTE),
    );
    const newHash = await hashPassword("brand-new-password");
    expect(await updatePasswordHash(ana.id, ana.passwordHash, newHash)).toBe(
      true,
    );
    expect(await prisma.passwordFailure.count()).toBe(0);
    expect((await login(ana.email, "brand-new-password")).status).toBe(200);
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
});
