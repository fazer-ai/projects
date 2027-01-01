import { beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import api from "@/api";
import {
  hashPassword,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import {
  completePendingLogin,
  confirmEnrollment,
  startPendingLogin,
  TWO_FACTOR_MAX_ATTEMPTS,
  TWO_FACTOR_MAX_FAILURES_PER_DAY,
} from "@/api/features/auth/two-factor.service";
import { authPlugin, COOKIE_NAME } from "@/api/lib/auth";
import { decryptJson } from "@/api/lib/crypto";
import { passwordFingerprint } from "@/api/lib/password-fingerprint";
import { totpAt, totpStep } from "@/api/lib/totp";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { withPublishedBody } from "@/tests/utils/published-bodies";
import { withClockStopped } from "./helpers/clock";

const PASSWORD = "old-password-123";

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
  return `${COOKIE_NAME}=${token}`;
}

async function call(
  cookie: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  // NOTE: Bun's native Response for the duration of the call (withNativeResponse): happy-dom's
  // (preloaded) strips Set-Cookie as a forbidden header, and a login is only
  // proven by the session it issues.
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
  return (r.json.user as { email: string } | null)?.email ?? null;
}

async function createUser(email: string) {
  const user = await prisma.user.create({
    data: {
      email,
      handle: email.split("@")[0] as string,
      passwordHash: await hashPassword(PASSWORD),
    },
  });
  return {
    ...user,
    email: user.email as string,
    cookie: await sessionFor(user),
  };
}

// NOTE: turns 2FA on through the real endpoints and hands back what the
// person would have: the secret from the screen and the recovery codes. The
// confirming code is a step behind, so the code of the current step is still
// unused for the login that follows.
async function enroll(user: { email: string; cookie: string }) {
  const start = await call(user.cookie, "POST", "/auth/2fa/enroll", {
    password: PASSWORD,
  });
  expect(start.status).toBe(200);
  const secret = start.json.secret as string;
  const { step, confirm } = await withClockStopped(async (now) => {
    const step = totpStep(now);
    const confirm = await call(
      user.cookie,
      "POST",
      "/auth/2fa/enroll/confirm",
      { code: totpAt(secret, step - 1) },
    );
    return { step, confirm };
  });
  expect(confirm.status).toBe(200);
  return {
    secret,
    step,
    recoveryCodes: confirm.json.recoveryCodes as string[],
  };
}

async function passwordStep(email: string, password = PASSWORD) {
  const r = await call(null, "POST", "/auth/login", { email, password });
  return r;
}

describeIntegration("two-step verification", () => {
  let ana: Awaited<ReturnType<typeof createUser>>;

  beforeEach(async () => {
    ana = await createUser("ana@example.com");
  });

  test("enrollment only turns on after a code from the shown secret, and stores neither secret nor codes in clear", async () => {
    const wrongPassword = await call(ana.cookie, "POST", "/auth/2fa/enroll", {
      password: "not-the-password",
    });
    expect(wrongPassword.status).toBe(400);

    const start = await call(ana.cookie, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    const secret = start.json.secret as string;
    expect(start.json.otpauthUri).toContain(`secret=${secret}`);

    const wrong = await call(ana.cookie, "POST", "/auth/2fa/enroll/confirm", {
      code: totpAt(secret, totpStep(new Date()) + 5),
    });
    expect(wrong.status).toBe(400);
    expect((await passwordStep(ana.email)).session).not.toBeNull();

    const confirm = await call(ana.cookie, "POST", "/auth/2fa/enroll/confirm", {
      code: totpAt(secret, totpStep(new Date())),
    });
    expect(confirm.status).toBe(200);
    const codes = confirm.json.recoveryCodes as string[];
    expect(codes).toHaveLength(10);

    const row = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
      include: { recoveryCodes: true },
    });
    expect(row.totpEnabledAt).not.toBeNull();
    expect(row.totpSecret).not.toContain(secret);
    expect(decryptJson<string>(row.totpSecret as string)).toBe(secret);
    const stored = row.recoveryCodes.map((r) => r.codeHash).join(" ");
    for (const code of codes) {
      expect(stored).not.toContain(code);
      expect(stored).not.toContain(code.replace("-", ""));
    }
  });

  // NOTE: an enrollment left half done must not be an unmetered place for a
  // stolen session to guess the code that turns 2FA on.
  test("wrong codes at the enrollment confirmation count against the daily ceiling", async () => {
    const start = await call(ana.cookie, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    const secret = start.json.secret as string;
    const wrong = totpAt(secret, totpStep(new Date()) + 10);
    for (let i = 0; i < TWO_FACTOR_MAX_FAILURES_PER_DAY; i++) {
      const r = await call(ana.cookie, "POST", "/auth/2fa/enroll/confirm", {
        code: wrong,
      });
      expect(r.status).toBe(400);
    }
    const right = await call(ana.cookie, "POST", "/auth/2fa/enroll/confirm", {
      code: totpAt(secret, totpStep(new Date())),
    });
    expect(right.status).toBe(403);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(row.totpEnabledAt).toBeNull();
  });

  // NOTE: a confirmation from a session that a password change revoked while
  // it ran must not turn 2FA on or hand out recovery codes.
  test("confirming from a session the password change revoked is refused", async () => {
    const start = await call(ana.cookie, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    const secret = start.json.secret as string;
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    await updatePasswordHash(
      ana.id,
      row.passwordHash as string,
      await hashPassword("new-password-456"),
    );
    await expect(
      confirmEnrollment(
        ana.id,
        passwordFingerprint(row.passwordHash),
        totpAt(secret, totpStep(new Date())),
      ),
    ).rejects.toMatchObject({ code: "sessionChanged" });
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
    });
    expect(after.totpEnabledAt).toBeNull();
  });

  // NOTE: these routes check the current password, which has no maximum (a hash written before
  // the new-password cap, or by hand), so a long one must not be a 422.
  test("an account with a password past the new-password cap can turn 2FA on and off", async () => {
    const long = "x".repeat(300);
    const bia = await prisma.user.create({
      data: {
        email: "long@example.com",
        handle: "long",
        passwordHash: await hashPassword(long),
      },
    });
    const cookie = await sessionFor(bia);
    const start = await call(cookie, "POST", "/auth/2fa/enroll", {
      password: long,
    });
    expect(start.status).toBe(200);
    const secret = start.json.secret as string;
    const { confirm, off } = await withClockStopped(async (now) => {
      const step = totpStep(now);
      const confirm = await call(cookie, "POST", "/auth/2fa/enroll/confirm", {
        code: totpAt(secret, step - 1),
      });
      const off = await call(cookie, "POST", "/auth/2fa/disable", {
        password: long,
        code: totpAt(secret, step),
      });
      return { confirm, off };
    });
    expect(confirm.status).toBe(200);
    expect(off.status).toBe(200);
  });

  test("a correct password on an account with 2FA earns a pending token, not a session", async () => {
    const { secret, step } = await enroll(ana);
    const first = await passwordStep(ana.email);
    expect(first.status).toBe(200);
    expect(first.session).toBeNull();
    expect(first.json.twoFactorRequired).toBe(true);
    const token = first.json.twoFactorToken as string;

    // NOTE: the pending token never passes as a session.
    expect(await me(`${COOKIE_NAME}=${token}`)).toBeNull();

    const second = await call(null, "POST", "/auth/login/2fa", {
      token,
      code: totpAt(secret, step),
    });
    expect(second.status).toBe(200);
    expect(await me(second.session)).toBe(ana.email);
  });

  test("a session cookie is not a pending token", async () => {
    const { secret, step } = await enroll(ana);
    const sessionValue = ana.cookie.slice(COOKIE_NAME.length + 1);
    const r = await call(null, "POST", "/auth/login/2fa", {
      token: sessionValue,
      code: totpAt(secret, step),
    });
    expect(r.status).toBe(401);
    expect(r.session).toBeNull();
  });

  test("a code is single use: the same step, or an older one inside the drift window, is refused", async () => {
    const { secret, step } = await enroll(ana);
    const now = new Date();
    const login = async () =>
      (await passwordStep(ana.email)).json.twoFactorToken as string;

    // NOTE: the code that confirmed the enrollment is spent too.
    expect(
      await completePendingLogin(await login(), totpAt(secret, step - 1), now),
    ).toEqual({ ok: false, reason: "invalidCode" });
    expect(
      (await completePendingLogin(await login(), totpAt(secret, step), now)).ok,
    ).toBe(true);
    expect(
      await completePendingLogin(await login(), totpAt(secret, step), now),
    ).toEqual({ ok: false, reason: "invalidCode" });
    expect(
      await completePendingLogin(await login(), totpAt(secret, step - 1), now),
    ).toEqual({ ok: false, reason: "invalidCode" });
    // NOTE: the next step is still inside the window, and newer.
    expect(
      (await completePendingLogin(await login(), totpAt(secret, step + 1), now))
        .ok,
    ).toBe(true);
  });

  test("a pending login dies after its attempts, and a new one still works", async () => {
    const { secret, step } = await enroll(ana);
    const token = (await passwordStep(ana.email)).json.twoFactorToken as string;
    for (let i = 0; i < TWO_FACTOR_MAX_ATTEMPTS; i++) {
      expect(
        (await call(null, "POST", "/auth/login/2fa", { token, code: "000000" }))
          .status,
      ).toBe(400);
    }
    const spent = await call(null, "POST", "/auth/login/2fa", {
      token,
      code: totpAt(secret, step),
    });
    expect(spent.status).toBe(401);
    expect(spent.session).toBeNull();

    const fresh = (await passwordStep(ana.email)).json.twoFactorToken as string;
    const ok = await call(null, "POST", "/auth/login/2fa", {
      token: fresh,
      code: totpAt(secret, step),
    });
    expect(ok.status).toBe(200);
  });

  // NOTE: a password change from Settings needs no code, so it must not be a
  // way to refill the budget: the count is per account, whatever the password.
  test("the account's daily ceiling holds across pending logins and across a password change", async () => {
    const { secret, step } = await enroll(ana);
    const now = new Date();
    let failures = 0;
    while (failures < TWO_FACTOR_MAX_FAILURES_PER_DAY) {
      const token = (await passwordStep(ana.email)).json
        .twoFactorToken as string;
      for (
        let i = 0;
        i < TWO_FACTOR_MAX_ATTEMPTS &&
        failures < TWO_FACTOR_MAX_FAILURES_PER_DAY;
        i++
      ) {
        expect((await completePendingLogin(token, "000000", now)).ok).toBe(
          false,
        );
        failures++;
      }
    }
    const blocked = (await passwordStep(ana.email)).json
      .twoFactorToken as string;
    expect(
      await completePendingLogin(blocked, totpAt(secret, step), now),
    ).toEqual({ ok: false, reason: "locked" });

    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    const newHash = await hashPassword("new-password-456");
    expect(
      await updatePasswordHash(ana.id, row.passwordHash as string, newHash),
    ).toBe(true);
    const after = (await passwordStep(ana.email, "new-password-456")).json
      .twoFactorToken as string;
    expect(
      await completePendingLogin(after, totpAt(secret, step), now),
    ).toEqual({ ok: false, reason: "locked" });
    // NOTE: a day later the rows have aged out.
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000 + 1000);
    const current = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
    });
    const nextDay = await startPendingLogin(
      { id: ana.id, passwordHash: current.passwordHash as string },
      tomorrow,
    );
    expect(
      (
        await completePendingLogin(
          nextDay,
          totpAt(secret, totpStep(tomorrow)),
          tomorrow,
        )
      ).ok,
    ).toBe(true);
  });

  // NOTE: a stolen session plus the password must not get an unmetered place
  // to guess codes: a wrong code in Settings spends the same daily budget.
  test("wrong codes typed in Settings count against the daily ceiling", async () => {
    const { secret, step } = await enroll(ana);
    for (let i = 0; i < TWO_FACTOR_MAX_FAILURES_PER_DAY; i++) {
      const r = await call(ana.cookie, "POST", "/auth/2fa/disable", {
        password: PASSWORD,
        code: "000000",
      });
      expect(r.status).toBe(400);
    }
    const locked = await call(ana.cookie, "POST", "/auth/2fa/disable", {
      password: PASSWORD,
      code: totpAt(secret, step),
    });
    expect(locked.status).toBe(403);
    const token = (await passwordStep(ana.email)).json.twoFactorToken as string;
    expect(
      await completePendingLogin(token, totpAt(secret, step), new Date()),
    ).toEqual({ ok: false, reason: "locked" });
  });

  test("a password change between the two steps voids the pending token", async () => {
    const { secret, step } = await enroll(ana);
    const token = (await passwordStep(ana.email)).json.twoFactorToken as string;
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    await updatePasswordHash(
      ana.id,
      row.passwordHash as string,
      await hashPassword("new-password-456"),
    );
    const r = await call(null, "POST", "/auth/login/2fa", {
      token,
      code: totpAt(secret, step),
    });
    expect(r.status).toBe(401);
    expect(r.session).toBeNull();
  });

  test("a recovery code signs in once, and regenerating voids the old set", async () => {
    const { secret, step, recoveryCodes } = await enroll(ana);
    const viaRecovery = async (code: string) =>
      call(null, "POST", "/auth/login/2fa", {
        token: (await passwordStep(ana.email)).json.twoFactorToken,
        code,
      });

    expect((await viaRecovery(recoveryCodes[0] as string)).status).toBe(200);
    expect((await viaRecovery(recoveryCodes[0] as string)).status).toBe(400);
    // NOTE: typed without the separator and in capitals, as off paper.
    expect(
      (
        await viaRecovery(
          (recoveryCodes[1] as string).replace("-", "").toUpperCase(),
        )
      ).status,
    ).toBe(200);

    const status = await call(ana.cookie, "GET", "/auth/2fa");
    expect(status.json.recoveryCodesRemaining).toBe(8);

    const regen = await call(ana.cookie, "POST", "/auth/2fa/recovery-codes", {
      password: PASSWORD,
      code: totpAt(secret, step),
    });
    expect(regen.status).toBe(200);
    const fresh = regen.json.recoveryCodes as string[];
    expect((await viaRecovery(recoveryCodes[2] as string)).status).toBe(400);
    expect((await viaRecovery(fresh[0] as string)).status).toBe(200);
  });

  test("turning it off needs the password and a code", async () => {
    const { secret, step, recoveryCodes } = await enroll(ana);
    const wrongPassword = await call(ana.cookie, "POST", "/auth/2fa/disable", {
      password: "not-the-password",
      code: totpAt(secret, step),
    });
    expect(wrongPassword.status).toBe(400);
    const wrongCode = await call(ana.cookie, "POST", "/auth/2fa/disable", {
      password: PASSWORD,
      code: "000000",
    });
    expect(wrongCode.status).toBe(400);
    expect((await passwordStep(ana.email)).session).toBeNull();

    const off = await call(ana.cookie, "POST", "/auth/2fa/disable", {
      password: PASSWORD,
      code: recoveryCodes[0],
    });
    expect(off.status).toBe(200);
    expect(await me((await passwordStep(ana.email)).session)).toBe(ana.email);
    expect(
      await prisma.twoFactorRecoveryCode.count({ where: { userId: ana.id } }),
    ).toBe(0);
  });

  // NOTE: a passkey signs in without the code, so the password alone must
  // not be enough to add one while 2FA is on.
  test("adding a passkey with the password needs a code once 2FA is on", async () => {
    const { secret, step } = await enroll(ana);
    const passwordOnly = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    expect(passwordOnly.status).toBe(400);
    // NOTE: the password is what gets verified here, so a Google field next
    // to it does not buy the Google exemption.
    const mixed = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD, googleCredential: "" },
    );
    expect(mixed.status).toBe(400);
    const withCode = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD, code: totpAt(secret, step) },
    );
    expect(withCode.status).toBe(200);
    expect(withCode.json.challengeId).toBeString();
  });

  test("a password reset keeps 2FA on", async () => {
    await enroll(ana);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    await updatePasswordHash(
      ana.id,
      row.passwordHash as string,
      await hashPassword("new-password-456"),
    );
    const login = await passwordStep(ana.email, "new-password-456");
    expect(login.session).toBeNull();
    expect(login.json.twoFactorRequired).toBe(true);
  });

  test("bun reset-2fa clears a locked-out account and refuses an unknown address", async () => {
    await enroll(ana);
    const run = (email: string) =>
      Bun.spawnSync(["bun", "scripts/reset-2fa.ts", email], {
        env: process.env,
      });
    const unknown = run("nobody@example.com");
    expect(unknown.exitCode).not.toBe(0);
    const ok = run(ana.email);
    expect(ok.exitCode).toBe(0);
    expect(await me((await passwordStep(ana.email)).session)).toBe(ana.email);
  });

  // NOTE: fazer-ai/projects#633, the projects rules on top of bunfire's.
  test("an account deactivated between the two steps does not finish the sign-in", async () => {
    const { secret, step } = await enroll(ana);
    const token = (await passwordStep(ana.email)).json.twoFactorToken as string;
    await prisma.user.update({
      where: { id: ana.id },
      data: { deactivatedAt: new Date() },
    });
    const r = await call(null, "POST", "/auth/login/2fa", {
      token,
      code: totpAt(secret, step),
    });
    expect(r.status).toBe(401);
    expect(r.session).toBeNull();
  });

  test("an agent row can hold no second factor", async () => {
    const agent = await prisma.user.create({
      data: { kind: "AGENT", handle: "ana-bot", ownerId: ana.id },
    });
    await expect(
      (async () =>
        prisma.user.update({
          where: { id: agent.id },
          data: { totpEnabledAt: new Date(), totpSecret: "x" },
        }))(),
    ).rejects.toThrow(/users_agent_no_second_factor_check/);
  });

  test("the 2FA routes take JSON only", async () => {
    const res = await withNativeResponse(() =>
      api.handle(
        new BunRequest("http://localhost/auth/2fa/enroll", {
          method: "POST",
          headers: {
            cookie: ana.cookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: `password=${PASSWORD}`,
        }),
      ),
    );
    expect(res.status).toBe(415);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(row.totpPendingSecret).toBeNull();
  });
});
