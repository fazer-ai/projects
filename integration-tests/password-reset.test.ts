import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { treaty } from "@elysiajs/eden";
import { Elysia } from "elysia";
import { authController } from "@/api/features/auth/auth.controller";
import { hashPassword } from "@/api/features/auth/auth.service";
import {
  PASSWORD_RESET_MAX_ATTEMPTS,
  PASSWORD_RESET_MAX_CODES_PER_DAY,
  requestPasswordReset,
  verifyPasswordResetCode,
} from "@/api/features/auth/password-reset.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import {
  registerUserSocket,
  unregisterUserSocket,
} from "@/api/features/realtime/realtime.service";
import { authPlugin, LEGACY_COOKIE_NAME } from "@/api/lib/auth";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";

const createTestClient = () => treaty(new Elysia().use(authController));
const EMAIL = "owner@example.com";
const MINUTE = 60_000;

function codeFromMail(text: string): string {
  const match = text.match(/^(\d{6})$/m);
  if (!match?.[1]) throw new Error(`no code in:\n${text}`);
  return match[1];
}

function lastCode(): string {
  return codeFromMail(mailOutbox.at(-1)?.text ?? "");
}

function wrongCode(...avoid: string[]): string {
  for (let n = 0; ; n++) {
    const candidate = n.toString().padStart(6, "0");
    if (!avoid.includes(candidate)) return candidate;
  }
}

// NOTE: first-run setup stays on Google (fazer-ai/projects#632), so the owner is seeded with a
// password on the row directly, and the setup window is closed by hand.
async function createOwner(passwordHash?: string | null) {
  const owner = await prisma.user.create({
    data: {
      email: EMAIL,
      handle: "owner",
      role: "ADMIN",
      passwordHash:
        passwordHash === undefined
          ? await hashPassword("old-password-1")
          : passwordHash,
    },
  });
  completeSetup();
  return owner;
}

