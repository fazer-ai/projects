import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import pg from "pg";
import api from "@/api";
import {
  activatePendingAccount,
  dropUnprovenCredentials,
  hashPassword,
  linkGoogleIdToUser,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import {
  completeSetup,
  initSetupState,
  isSetupRequired,
} from "@/api/features/auth/setup.service";
import {
  completeCodeSignIn,
  requestSignInCode,
  requestSignupCode,
} from "@/api/features/auth/signup.service";
import { COOKIE_NAME } from "@/api/lib/auth";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import { totpAt, totpStep } from "@/api/lib/totp";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { until } from "@/tests/utils/poll";
import { withPublishedBody } from "@/tests/utils/published-bodies";
import { withClockStopped } from "./helpers/clock";
import { whileWriting } from "./helpers/while-writing";

// NOTE: fazer-ai/projects#1028, behind EMAIL_CODE_LOGIN_ENABLED since #1032 (off by default). The sign-in
// by a code mailed to the address, next to the password and Google. What only the full app proves: the
// cookie a code issues, the same answer for every address, the budget shared with the other codes, the
// second step after the code, the take-back of an account whose address nobody proved, and both code
// routes refused while the flag is off.
const original = {
  setupTokenRequired: config.setupTokenRequired,
  signupEnabled: config.signupEnabled,
  passwordLoginEnabled: config.passwordLoginEnabled,
  emailCodeLoginEnabled: config.emailCodeLoginEnabled,
  accountVerification: config.accountVerification,
  mail: config.mail,
  allowedSignupDomains: config.allowedSignupDomains,
  allowedSignupEmails: config.allowedSignupEmails,
};

const PASSWORD = "a-password-123";

async function call(
  cookie: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = await withPublishedBody(
    method,
    `http://localhost${path}`,
    withNativeResponse(() =>
      api.handle(
        new BunRequest(`http://localhost${path}`, {
          method,
          headers: {
            ...(cookie ? { cookie } : {}),
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    ),
  );
  const text = await res.text();
  const setCookie = res.headers.get("set-cookie");
  return {
    status: res.status,
    session: setCookie?.match(new RegExp(`${COOKIE_NAME}=[^;]+`))?.[0] ?? null,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

async function me(session: string | null) {
  const r = await call(session, "GET", "/auth/me");
  return r.json;
}

function codeFromMail(text: string): string {
  const match = text.match(/^(\d{6})$/m);
  if (!match?.[1]) throw new Error(`no code in:\n${text}`);
  return match[1];
}

async function mailedCode(to: string) {
  const mail = await until(`the code for ${to}`, async () =>
    mailOutbox.findLast((m) => m.to === to),
  );
  return codeFromMail(mail.text);
}

async function finishSetup() {
  await prisma.user.create({
    data: {
      email: "admin@example.com",
      handle: "admin",
      googleId: "google-admin",
      role: "ADMIN",
      lastLoginAt: new Date(),
    },
  });
  completeSetup();
}

// NOTE: confirms with this step and leaves the next one to the caller, so a 30 s step that turns in
// between leaves both codes inside the window.
async function anaWithSecondStep() {
  const ana = await prisma.user.create({
    data: {
      email: "ana@example.com",
      handle: "ana",
      passwordHash: await hashPassword(PASSWORD),
    },
  });
  const login = await call(null, "POST", "/auth/login", {
    email: ana.email,
    password: PASSWORD,
  });
  const start = await call(login.session, "POST", "/auth/2fa/enroll", {
    password: PASSWORD,
  });
  const secret = start.json.secret as string;
  const step = totpStep(new Date());
  expect(
    (
      await call(login.session, "POST", "/auth/2fa/enroll/confirm", {
        code: totpAt(secret, step),
      })
    ).status,
  ).toBe(200);
  clearMailOutbox();
  return { secret, nextStep: step + 1 };
}

describeIntegration("sign-in by a code from the email", () => {
  beforeEach(async () => {
    clearMailOutbox();
    config.setupTokenRequired = false;
    config.signupEnabled = false;
    config.passwordLoginEnabled = true;
    config.emailCodeLoginEnabled = true;
    config.allowedSignupDomains = [];
    config.allowedSignupEmails = [];
    await finishSetup();
  });
  afterEach(() => {
    Object.assign(config, original);
  });
  afterAll(() => {
    Object.assign(config, original);
    clearMailOutbox();
    completeSetup();
  });

  test("an account with no password signs in with the code and gets a session", async () => {
    await prisma.user.create({
      data: { email: "ana@example.com", handle: "ana" },
    });
    const ask = await call(null, "POST", "/auth/code", {
      email: "ana@example.com",
    });
    expect(ask.status).toBe(200);
    expect(ask.json.resendAfterSeconds).toBe(60);
    const code = await mailedCode("ana@example.com");

    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code,
    });
    expect(verify.status).toBe(200);
    expect((verify.json.user as { email: string }).email).toBe(
      "ana@example.com",
    );
    expect(verify.session).not.toBeNull();
    expect(((await me(verify.session)).user as { email: string }).email).toBe(
      "ana@example.com",
    );
    // NOTE: written after the answer.
    await until("the last sign-in to be written", async () => {
      const row = await prisma.user.findFirstOrThrow({
        where: { email: "ana@example.com" },
      });
      return row.lastLoginAt !== null;
    });

    // NOTE: spent: the same code a second time signs nobody in.
    const again = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code,
    });
    expect(again.status).toBe(400);
    expect(again.session).toBeNull();
  });

  // NOTE: Codex r3 on #1036. A password change ends every session, and a code mailed before it with them.
  test("a code mailed before a password change no longer signs in after it", async () => {
    const oldHash = await hashPassword("old-password-1");
    const user = await prisma.user.create({
      data: { email: "rui@example.com", handle: "rui", passwordHash: oldHash },
    });
    await call(null, "POST", "/auth/code", { email: "rui@example.com" });
    const code = await mailedCode("rui@example.com");
    expect(
      await updatePasswordHash(
        user.id,
        oldHash,
        await hashPassword("new-password-2"),
      ),
    ).toBe(true);
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "rui@example.com",
      code,
    });
    expect(verify.status).toBe(400);
    expect(verify.session).toBeNull();
  });

  test("an address with no account answers the same, gets no code, and no account is created", async () => {
    await prisma.user.create({
      data: { email: "ana@example.com", handle: "ana" },
    });
    const known = await call(null, "POST", "/auth/code", {
      email: "ana@example.com",
    });
    const unknown = await call(null, "POST", "/auth/code", {
      email: "nobody@example.com",
    });
    expect(unknown.status).toBe(known.status);
    expect(unknown.json).toEqual(known.json);
    await mailedCode("ana@example.com");
    // NOTE: Codex r4 on #1029. Every send runs in the background; settle them before saying none left.
    await backgroundSettled();
    expect(mailOutbox.some((m) => m.to === "nobody@example.com")).toBe(false);

    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "nobody@example.com",
      code: "123456",
    });
    expect(verify.status).toBe(400);
    expect(
      await prisma.user.count({ where: { email: "nobody@example.com" } }),
    ).toBe(0);
  });

  test("a deactivated account and an agent get no code", async () => {
    const owner = await prisma.user.create({
      data: {
        email: "gone@example.com",
        handle: "gone",
        deactivatedAt: new Date(),
      },
    });
    await prisma.user.create({
      data: {
        email: "bot@example.com",
        handle: "bot",
        kind: "AGENT",
        ownerId: owner.id,
      },
    });
    for (const email of ["gone@example.com", "bot@example.com"]) {
      expect((await call(null, "POST", "/auth/code", { email })).status).toBe(
        200,
      );
    }
    await call(null, "POST", "/auth/code", { email: "admin@example.com" });
    await mailedCode("admin@example.com");
    await backgroundSettled();
    expect(
      mailOutbox.filter((m) =>
        ["gone@example.com", "bot@example.com"].includes(m.to),
      ),
    ).toHaveLength(0);
  });

  test("with sign-up open, the code creates the account, with its default agent", async () => {
    config.signupEnabled = true;
    expect((await me(null)).codeSignupEnabled).toBe(true);
    await call(null, "POST", "/auth/code", { email: "new@example.com" });
    const code = await mailedCode("new@example.com");
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "new@example.com",
      code,
    });
    expect(verify.status).toBe(200);
    expect(verify.session).not.toBeNull();
    const row = await prisma.user.findFirstOrThrow({
      where: { email: "new@example.com" },
    });
    expect(row.role).toBe("USER");
    expect(row.passwordHash).toBeNull();
    expect(
      await prisma.user.count({ where: { ownerId: row.id, kind: "AGENT" } }),
    ).toBeGreaterThan(0);
  });

  // NOTE: the verify checks the sign-up rules again, so a code mailed while sign-up was open does not
  // create the account once it closed.
  test("a code mailed while sign-up was open creates nothing after it closed", async () => {
    config.signupEnabled = true;
    await call(null, "POST", "/auth/code", { email: "late@example.com" });
    const code = await mailedCode("late@example.com");
    config.signupEnabled = false;
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "late@example.com",
      code,
    });
    expect(verify.status).toBe(400);
    expect(verify.session).toBeNull();
    expect(
      await prisma.user.count({ where: { email: "late@example.com" } }),
    ).toBe(0);
  });

  // NOTE: Codex r4 on #1029. Two live codes for a new address verified at once: one creates the
  // account, the other signs that person in, and neither code is wasted or spent twice.
  test("two codes verified at once for a new address create one account and sign both in", async () => {
    const base = Date.now() - 5 * 60_000;
    expect(
      await requestSignInCode("twin@example.com", true, new Date(base)),
    ).toBe("signup-sent");
    const first = await mailedCode("twin@example.com");
    expect(
      await requestSignInCode(
        "twin@example.com",
        true,
        new Date(base + 120_000),
      ),
    ).toBe("signup-sent");
    const second = await mailedCode("twin@example.com");
    expect(second).not.toBe(first);
    const options = { mayCreate: true, invite: null };
    // NOTE: fazer-ai/projects#1701. Both codes are held until both sign-ins have looked the address up and wait
    // to spend theirs, so neither sees the account the other creates.
    const holder = new pg.Client({
      connectionString: process.env.MIGRATION_DATABASE_URL,
    });
    await holder.connect();
    let outcomes: Awaited<ReturnType<typeof completeCodeSignIn>>[];
    try {
      await holder.query("BEGIN");
      const held = await holder.query(
        "SELECT pg_backend_pid() AS pid FROM signup_codes WHERE email = $1 FOR UPDATE",
        ["twin@example.com"],
      );
      expect(held.rowCount).toBe(2);
      const both = Promise.all([
        completeCodeSignIn("twin@example.com", first, options),
        completeCodeSignIn("twin@example.com", second, options),
      ]);
      both.catch(() => {});
      await until("both sign-ins to wait for their code", async () => {
        // NOTE: inside a transaction, PostgreSQL answers every read of pg_stat_activity with the first one.
        await holder.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await holder.query(
          "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [held.rows[0].pid],
        );
        return waiting.rowCount === 2;
      });
      await holder.query("COMMIT");
      outcomes = await both;
    } finally {
      await holder.end();
    }
    expect(outcomes.map((o) => o.ok)).toEqual([true, true]);
    expect(outcomes.map((o) => (o.ok ? o.kind : "failed")).sort()).toEqual([
      "created",
      "existing",
    ]);
    expect(
      await prisma.user.count({ where: { email: "twin@example.com" } }),
    ).toBe(1);
    expect(
      await prisma.signupCode.count({
        where: { email: "twin@example.com", consumedAt: { not: null } },
      }),
    ).toBe(2);
  });

  test("an address outside the allowlist is not created even with sign-up open", async () => {
    config.signupEnabled = true;
    config.allowedSignupDomains = ["company.com"];
    await call(null, "POST", "/auth/code", { email: "out@example.com" });
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "out@example.com",
      code: "123456",
    });
    expect(verify.status).toBe(400);
    await backgroundSettled();
    expect(mailOutbox.some((m) => m.to === "out@example.com")).toBe(false);
    expect(
      await prisma.user.count({ where: { email: "out@example.com" } }),
    ).toBe(0);
  });

  test("five wrong codes spend the code, and the right one no longer works", async () => {
    await prisma.user.create({
      data: { email: "ana@example.com", handle: "ana" },
    });
    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const code = await mailedCode("ana@example.com");
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) {
      const r = await call(null, "POST", "/auth/code/verify", {
        email: "ana@example.com",
        code: wrong,
      });
      expect(r.status).toBe(400);
    }
    const right = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code,
    });
    expect(right.status).toBe(400);
    expect(right.session).toBeNull();
  });

  test("an account with two-step verification is asked for its second step after the code", async () => {
    const { secret, nextStep } = await anaWithSecondStep();

    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const code = await mailedCode("ana@example.com");
    const first = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code,
    });
    expect(first.status).toBe(200);
    expect(first.session).toBeNull();
    expect(first.json.twoFactorRequired).toBe(true);

    const second = await call(null, "POST", "/auth/login/2fa", {
      token: first.json.twoFactorToken,
      code: totpAt(secret, nextStep),
    });
    expect(second.status).toBe(200);
    expect(second.session).not.toBeNull();
  });

  // NOTE: fazer-ai/projects#1030. The code and the pending second step commit together.
  test("a second step that could not be created leaves the code usable, once", async () => {
    await anaWithSecondStep();
    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const code = await mailedCode("ana@example.com");
    const verify = () =>
      call(null, "POST", "/auth/code/verify", {
        email: "ana@example.com",
        code,
      });
    await prisma.$executeRawUnsafe(
      "ALTER TABLE two_factor_challenges ADD CONSTRAINT code_test_reject CHECK (false) NOT VALID",
    );
    try {
      await expect(
        completeCodeSignIn("ana@example.com", code, {
          mayCreate: false,
          invite: null,
        }),
      ).rejects.toThrow();
    } finally {
      await prisma.$executeRawUnsafe(
        "ALTER TABLE two_factor_challenges DROP CONSTRAINT code_test_reject",
      );
    }
    const both = await Promise.all([verify(), verify()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(both.find((r) => r.status === 200)?.json).toMatchObject({
      twoFactorRequired: true,
      twoFactorToken: expect.any(String),
    });
    expect(await prisma.twoFactorChallenge.count()).toBe(1);
  });

  // NOTE: fazer-ai/projects#1030. Nobody holds a code that was not mailed, so its row only counts toward
  // the address's wait and daily cap.
  test("a code that was not mailed is born spent and still counts toward the wait", async () => {
    await prisma.user.createMany({
      data: [
        { email: "ana@example.com", handle: "ana" },
        {
          email: "off@example.com",
          handle: "off",
          deactivatedAt: new Date(),
        },
      ],
    });
    const rows = (email: string) =>
      prisma.signupCode.findMany({ where: { email } });
    expect(await requestSignupCode("ana@example.com")).toBe("account-exists");
    expect(await requestSignInCode("off@example.com", true)).toBe(
      "nothing-sent",
    );
    expect(await requestSignInCode("nobody@example.com", false)).toBe(
      "nothing-sent",
    );
    for (const email of [
      "ana@example.com",
      "off@example.com",
      "nobody@example.com",
    ]) {
      const found = await rows(email);
      expect({ email, spent: found.map((r) => r.consumedAt !== null) }).toEqual(
        { email, spent: [true] },
      );
      expect(await requestSignInCode(email, true)).toBe("cooldown");
    }
    // NOTE: a wrong guess is charged here too, so its answer takes as long as one on a mailed code.
    await completeCodeSignIn("nobody@example.com", "000000", {
      mayCreate: false,
      invite: null,
    });
    expect((await rows("nobody@example.com"))[0]?.attempts).toBe(1);
    const later = new Date(Date.now() + 60_000);
    expect(await requestSignInCode("ana@example.com", false, later)).toBe(
      "sent",
    );
    expect(await requestSignInCode("nobody@example.com", true, later)).toBe(
      "signup-sent",
    );
    for (const email of ["ana@example.com", "nobody@example.com"])
      expect((await rows(email)).filter((r) => !r.consumedAt)).toHaveLength(1);
  });

  // NOTE: fazer-ai/projects#1030. A code being issued while the password changes: the issuer holds the
  // address's lock with its row not committed yet, which the change cannot see unless it waits.
  test("a password change waits for a code being issued and spends it", async () => {
    const oldHash = await hashPassword("old-password-1");
    const newHash = await hashPassword("new-password-2");
    const rui = await prisma.user.create({
      data: { email: "rui@example.com", handle: "rui", passwordHash: oldHash },
    });
    let changed: Promise<boolean> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(727275, hashtext('rui@example.com'))`;
        await tx.signupCode.create({
          data: {
            email: "rui@example.com",
            codeHash: "being-issued",
            expiresAt: new Date(Date.now() + 600_000),
          },
        });
        let done = false;
        changed = updatePasswordHash(rui.id, oldHash, newHash).finally(() => {
          done = true;
        });
        await until("the change to wait on the lock or finish", async () => {
          const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
            SELECT count(*) AS waiting FROM pg_locks
            WHERE locktype = 'advisory' AND classid = 727275 AND NOT granted`;
          return done || (row?.waiting ?? 0n) > 0n || undefined;
        });
      },
      { timeout: 20_000 },
    );
    expect(await changed).toBe(true);
    const code = await prisma.signupCode.findFirstOrThrow({
      where: { email: "rui@example.com" },
    });
    expect(code.consumedAt).not.toBeNull();
  });

  // NOTE: fazer-ai/projects#1030. The change holds the address's lock before it writes the row, so a code
  // asked for meanwhile is issued after it, and works. The row lock taken here keeps the change halfway.
  const HASH = "not-a-real-hash";
  test.each([
    [
      "a password change",
      { passwordHash: HASH },
      (id: bigint) => updatePasswordHash(id, HASH, "another-hash"),
    ],
    [
      "the verification of a pending account",
      { emailVerifiedAt: null, pendingPasswordHash: HASH },
      (id: bigint) =>
        activatePendingAccount({
          userId: id,
          expectedHash: null,
          passwordHash: "pending",
        }),
    ],
    [
      "a Google link that drops an unproven password",
      { passwordHash: HASH, passwordUnproven: true },
      (id: bigint) => linkGoogleIdToUser(id, "g-rui", { dropUnproven: true }),
    ],
    [
      "a proof that drops an unproven password",
      { passwordHash: HASH, passwordUnproven: true },
      (id: bigint) =>
        prisma.$transaction((tx) => dropUnprovenCredentials(tx, id)),
    ],
  ])(
    "a code asked for during %s is issued after it, and works",
    async (_name, data, change) => {
      const rui = await prisma.user.create({
        data: { email: "rui@example.com", handle: "rui", ...data },
      });
      const advisory = (granted: boolean) => async () => {
        const [row] = await prisma.$queryRaw<{ held: bigint }[]>`
        SELECT count(*) AS held FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 727275 AND granted = ${granted}`;
        return (row?.held ?? 0n) > 0n || undefined;
      };
      let changed: Promise<unknown> | undefined;
      let asked: Promise<string> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${rui.id} FOR UPDATE`;
          changed = change(rui.id);
          await until("the change to hold the lock", advisory(true));
          asked = requestSignInCode("rui@example.com", false);
          await until("the request to wait for it", advisory(false));
          expect(mailOutbox).toHaveLength(0);
        },
        { timeout: 20_000 },
      );
      expect(await changed).toBeTruthy();
      expect(await asked).toBe("sent");
      expect(
        await completeCodeSignIn(
          "rui@example.com",
          await mailedCode("rui@example.com"),
          { mayCreate: false, invite: null },
        ),
      ).toMatchObject({ ok: true, kind: "existing" });
    },
  );

  test("a code request waits for whoever holds the address's lock", async () => {
    let asked: Promise<string> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(727275, hashtext('eva@example.com'))`;
        let done = false;
        asked = requestSignInCode("Eva@example.com", true).finally(() => {
          done = true;
        });
        await until("the request to wait on the lock or finish", async () => {
          const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
            SELECT count(*) AS waiting FROM pg_locks
            WHERE locktype = 'advisory' AND classid = 727275 AND NOT granted`;
          return done || (row?.waiting ?? 0n) > 0n || undefined;
        });
        expect(done).toBe(false);
      },
      { timeout: 20_000 },
    );
    expect(await asked).toBe("signup-sent");
  });

  // NOTE: fazer-ai/projects#1053. The second step was turned on under a password nobody proved, so the
  // address's owner is not asked for it, and the other code still out goes with it.
  test("a code on an account with an unproven password skips its second step and spends the other codes", async () => {
    await anaWithSecondStep();
    await prisma.user.updateMany({
      where: { email: "ana@example.com" },
      data: { passwordUnproven: true },
    });
    const signIn = (code: string) =>
      completeCodeSignIn("ana@example.com", code, {
        mayCreate: false,
        invite: null,
      });
    const past = new Date(Date.now() - 120_000);
    await requestSignInCode("ana@example.com", false, past);
    const older = await mailedCode("ana@example.com");
    clearMailOutbox();
    await requestSignInCode("ana@example.com", false);
    const newer = await mailedCode("ana@example.com");
    expect(await signIn(newer)).toMatchObject({ ok: true, kind: "existing" });
    expect(await signIn(older)).toEqual({ ok: false, reason: "invalid-code" });
  });

  // NOTE: fazer-ai/projects#1690. Another proof of the address commits while the code is being used: what the
  // browser gets is signed under the password the account has by then, not the one read before.
  for (const secondStep of [false, true])
    test(`a code used while another proof replaces the unproven password ${secondStep ? "asks for a second step that works" : "opens a session that works"}`, async () => {
      const { secret, nextStep } = await anaWithSecondStep();
      await prisma.user.updateMany({
        where: { email: "ana@example.com" },
        data: {
          passwordUnproven: true,
          ...(secondStep ? {} : { totpEnabledAt: null, totpSecret: null }),
        },
      });
      await call(null, "POST", "/auth/code", { email: "ana@example.com" });
      const code = await mailedCode("ana@example.com");
      const { answer, waited } = await whileWriting(
        `UPDATE "users" SET "password_hash" = $2, "password_unproven" = false WHERE "email" = $1`,
        ["ana@example.com", await hashPassword("outra-senha-123")],
        () =>
          call(null, "POST", "/auth/code/verify", {
            email: "ana@example.com",
            code,
          }),
      );
      expect(waited).toBe(true);
      expect(answer.status).toBe(200);
      const signedIn = secondStep
        ? await call(null, "POST", "/auth/login/2fa", {
            token: answer.json.twoFactorToken,
            code: totpAt(secret, nextStep),
          })
        : answer;
      expect(signedIn.status).toBe(200);
      expect(await me(signedIn.session)).toMatchObject({
        user: { email: "ana@example.com" },
      });
    });

  // NOTE: fazer-ai/projects#1690. The other proof holds the address, drops the password and spends the codes
  // while this one waits: the code was good when it came, so it still signs the person in, only once.
  test("a code on an unproven account that waits for another proof of the address still signs in, once", async () => {
    await anaWithSecondStep();
    await prisma.user.updateMany({
      where: { email: "ana@example.com" },
      data: { passwordUnproven: true },
    });
    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const code = await mailedCode("ana@example.com");
    const verify = () =>
      call(null, "POST", "/auth/code/verify", {
        email: "ana@example.com",
        code,
      });
    const { answer, waited } = await whileWriting(
      "SELECT pg_advisory_xact_lock(727275, hashtext($1))",
      ["ana@example.com"],
      verify,
      `UPDATE "users" SET "password_hash" = NULL, "password_unproven" = false, "totp_enabled_at" = NULL, "totp_secret" = NULL WHERE "email" = 'ana@example.com';
       UPDATE "signup_codes" SET "consumed_at" = now() WHERE "email" = 'ana@example.com' AND "consumed_at" IS NULL`,
    );
    expect(waited).toBe(true);
    expect(answer.status).toBe(200);
    expect(await me(answer.session)).toMatchObject({
      user: { email: "ana@example.com" },
    });
    expect((await verify()).status).toBe(400);
  });

  test("a code that verifies a pending account spends the other codes", async () => {
    await prisma.user.create({
      data: {
        email: "leo@example.com",
        handle: "leo",
        emailVerifiedAt: null,
        pendingPasswordHash: await hashPassword(PASSWORD),
      },
    });
    const signIn = (code: string) =>
      completeCodeSignIn("leo@example.com", code, {
        mayCreate: false,
        invite: null,
      });
    const past = new Date(Date.now() - 120_000);
    await requestSignInCode("leo@example.com", false, past);
    const older = await mailedCode("leo@example.com");
    clearMailOutbox();
    await requestSignInCode("leo@example.com", false);
    const newer = await mailedCode("leo@example.com");
    expect(await signIn(newer)).toMatchObject({ ok: true, kind: "created" });
    expect(await signIn(older)).toEqual({ ok: false, reason: "invalid-code" });
  });

  test("with password sign-in off, every password route answers 403 and the code still works", async () => {
    config.passwordLoginEnabled = false;
    await prisma.user.create({
      data: {
        email: "ana@example.com",
        handle: "ana",
        passwordHash: await hashPassword(PASSWORD),
      },
    });
    const state = await me(null);
    expect(state.passwordLoginEnabled).toBe(false);
    expect(state.passwordSignupEnabled).toBe(false);
    expect(state.passwordResetEnabled).toBe(false);
    expect(state.codeSignInEnabled).toBe(true);

    for (const [path, body] of [
      ["/auth/login", { email: "ana@example.com", password: PASSWORD }],
      [
        "/auth/setup",
        { email: "ana@example.com", password: PASSWORD, setupToken: "x" },
      ],
      ["/auth/signup/start", { email: "ana@example.com" }],
      [
        "/auth/signup",
        { email: "ana@example.com", code: "123456", password: PASSWORD },
      ],
      ["/auth/password/forgot", { email: "ana@example.com" }],
      ["/auth/password/verify", { email: "ana@example.com", code: "123456" }],
      ["/auth/password/reset", { token: "x", password: PASSWORD }],
    ] as const) {
      const r = await call(null, "POST", path, body);
      expect({ path, status: r.status }).toEqual({ path, status: 403 });
      expect(r.session).toBeNull();
    }
    expect(mailOutbox).toHaveLength(0);

    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const code = await mailedCode("ana@example.com");
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code,
    });
    expect(verify.status).toBe(200);
    expect(verify.session).not.toBeNull();
    // NOTE: the second step's settings are off with the password they guard.
    const enroll = await call(verify.session, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    expect(enroll.status).toBe(403);
  });

  // NOTE: with no password to ask, a sign-in by code of the last minutes is what lets a passkey be
  // added; a password sign-in from before the flag went off proves nothing.
  test("a fresh code sign-in proves a new passkey, a password sign-in stops proving once the flag is off", async () => {
    await prisma.user.create({
      data: {
        email: "ana@example.com",
        handle: "ana",
        passwordHash: await hashPassword(PASSWORD),
      },
    });
    const byPassword = await call(null, "POST", "/auth/login", {
      email: "ana@example.com",
      password: PASSWORD,
    });
    expect(byPassword.session).not.toBeNull();
    expect(
      (
        await call(
          byPassword.session,
          "POST",
          "/auth/passkeys/register/options",
          {},
        )
      ).status,
    ).toBe(200);

    config.passwordLoginEnabled = false;
    expect(
      (
        await call(
          byPassword.session,
          "POST",
          "/auth/passkeys/register/options",
          {},
        )
      ).status,
    ).not.toBe(200);

    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const code = await mailedCode("ana@example.com");
    const byCode = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code,
    });
    expect(
      (
        await call(
          byCode.session,
          "POST",
          "/auth/passkeys/register/options",
          {},
        )
      ).status,
    ).toBe(200);
  });

  // NOTE: Codex r1 on #1029. A pending login that passed the password dies when password sign-in goes
  // off before its second step; one that passed the code does not.
  test("a pending password login cannot finish its second step once password sign-in is off", async () => {
    const ana = await prisma.user.create({
      data: {
        email: "ana@example.com",
        handle: "ana",
        passwordHash: await hashPassword(PASSWORD),
      },
    });
    const login = await call(null, "POST", "/auth/login", {
      email: ana.email,
      password: PASSWORD,
    });
    const start = await call(login.session, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    const secret = start.json.secret as string;
    const step = await withClockStopped(async (now) => {
      const step = totpStep(now);
      await call(login.session, "POST", "/auth/2fa/enroll/confirm", {
        code: totpAt(secret, step - 1),
      });
      return step;
    });
    const pending = await call(null, "POST", "/auth/login", {
      email: ana.email,
      password: PASSWORD,
    });
    expect(pending.json.twoFactorRequired).toBe(true);

    config.passwordLoginEnabled = false;
    const second = await call(null, "POST", "/auth/login/2fa", {
      token: pending.json.twoFactorToken,
      code: totpAt(secret, step),
    });
    expect(second.status).toBe(403);
    expect(second.session).toBeNull();
  });

  test("a pending login by code cannot finish its second step once the code sign-in is off", async () => {
    const ana = await prisma.user.create({
      data: {
        email: "ana@example.com",
        handle: "ana",
        passwordHash: await hashPassword(PASSWORD),
      },
    });
    const login = await call(null, "POST", "/auth/login", {
      email: ana.email,
      password: PASSWORD,
    });
    const start = await call(login.session, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    const secret = start.json.secret as string;
    const step = await withClockStopped(async (now) => {
      const step = totpStep(now);
      await call(login.session, "POST", "/auth/2fa/enroll/confirm", {
        code: totpAt(secret, step - 1),
      });
      return step;
    });
    clearMailOutbox();
    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const first = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code: await mailedCode("ana@example.com"),
    });
    expect(first.json.twoFactorRequired).toBe(true);

    config.emailCodeLoginEnabled = false;
    const second = await call(null, "POST", "/auth/login/2fa", {
      token: first.json.twoFactorToken,
      code: totpAt(secret, step),
    });
    expect(second.status).toBe(401);
    expect(second.session).toBeNull();
  });

  test("a fresh sign-in by code stops proving a passkey once the code sign-in is off", async () => {
    await prisma.user.create({
      data: { email: "ana@example.com", handle: "ana" },
    });
    await call(null, "POST", "/auth/code", { email: "ana@example.com" });
    const byCode = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code: await mailedCode("ana@example.com"),
    });
    expect(byCode.session).not.toBeNull();
    config.emailCodeLoginEnabled = false;
    const options = await call(
      byCode.session,
      "POST",
      "/auth/passkeys/register/options",
      {},
    );
    expect(options.status).not.toBe(200);
  });

  test("with EMAIL_CODE_LOGIN_ENABLED off the code routes answer 403, mail nothing, and no screen offers it", async () => {
    config.emailCodeLoginEnabled = false;
    config.signupEnabled = true;
    await prisma.user.create({
      data: { email: "ana@example.com", handle: "ana" },
    });
    const state = await me(null);
    expect(state.codeSignInEnabled).toBe(false);
    expect(state.codeSignupEnabled).toBe(false);
    const ask = await call(null, "POST", "/auth/code", {
      email: "ana@example.com",
    });
    expect(ask.status).toBe(403);
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "ana@example.com",
      code: "123456",
    });
    expect(verify.status).toBe(403);
    await backgroundSettled();
    expect(mailOutbox).toHaveLength(0);
    expect(
      await prisma.signupCode.count({ where: { email: "ana@example.com" } }),
    ).toBe(0);
  });

  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The code proves the mailbox, so it
  // verifies a pending account (a sign-up with ACCOUNT_VERIFICATION=admin): it is born then, signed in, and
  // the password chosen at its sign-up goes.
  test("a code on a pending account verifies it and signs it in", async () => {
    const squatter = await prisma.user.create({
      data: {
        email: "own@example.com",
        handle: "own",
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: null,
      },
    });
    await call(null, "POST", "/auth/code", { email: "own@example.com" });
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "own@example.com",
      code: await mailedCode("own@example.com"),
    });
    expect(verify.status).toBe(200);
    expect(verify.session).not.toBeNull();
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: squatter.id },
      select: { emailVerifiedAt: true, passwordHash: true },
    });
    expect(row.emailVerifiedAt).not.toBeNull();
    expect(row.passwordHash).toBeNull();
    expect(
      await prisma.organizationMember.count({ where: { userId: squatter.id } }),
    ).toBe(1);
    const typed = await call(null, "POST", "/auth/login", {
      email: "own@example.com",
      password: PASSWORD,
    });
    expect(typed.status).toBe(401);
  });

  // NOTE: fazer-ai/projects#1032. The code proves the address, so with ACCOUNT_VERIFICATION=admin it still
  // signs up inside the lists, verified, where the password sign-up would wait for an administrator.
  test("with admin verification and an allowlist, the code signs up verified inside the list and not outside it", async () => {
    config.signupEnabled = true;
    config.accountVerification = "admin";
    config.allowedSignupDomains = ["example.org"];
    const state = await me(null);
    expect(state.codeSignupEnabled).toBe(true);

    await call(null, "POST", "/auth/code", { email: "in@example.org" });
    const verify = await call(null, "POST", "/auth/code/verify", {
      email: "in@example.org",
      code: await mailedCode("in@example.org"),
    });
    expect(verify.status).toBe(200);
    const row = await prisma.user.findFirstOrThrow({
      where: { email: "in@example.org" },
      select: { emailVerifiedAt: true },
    });
    expect(row.emailVerifiedAt).not.toBeNull();

    await call(null, "POST", "/auth/code", { email: "out@example.com" });
    await backgroundSettled();
    expect(mailOutbox.some((m) => m.to === "out@example.com")).toBe(false);
  });
});

// NOTE: Codex r1 on #1029. While the first-run setup is pending nobody signs in by code, so a code asked
// for then reserves nothing of the address's budget.
describeIntegration("sign-in by code while setup is pending", () => {
  beforeEach(async () => {
    clearMailOutbox();
    config.emailCodeLoginEnabled = true;
    await initSetupState();
  });
  afterAll(() => {
    Object.assign(config, original);
    clearMailOutbox();
    completeSetup();
  });

  test("a sign-in code asked for during setup reserves nothing", async () => {
    expect(isSetupRequired()).toBe(true);
    const ask = await call(null, "POST", "/auth/code", {
      email: "operator@example.com",
    });
    expect(ask.status).toBe(200);
    await backgroundSettled();
    expect(
      await prisma.signupCode.count({
        where: { email: "operator@example.com" },
      }),
    ).toBe(0);
    expect(mailOutbox).toHaveLength(0);
  });
});
