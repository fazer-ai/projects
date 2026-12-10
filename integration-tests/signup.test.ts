import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { treaty } from "@elysiajs/eden";
import { Elysia } from "elysia";
import { authController } from "@/api/features/auth/auth.controller";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import {
  completeSignup,
  requestSignupCode,
  SIGNUP_MAX_ATTEMPTS,
  SIGNUP_MAX_CODES_PER_DAY,
} from "@/api/features/auth/signup.service";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { countTransactions } from "@/tests/utils/count-transactions";
import {
  appPrisma,
  describeIntegration,
  prisma,
} from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";

const createTestClient = () => treaty(new Elysia().use(authController));
const ADMIN_EMAIL = "admin@example.com";
const EMAIL = "newcomer@example.com";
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

// NOTE: first-run setup stays on Google (fazer-ai/projects#632), so the operator is seeded as the
// row a Google setup leaves, and the setup window is closed by hand.
async function finishSetup() {
  await prisma.user.create({
    data: {
      email: ADMIN_EMAIL,
      handle: "admin",
      googleId: "google-admin",
      role: "ADMIN",
      lastLoginAt: new Date(),
    },
  });
  completeSetup();
}

// NOTE: ported from bunfire (fazer-ai/projects#632). What only the database proves: the code and the
// account in one transaction, the per-address code budget, two submissions racing, and that a
// password signup creates the person together with their default agent, like every other path.
describeIntegration("password signup verifies the address first", () => {
  const original = {
    setupTokenRequired: config.setupTokenRequired,
    signupEnabled: config.signupEnabled,
    allowedSignupDomains: config.allowedSignupDomains,
    allowedSignupEmails: config.allowedSignupEmails,
  };

  beforeAll(() => {
    config.setupTokenRequired = false;
    config.signupEnabled = true;
  });

  beforeEach(() => {
    clearMailOutbox();
    config.allowedSignupDomains = [];
    config.allowedSignupEmails = [];
  });

  afterAll(() => {
    Object.assign(config, original);
    clearMailOutbox();
    completeSetup();
  });

  test("start mails a code, signup creates a verified account and signs in", async () => {
    await finishSetup();
    clearMailOutbox();
    const api = createTestClient();

    const start = await api.auth.signup.start.post({ email: EMAIL });
    expect(start.status).toBe(200);
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(0);

    const mail = await until("the signup code", async () => mailOutbox[0]);
    expect(mail.to).toBe(EMAIL);
    const signup = await api.auth.signup.post({
      email: EMAIL,
      code: codeFromMail(mail.text),
      password: "newcomer-password-1",
    });
    expect(signup.status).toBe(200);
    expect(signup.data?.user?.email).toBe(EMAIL);

    const row = await prisma.user.findFirstOrThrow({ where: { email: EMAIL } });
    expect(row.role).toBe("USER");
    expect(row.kind).toBe("HUMAN");
    expect(row.handle).toBe("newcomer");
    // NOTE: the signup signs the person in, so it is their first login (Codex r6 on #642).
    expect(row.lastLoginAt).not.toBeNull();
    expect(
      (
        await api.auth.login.post({
          email: EMAIL,
          password: "newcomer-password-1",
        })
      ).status,
    ).toBe(200);
  });

  test("start answers the same for an existing address, and mails no code", async () => {
    await finishSetup();
    clearMailOutbox();
    const api = createTestClient();

    const fresh = await api.auth.signup.start.post({ email: EMAIL });
    const existing = await api.auth.signup.start.post({ email: ADMIN_EMAIL });
    expect(existing.status).toBe(fresh.status);
    expect(existing.data).toEqual(fresh.data);

    const notice = await until("the account-exists notice", async () =>
      mailOutbox.find((m) => m.to === ADMIN_EMAIL),
    );
    expect(notice.text).not.toMatch(/^\d{6}$/m);
  });

  test("with ACCOUNT_VERIFICATION=email a sign-up with no code creates nothing", async () => {
    await finishSetup();
    const res = await createTestClient().auth.signup.post({
      email: EMAIL,
      password: "newcomer-password-1",
    });
    expect(res.status).toBe(400);
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(0);
  });

  test("the allowlist is checked before a code is sent", async () => {
    await finishSetup();
    clearMailOutbox();
    config.allowedSignupDomains = ["allowed.test"];
    config.allowedSignupEmails = ["guest@other.test"];
    const api = createTestClient();

    expect(
      (await api.auth.signup.start.post({ email: "x@outside.test" })).status,
    ).toBe(400);
    expect(
      (await api.auth.signup.start.post({ email: "guest@other.test" })).status,
    ).toBe(200);
    expect(
      (await api.auth.signup.start.post({ email: "a@allowed.test" })).status,
    ).toBe(200);
    await until("two codes", async () =>
      mailOutbox.length === 2 ? true : null,
    );
    expect(mailOutbox.map((m) => m.to).sort()).toEqual([
      "a@allowed.test",
      "guest@other.test",
    ]);
  });

  test("asking again does not retire the earlier code", async () => {
    await finishSetup();
    const base = Date.now() - 5 * MINUTE;
    expect(await requestSignupCode(EMAIL, new Date(base))).toBe("sent");
    const first = lastCode();
    expect(await requestSignupCode(EMAIL, new Date(base + 10_000))).toBe(
      "cooldown",
    );
    expect(await requestSignupCode(EMAIL, new Date(base + 2 * MINUTE))).toBe(
      "sent",
    );
    expect(mailOutbox).toHaveLength(2);

    const outcome = await completeSignup(EMAIL, first, "newcomer-password-1");
    expect(outcome.ok).toBe(true);
  });

  // NOTE: #276 spends the code and creates the account together: split across two transactions, a
  // crash between them burns the code with no account (or makes one with the code still live), and
  // the end state of a successful run looks identical either way. So the count is asserted, around
  // the completion only, on the singleton the service actually uses.
  test("completing a signup spends the code and creates the account in one transaction", async () => {
    await finishSetup();
    expect(await requestSignupCode(EMAIL)).toBe("sent");
    const code = lastCode();

    const tx = countTransactions(appPrisma);
    try {
      const before = tx.total();
      const outcome = await completeSignup(EMAIL, code, "newcomer-password-1");
      expect(outcome.ok).toBe(true);
      expect(tx.total() - before).toBe(1);
      expect(tx.open()).toBe(0);
    } finally {
      tx.restore();
    }
    // NOTE: One transaction is not yet "together": the code could be spent by a statement of its
    // own before it, and the count would still read one. Postgres stamps each row version with the
    // transaction that wrote it (`xmin`), so the spent code and the new account must carry the same.
    const [row] = await prisma.$queryRaw<{ together: boolean }[]>`
      SELECT (SELECT xmin::text FROM signup_codes WHERE email = ${EMAIL} AND consumed_at IS NOT NULL)
           = (SELECT xmin::text FROM users WHERE email = ${EMAIL}) AS together`;
    expect(row?.together).toBe(true);
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(1);
  });

  test("misses are charged to every live code, and the cap kills them all", async () => {
    await finishSetup();
    const base = Date.now() - 5 * MINUTE;
    await requestSignupCode(EMAIL, new Date(base));
    const first = lastCode();
    await requestSignupCode(EMAIL, new Date(base + 2 * MINUTE));
    const second = lastCode();

    const miss = wrongCode(first, second);
    for (let i = 0; i < SIGNUP_MAX_ATTEMPTS; i++) {
      expect((await completeSignup(EMAIL, miss, "pw-123456789")).ok).toBe(
        false,
      );
    }
    const rows = await prisma.signupCode.findMany();
    expect(rows.map((r) => r.attempts)).toEqual([
      SIGNUP_MAX_ATTEMPTS,
      SIGNUP_MAX_ATTEMPTS,
    ]);
    expect((await completeSignup(EMAIL, first, "pw-123456789")).ok).toBe(false);
    expect((await completeSignup(EMAIL, second, "pw-123456789")).ok).toBe(
      false,
    );
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(0);
  });

  test("a code expires, belongs to its address only, and the day is capped", async () => {
    await finishSetup();
    await requestSignupCode(EMAIL, new Date(Date.now() - 16 * MINUTE));
    expect((await completeSignup(EMAIL, lastCode(), "pw-123456789")).ok).toBe(
      false,
    );

    // NOTE: EMAIL holds a live code of its own here, so a refusal can only
    // come from the code being bound to the other address.
    await requestSignupCode(EMAIL, new Date(Date.now() - 2 * MINUTE));
    const own = lastCode();
    await requestSignupCode("other@example.com");
    const foreign = lastCode();
    if (foreign !== own) {
      expect((await completeSignup(EMAIL, foreign, "pw-123456789")).ok).toBe(
        false,
      );
    }
    expect((await completeSignup(EMAIL, own, "pw-123456789")).ok).toBe(true);

    const base = Date.now() - 23 * 60 * MINUTE;
    for (let i = 0; i < SIGNUP_MAX_CODES_PER_DAY - 1; i++) {
      expect(
        await requestSignupCode(
          "capped@example.com",
          new Date(base + i * 2 * MINUTE),
        ),
      ).toBe("sent");
    }
    // NOTE: one slot left in the rolling day is spent here; the next is refused.
    expect(await requestSignupCode("capped@example.com")).toBe("sent");
    expect(
      await requestSignupCode(
        "capped@example.com",
        new Date(Date.now() + 2 * MINUTE),
      ),
    ).toBe("daily-cap");
  });

  test("the same code submitted twice at once creates one account", async () => {
    await finishSetup();
    await requestSignupCode(EMAIL);
    const code = lastCode();
    const outcomes = await Promise.all([
      completeSignup(EMAIL, code, "pw-123456789"),
      completeSignup(EMAIL, code, "pw-123456789"),
    ]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    // NOTE: the loser is told the code is spent, not that the address has an
    // account: it lost on the code, before ever reaching the insert.
    expect(outcomes.find((o) => !o.ok)).toEqual({
      ok: false,
      reason: "invalid-code",
    });
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(1);
  });

  // NOTE: a failed insert must hand the code back, or a transient error after
  // the code was spent sends the user for another mail and another slot of
  // the daily cap. The constraint stands in for any failure of the insert.
  test("a failed account insert leaves the code usable", async () => {
    await finishSetup();
    await requestSignupCode(EMAIL);
    const code = lastCode();
    await prisma.$executeRawUnsafe(
      `ALTER TABLE users ADD CONSTRAINT signup_test_reject CHECK (email <> '${EMAIL}') NOT VALID`,
    );
    try {
      await expect(
        completeSignup(EMAIL, code, "pw-123456789"),
      ).rejects.toThrow();
    } finally {
      await prisma.$executeRawUnsafe(
        "ALTER TABLE users DROP CONSTRAINT signup_test_reject",
      );
    }
    const row = await prisma.signupCode.findFirstOrThrow({
      where: { email: EMAIL },
    });
    expect(row.consumedAt).toBeNull();
    expect((await completeSignup(EMAIL, code, "pw-123456789")).ok).toBe(true);
  });

  // NOTE: no user row owns a signup code, so nothing cascades: an address
  // that never asks again would otherwise keep its rows forever.
  test("a request prunes day-old codes of every address", async () => {
    await finishSetup();
    await requestSignupCode(
      "abandoned@example.com",
      new Date(Date.now() - 25 * 60 * MINUTE),
    );
    await requestSignupCode(EMAIL);
    expect(
      await prisma.signupCode.count({
        where: { email: "abandoned@example.com" },
      }),
    ).toBe(0);
    expect(await prisma.signupCode.count({ where: { email: EMAIL } })).toBe(1);
  });

  test("an account created by another channel meanwhile is not duplicated", async () => {
    await finishSetup();
    clearMailOutbox();
    const api = createTestClient();
    await api.auth.signup.start.post({ email: EMAIL });
    const code = codeFromMail(
      (await until("the code", async () => mailOutbox[0])).text,
    );
    await upsertGoogleUser({
      sub: "google-newcomer",
      email: EMAIL,
      emailVerified: true,
      name: null,
    });

    const res = await api.auth.signup.post({
      email: EMAIL,
      code,
      password: "newcomer-password-1",
    });
    expect(res.status).toBe(409);
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(1);
  });

  // NOTE: the invariant of fazer-ai/projects#510: every human is born with their default agent, in
  // the transaction that creates them, whichever path creates them. A signup that made the person
  // alone would leave an account whose MCP keys have no agent to belong to.
  test("a password signup creates the person and their default agent together", async () => {
    await finishSetup();
    await requestSignupCode(EMAIL);
    expect((await completeSignup(EMAIL, lastCode(), "pw-123456789")).ok).toBe(
      true,
    );
    const person = await prisma.user.findFirstOrThrow({
      where: { email: EMAIL },
    });
    const agents = await prisma.user.findMany({
      where: { kind: "AGENT", ownerId: person.id },
    });
    expect(agents).toHaveLength(1);
    const [row] = await prisma.$queryRaw<{ together: boolean }[]>`
      SELECT (SELECT xmin::text FROM users WHERE id = ${person.id})
           = (SELECT xmin::text FROM users WHERE owner_id = ${person.id}) AS together`;
    expect(row?.together).toBe(true);
  });

  // NOTE: an agent's address is a row in the same table; a signup on it must not create a human
  // over it, nor tell anyone a code.
  test("an agent's address cannot be signed up, and no code is mailed to it", async () => {
    await finishSetup();
    const admin = await prisma.user.findFirstOrThrow({
      where: { email: ADMIN_EMAIL },
    });
    await prisma.user.create({
      data: {
        kind: "AGENT",
        handle: "bot",
        email: "bot@example.com",
        ownerId: admin.id,
      },
    });
    clearMailOutbox();
    expect(await requestSignupCode("bot@example.com")).toBe("account-exists");
    expect(mailOutbox.filter((m) => m.to === "bot@example.com")).toHaveLength(
      0,
    );
    // NOTE: the row the request leaves holds a code nobody was sent; guessing it creates nothing.
    expect(
      (await completeSignup("bot@example.com", "000000", "pw-123456789")).ok,
    ).toBe(false);
    expect(
      await prisma.user.count({ where: { email: "bot@example.com" } }),
    ).toBe(1);
  });

  test("Google on a verified password account links and keeps the password", async () => {
    await finishSetup();
    await requestSignupCode(EMAIL);
    expect((await completeSignup(EMAIL, lastCode(), "pw-123456789")).ok).toBe(
      true,
    );
    await upsertGoogleUser({
      sub: "google-newcomer",
      email: EMAIL,
      emailVerified: true,
      name: null,
    });
    const row = await prisma.user.findFirstOrThrow({ where: { email: EMAIL } });
    expect(row.googleId).toBe("google-newcomer");
    expect(row.passwordHash).not.toBeNull();
  });
});