// NOTE: ported from bunfire (fazer-ai/projects#632). What the mocked suite cannot show: the rules
// that live in the table.
// Which codes are live, the attempt counter, the cooldown and the daily cap
// all only mean something when rows persist between calls.
describeIntegration("password reset codes against a real database", () => {
  const originalSetupTokenRequired = config.setupTokenRequired;

  beforeAll(() => {
    config.setupTokenRequired = false;
  });

  beforeEach(() => {
    clearMailOutbox();
  });

  afterAll(() => {
    config.setupTokenRequired = originalSetupTokenRequired;
    clearMailOutbox();
    completeSetup();
  });

  test("a mailed code resets the password once, and revokes the old session", async () => {
    const owner = await createOwner();
    const app = new Elysia().use(authController);
    const hashBefore = owner.passwordHash;
    const api = createTestClient();

    // NOTE: minted the way setAuthCookie signs it, against the stored row.
    // The Set-Cookie header does not survive happy-dom's Response.
    const minter = new Elysia()
      .use(authPlugin)
      .post("/mint", ({ setAuthCookie }) =>
        setAuthCookie(owner, owner.passwordHash),
      );
    const session = await (
      await minter.handle(
        new BunRequest("http://localhost/mint", { method: "POST" }),
      )
    ).text();
    const sessionUser = async () =>
      (
        await (
          await app.handle(
            new BunRequest("http://localhost/auth/me", {
              headers: { Cookie: `${LEGACY_COOKIE_NAME}=${session}` },
            }),
          )
        ).json()
      ).user;
    expect((await sessionUser())?.email).toBe(EMAIL);

    const forgot = await api.auth.password.forgot.post({
      email: "OWNER@example.com",
    });
    expect(forgot.status).toBe(200);
    const mail = await until(
      "the reset email to be sent",
      async () => mailOutbox[0],
    );
    const code = codeFromMail(mail.text);

    const verify = await api.auth.password.verify.post({ email: EMAIL, code });
    expect(verify.status).toBe(200);
    const resetToken = verify.data?.resetToken as string;

    const again = await api.auth.password.verify.post({ email: EMAIL, code });
    expect(again.status).toBe(400);

    const reset = await api.auth.password.reset.post({
      token: resetToken,
      password: "new-password-2",
    });
    expect(reset.status).toBe(200);
    const reused = await api.auth.password.reset.post({
      token: resetToken,
      password: "third-password-3",
    });
    expect(reused.status).toBe(400);

    expect(
      (await api.auth.login.post({ email: EMAIL, password: "old-password-1" }))
        .status,
    ).toBe(401);
    expect(
      (await api.auth.login.post({ email: EMAIL, password: "new-password-2" }))
        .status,
    ).toBe(200);
    expect(await sessionUser()).toBeNull();
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: owner.id } }))
        .passwordHash,
    ).not.toBe(hashBefore);
  });

  // NOTE: Codex r1 on #642. A socket is authenticated at its upgrade and trusted afterwards, so the
  // reset closes the ones the revoked sessions opened, with the code the client reads as "sign in
  // again"; another person's socket stays open.
  test("the reset closes the account's open sockets, and only those", async () => {
    const owner = await createOwner();
    const closed: Array<[string, number]> = [];
    registerUserSocket(owner.id, "own-1", (code) =>
      closed.push(["own-1", code]),
    );
    registerUserSocket(owner.id, "own-2", (code) =>
      closed.push(["own-2", code]),
    );
    registerUserSocket(owner.id + 1000n, "other", (code) =>
      closed.push(["other", code]),
    );
    try {
      const api = createTestClient();
      await api.auth.password.forgot.post({ email: EMAIL });
      const code = codeFromMail(
        (await until("the reset code", async () => mailOutbox[0])).text,
      );
      const verify = await api.auth.password.verify.post({
        email: EMAIL,
        code,
      });
      expect(closed).toEqual([]);
      const reset = await api.auth.password.reset.post({
        token: verify.data?.resetToken as string,
        password: "new-password-2",
      });
      expect(reset.status).toBe(200);
      expect(closed.sort()).toEqual([
        ["own-1", 4402],
        ["own-2", 4402],
      ]);
    } finally {
      unregisterUserSocket(owner.id, "own-1");
      unregisterUserSocket(owner.id, "own-2");
      unregisterUserSocket(owner.id + 1000n, "other");
    }
  });

  // NOTE: fazer-ai/projects#632. An account that signs in with Google only (or one the importer
  // pre-created) gets its first password the same way: the code proves the address.
  test("an account with no password sets its first one through the reset", async () => {
    const owner = await createOwner(null);
    const api = createTestClient();
    await api.auth.password.forgot.post({ email: EMAIL });
    const code = codeFromMail(
      (await until("the reset code", async () => mailOutbox[0])).text,
    );
    const verify = await api.auth.password.verify.post({ email: EMAIL, code });
    expect(verify.status).toBe(200);
    expect(
      (
        await api.auth.password.reset.post({
          token: verify.data?.resetToken as string,
          password: "first-password-1",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.auth.login.post({
          email: EMAIL,
          password: "first-password-1",
        })
      ).status,
    ).toBe(200);
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: owner.id },
    });
    expect(row.passwordHash).not.toBeNull();
  });

  // NOTE: an agent has an address in the same table, and never signs in by a new path: the forgot
  // form answers as for anyone and mails nothing, so no code ever exists for it.
  test("an agent's address is mailed no code, and a password is never set on it", async () => {
    const owner = await createOwner();
    await prisma.user.create({
      data: {
        kind: "AGENT",
        handle: "bot",
        email: "bot@example.com",
        ownerId: owner.id,
      },
    });
    const forgot = await createTestClient().auth.password.forgot.post({
      email: "bot@example.com",
    });
    expect(forgot.status).toBe(200);
    expect(await requestPasswordReset("bot@example.com")).toBe("no-account");
    expect(await prisma.passwordResetCode.count()).toBe(0);
    expect(mailOutbox.filter((m) => m.to === "bot@example.com")).toHaveLength(
      0,
    );
  });

  test("asking again does not retire the earlier code", async () => {
    await createOwner();
    const base = Date.now() - 5 * MINUTE;
    expect(await requestPasswordReset(EMAIL, new Date(base))).toBe("sent");
    const first = lastCode();
    expect(await requestPasswordReset(EMAIL, new Date(base + 2 * MINUTE))).toBe(
      "sent",
    );
    const second = lastCode();

    expect((await verifyPasswordResetCode(EMAIL, first)).ok).toBe(true);
    expect((await verifyPasswordResetCode(EMAIL, second)).ok).toBe(true);
  });

  // NOTE: the brute-force budget. A guess is tested against every live code,
  // so a miss has to be charged to every live code, or N codes would give N
  // times the guesses.
  test("misses are charged to every live code, and the cap kills them all", async () => {
    await createOwner();
    const base = Date.now() - 5 * MINUTE;
    await requestPasswordReset(EMAIL, new Date(base));
    const first = lastCode();
    await requestPasswordReset(EMAIL, new Date(base + 2 * MINUTE));
    const second = lastCode();

    const miss = wrongCode(first, second);
    for (let i = 0; i < PASSWORD_RESET_MAX_ATTEMPTS; i++) {
      expect((await verifyPasswordResetCode(EMAIL, miss)).ok).toBe(false);
    }
    const rows = await prisma.passwordResetCode.findMany();
    expect(rows.map((r) => r.attempts)).toEqual([
      PASSWORD_RESET_MAX_ATTEMPTS,
      PASSWORD_RESET_MAX_ATTEMPTS,
    ]);
    expect((await verifyPasswordResetCode(EMAIL, first)).ok).toBe(false);
    expect((await verifyPasswordResetCode(EMAIL, second)).ok).toBe(false);
  });

  test("a code expires on its own", async () => {
    await createOwner();
    await requestPasswordReset(EMAIL, new Date(Date.now() - 16 * MINUTE));
    expect((await verifyPasswordResetCode(EMAIL, lastCode())).ok).toBe(false);
  });

  test("one code per account per cooldown, and a daily cap", async () => {
    await createOwner();
    const base = Date.now() - 23 * 60 * MINUTE;
    expect(await requestPasswordReset(EMAIL, new Date(base))).toBe("sent");
    expect(await requestPasswordReset(EMAIL, new Date(base + 10_000))).toBe(
      "cooldown",
    );
    for (let i = 1; i < PASSWORD_RESET_MAX_CODES_PER_DAY; i++) {
      expect(
        await requestPasswordReset(EMAIL, new Date(base + i * 2 * MINUTE)),
      ).toBe("sent");
    }
    expect(
      await requestPasswordReset(EMAIL, new Date(base + 60 * MINUTE)),
    ).toBe("daily-cap");
    // NOTE: a day after the first code, the window has room again.
    expect(
      await requestPasswordReset(EMAIL, new Date(base + 24 * 60 * MINUTE + 1)),
    ).toBe("sent");
    expect(mailOutbox).toHaveLength(PASSWORD_RESET_MAX_CODES_PER_DAY + 1);
  });

  test("the reset spends the codes still out", async () => {
    await createOwner();
    const base = Date.now() - 5 * MINUTE;
    await requestPasswordReset(EMAIL, new Date(base));
    const first = lastCode();
    await requestPasswordReset(EMAIL, new Date(base + 2 * MINUTE));
    const second = lastCode();

    const api = createTestClient();
    const verify = await api.auth.password.verify.post({
      email: EMAIL,
      code: second,
    });
    await api.auth.password.reset.post({
      token: verify.data?.resetToken as string,
      password: "new-password-2",
    });
    expect((await verifyPasswordResetCode(EMAIL, first)).ok).toBe(false);
  });

  test("the same code submitted twice at once is spent once", async () => {
    await createOwner();
    await requestPasswordReset(EMAIL);
    const code = lastCode();
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => verifyPasswordResetCode(EMAIL, code)),
    );
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
  });

  // NOTE: the row lock in requestPasswordReset. Without it, concurrent
  // requests all read "no recent code" and each mails one.
  test("concurrent requests for one account mail a single code", async () => {
    await createOwner();
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => requestPasswordReset(EMAIL)),
    );
    expect(outcomes.filter((o) => o === "sent")).toHaveLength(1);
    expect(await prisma.passwordResetCode.count()).toBe(1);
  });
});

// NOTE: the IP budget has to fit a real person, not only stop an attacker
// (the per-account rules above do that). The worst honest minute: ask for a
// code, fumble it four times (the field submits itself on the sixth digit, so
// every slip is a request), get it right, set the password and sign in. That
// is 8 requests, all on the strict bucket, against a default of 10. A resend
// cannot land in the same minute: the client waits 60 seconds before offering
// it. If this fails after a change to the flow or the budget, a user who
// types badly gets locked out mid-reset.
describeIntegration("the strict rate limit fits a real reset", () => {
  test("a fumbled reset plus the login fits the default budget, with room to spare", async () => {
    const { strictRateLimitMiddleware } = await import(
      "@/api/middlewares/rateLimit"
    );
    const strictBudget = 10;
    const app = new Elysia()
      .use(strictRateLimitMiddleware(strictBudget))
      .group("/api", (group) => group.use(authController));
    const post = async (path: string, body: unknown) => {
      const response = await app.handle(
        new BunRequest(`http://localhost/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, body: await response.json() };
    };

    config.setupTokenRequired = false;
    await createOwner();
    clearMailOutbox();

    const statuses: number[] = [];
    statuses.push((await post("/password/forgot", { email: EMAIL })).status);
    const code = codeFromMail(
      (await until("the code", async () => mailOutbox[0])).text,
    );
    for (let i = 0; i < 4; i++) {
      statuses.push(
        (
          await post("/password/verify", {
            email: EMAIL,
            code: wrongCode(code),
          })
        ).status,
      );
    }
    const verify = await post("/password/verify", { email: EMAIL, code });
    statuses.push(verify.status);
    statuses.push(
      (
        await post("/password/reset", {
          token: verify.body.resetToken,
          password: "new-password-2",
        })
      ).status,
    );
    statuses.push(
      (await post("/login", { email: EMAIL, password: "new-password-2" }))
        .status,
    );

    expect(statuses).toEqual([200, 400, 400, 400, 400, 200, 200, 200]);
    expect(statuses.length).toBeLessThanOrEqual(strictBudget - 2);
  });
});

describeIntegration(
  "reset code accounting survives failures and password changes",
  () => {
    // NOTE: a code is live while its send is pending, so a failed send must not
    // take its row (attempts, slot in the daily cap) with it. Deleting it let a
    // run of failed sends reset the account's guessing budget.
    test("a failed send keeps the code's row, retired, counted against the daily cap", async () => {
      await createOwner();
      const original = { ...config.mail };
      config.mail.provider = "none";
      try {
        const base = Date.now() - 23 * 60 * MINUTE;
        for (let i = 0; i < PASSWORD_RESET_MAX_CODES_PER_DAY; i++) {
          await expect(
            requestPasswordReset(EMAIL, new Date(base + i * 2 * MINUTE)),
          ).rejects.toThrow();
        }
        const rows = await prisma.passwordResetCode.findMany();
        expect(rows).toHaveLength(PASSWORD_RESET_MAX_CODES_PER_DAY);
        expect(rows.every((r) => r.consumedAt !== null)).toBe(true);
      } finally {
        Object.assign(config.mail, original);
      }
      expect(
        await requestPasswordReset(EMAIL, new Date(Date.now() - 60 * MINUTE)),
      ).toBe("daily-cap");
    });

    // NOTE: any password change spends the codes still out, in the same
    // transaction as the hash swap. A code verified afterwards would otherwise
    // mint a token bound to the NEW password.
    test("any password change retires outstanding codes", async () => {
      const owner = await createOwner();
      await requestPasswordReset(EMAIL);
      const code = lastCode();
      const { hashPassword, updatePasswordHash } = await import(
        "@/api/features/auth/auth.service"
      );
      expect(
        await updatePasswordHash(
          owner.id,
          owner.passwordHash as string,
          await hashPassword("changed-in-settings-1"),
        ),
      ).toBe(true);
      expect((await verifyPasswordResetCode(EMAIL, code)).ok).toBe(false);
    });

    test("a compare-and-swap that loses leaves the codes alone", async () => {
      const owner = await createOwner();
      await requestPasswordReset(EMAIL);
      const code = lastCode();
      const { hashPassword, updatePasswordHash } = await import(
        "@/api/features/auth/auth.service"
      );
      expect(
        await updatePasswordHash(
          owner.id,
          "$2b$10$not-the-current-hash",
          await hashPassword("whatever-1"),
        ),
      ).toBe(false);
      expect((await verifyPasswordResetCode(EMAIL, code)).ok).toBe(true);
    });
  },
);
