import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { treaty } from "@elysiajs/eden";
import { Elysia } from "elysia";
import {
  countPendingUsers,
  getUsers,
  PendingAccountError,
  rejectPendingUser,
  UnprovenAddressError,
  updateUserRole,
  verifyPendingUser,
} from "@/api/features/admin/admin.service";
import { authController } from "@/api/features/auth/auth.controller";
import { activatePendingAccount } from "@/api/features/auth/auth.service";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import { authPlugin, LEGACY_COOKIE_NAME } from "@/api/lib/auth";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";

const createTestClient = () => treaty(new Elysia().use(authController));

// NOTE: a session signed under the account's password, as a sign-in would mint it.
const minter = new Elysia()
  .use(authPlugin)
  .post("/mint", ({ setAuthCookie, body }) => {
    const { id, passwordHash } = body as { id: string; passwordHash: string };
    return setAuthCookie(
      { id: BigInt(id), email: "", role: "USER" },
      passwordHash,
    );
  });

async function sessionCookie(user: {
  id: bigint;
  passwordHash: string | null;
}) {
  const res = await minter.handle(
    new BunRequest("http://localhost/mint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: user.id.toString(),
        passwordHash: user.passwordHash,
      }),
    }),
  );
  return `${LEGACY_COOKIE_NAME}=${await res.text()}`;
}

const ADMIN_EMAIL = "admin@example.com";
const EMAIL = "newcomer@example.com";
const PASSWORD = "chosen-at-sign-up-1";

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

function codeFromMail(text: string): string {
  const match = text.match(/^(\d{6})$/m);
  if (!match?.[1]) throw new Error(`no code in:\n${text}`);
  return match[1];
}

async function pendingRow() {
  return prisma.user.findFirstOrThrow({
    where: { email: EMAIL },
    select: { id: true, passwordHash: true, emailVerifiedAt: true },
  });
}

// NOTE: what an account is born with: its default agent and its membership of organization 1.
async function bornWith(userId: bigint) {
  return {
    agents: await prisma.user.count({
      where: { ownerId: userId, kind: "AGENT" },
    }),
    memberships: await prisma.organizationMember.count({ where: { userId } }),
  };
}

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). Every account has to be verified to use
// the app. With ACCOUNT_VERIFICATION=admin a password sign-up creates a pending account: the row alone, no
// session, nothing anyone else sees, until an administrator verifies it or its address is proven.
describeIntegration("the sign-up with ACCOUNT_VERIFICATION=admin", () => {
  const original = {
    setupTokenRequired: config.setupTokenRequired,
    signupEnabled: config.signupEnabled,
    accountVerification: config.accountVerification,
    allowedSignupDomains: config.allowedSignupDomains,
    allowedSignupEmails: config.allowedSignupEmails,
  };

  beforeAll(() => {
    config.setupTokenRequired = false;
    config.signupEnabled = true;
  });

  beforeEach(() => {
    clearMailOutbox();
    config.accountVerification = "admin";
    config.allowedSignupDomains = [];
    config.allowedSignupEmails = [];
  });

  afterAll(() => {
    Object.assign(config, original);
    clearMailOutbox();
    completeSetup();
  });

  test("creates a pending account, the row alone, with no session and no mail", async () => {
    await finishSetup();
    const api = createTestClient();
    const me = await api.auth.me.get();
    expect(me.data?.accountVerification).toBe("admin");
    expect(me.data?.passwordSignupEnabled).toBe(true);

    const res = await api.auth.signup.post({
      email: EMAIL,
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ pending: true });
    expect(res.response.headers.get("set-cookie")).toBeNull();
    const row = await pendingRow();
    expect(row.emailVerifiedAt).toBeNull();
    expect(row.passwordHash).toBeNull();
    expect(await bornWith(row.id)).toEqual({ agents: 0, memberships: 0 });
    expect(mailOutbox).toHaveLength(0);
  });

  test("needs no mail provider", async () => {
    await finishSetup();
    const mailEnabled = config.mail.enabled;
    config.mail.enabled = false;
    try {
      const api = createTestClient();
      expect((await api.auth.me.get()).data?.passwordSignupEnabled).toBe(true);
      const res = await api.auth.signup.post({
        email: EMAIL,
        password: PASSWORD,
      });
      expect(res.data).toEqual({ pending: true });
    } finally {
      config.mail.enabled = mailEnabled;
    }
  });

  // NOTE: fazer-ai/projects#1053 (Codex r3 on #1077). The same 401, body and all, for the right password of a
  // pending account as for a wrong one: a 403 told whoever had just asked for an account whether the address
  // had one before. The message says an account asked for signs in once approved.
  test("the right password of a pending account gets the same 401 as a wrong one, with no session", async () => {
    await finishSetup();
    const api = createTestClient();
    await api.auth.signup.post({ email: EMAIL, password: PASSWORD });
    const login = await api.auth.login.post({
      email: EMAIL,
      password: PASSWORD,
    });
    expect(login.status).toBe(401);
    expect(login.response.headers.get("set-cookie")).toBeNull();
    const wrong = await api.auth.login.post({
      email: EMAIL,
      password: "not-the-password-1",
    });
    expect(wrong.status).toBe(401);
    expect(login.error?.value).toEqual(wrong.error?.value);
    expect(JSON.stringify(login.error?.value)).toContain("administrator");
  });

  // NOTE: a session minted while the account was verified (it has its agent and its membership) stops
  // opening anything once the row is pending again: a legacy row, or one an older image wrote mid rollout.
  test("a session that names a pending account is no session", async () => {
    await finishSetup();
    const api = createTestClient();
    await api.auth.signup.post({ email: EMAIL, password: PASSWORD });
    await verifyPendingUser((await pendingRow()).id);
    const row = await pendingRow();
    const cookie = await sessionCookie(row);
    // NOTE: Bun's own Request: happy-dom's, preloaded as the global, drops the Cookie header.
    const sessionEmail = async () =>
      (
        (await (
          await new Elysia().use(authController).handle(
            new BunRequest("http://localhost/auth/me", {
              headers: { cookie },
            }),
          )
        ).json()) as { user: { email: string } | null }
      ).user?.email ?? null;
    expect(await sessionEmail()).toBe(EMAIL);
    await prisma.user.update({
      where: { id: row.id },
      data: { emailVerifiedAt: null },
    });
    expect(await sessionEmail()).toBeNull();
  });

  // NOTE: the activation is a compare-and-swap on the hash its caller read: a password that changed in
  // between (another verification, a reset) makes it lose, and the row stays as the winner left it.
  test("an activation on a hash that changed in between loses and creates nothing", async () => {
    await finishSetup();
    await createTestClient().auth.signup.post({
      email: EMAIL,
      password: PASSWORD,
    });
    const row = await pendingRow();
    const stale = await activatePendingAccount({
      userId: row.id,
      expectedHash: "not-the-stored-hash",
      passwordHash: row.passwordHash,
    });
    expect(stale).toBeNull();
    expect((await pendingRow()).emailVerifiedAt).toBeNull();
    expect(await bornWith(row.id)).toEqual({ agents: 0, memberships: 0 });
  });

  test("an administrator lists, counts and verifies it: it is born then and signs in", async () => {
    await finishSetup();
    const api = createTestClient();
    await api.auth.signup.post({ email: EMAIL, password: PASSWORD });
    expect(await countPendingUsers()).toBe(1);
    const listed = await getUsers({ pending: true });
    expect(listed.users.map((u) => [u.email, u.pending])).toEqual([
      [EMAIL, true],
    ]);
    expect(
      (await getUsers()).users.find((u) => u.email === ADMIN_EMAIL)?.pending,
    ).toBe(false);

    const row = await pendingRow();
    const verified = await verifyPendingUser(row.id);
    expect(verified.pending).toBe(false);
    expect(await bornWith(row.id)).toEqual({ agents: 1, memberships: 1 });
    expect(await countPendingUsers()).toBe(0);
    await expect(verifyPendingUser(row.id)).rejects.toBeInstanceOf(
      PendingAccountError,
    );

    const login = await api.auth.login.post({
      email: EMAIL,
      password: PASSWORD,
    });
    expect(login.status).toBe(200);
  });

  test("an administrator refuses it: the row goes, and a verified account is never deleted there", async () => {
    await finishSetup();
    const api = createTestClient();
    await api.auth.signup.post({ email: EMAIL, password: PASSWORD });
    const row = await pendingRow();
    await rejectPendingUser(row.id);
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(0);

    const admin = await prisma.user.findFirstOrThrow({
      where: { email: ADMIN_EMAIL },
      select: { id: true },
    });
    await expect(rejectPendingUser(admin.id)).rejects.toMatchObject({
      reason: "not-pending",
    });
    expect(await prisma.user.count({ where: { email: ADMIN_EMAIL } })).toBe(1);

    const again = await api.auth.signup.post({
      email: EMAIL,
      password: PASSWORD,
    });
    expect(again.data).toEqual({ pending: true });
  });

  test("the role change refuses a pending account", async () => {
    await finishSetup();
    await createTestClient().auth.signup.post({
      email: EMAIL,
      password: PASSWORD,
    });
    const row = await pendingRow();
    await expect(updateUserRole(row.id, "ADMIN")).rejects.toBeInstanceOf(
      UnprovenAddressError,
    );
  });

  test("the code route is a 403, and an address with an account answers as any other", async () => {
    await finishSetup();
    const api = createTestClient();
    const start = await api.auth.signup.start.post({ email: EMAIL });
    expect(start.status).toBe(403);
    expect(mailOutbox).toHaveLength(0);
    const taken = await api.auth.signup.post({
      email: ADMIN_EMAIL,
      password: PASSWORD,
    });
    expect(taken.data).toEqual({ pending: true });
  });

  // NOTE: the lists filter who may ask; the administrator's verification is the proof.
  test("the sign-up gates still hold: SIGNUP_ENABLED and the allowlists", async () => {
    await finishSetup();
    const api = createTestClient();
    config.allowedSignupDomains = ["elsewhere.example"];
    const refused = await api.auth.signup.post({
      email: EMAIL,
      password: PASSWORD,
    });
    expect(refused.status).toBe(400);
    config.allowedSignupDomains = ["example.com"];
    const inside = await api.auth.signup.post({
      email: EMAIL,
      password: PASSWORD,
    });
    expect(inside.data).toEqual({ pending: true });
    await prisma.user.deleteMany({ where: { email: EMAIL } });

    config.allowedSignupDomains = [];
    config.signupEnabled = false;
    try {
      const closed = await api.auth.signup.post({
        email: EMAIL,
        password: PASSWORD,
      });
      expect(closed.status).toBe(403);
    } finally {
      config.signupEnabled = true;
    }
    expect(await prisma.user.count({ where: { email: EMAIL } })).toBe(0);
  });

  test("Google with the verified address verifies it, links, drops the sign-up's password and signs in", async () => {
    await finishSetup();
    const api = createTestClient();
    await api.auth.signup.post({ email: EMAIL, password: PASSWORD });
    const row = await pendingRow();
    const signedIn = await upsertGoogleUser({
      sub: "google-newcomer",
      email: EMAIL,
      emailVerified: true,
      name: "Newcomer",
    });
    expect(signedIn.id).toBe(row.id);
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: row.id },
      select: { googleId: true, passwordHash: true, emailVerifiedAt: true },
    });
    expect(after.googleId).toBe("google-newcomer");
    expect(after.passwordHash).toBeNull();
    expect(after.emailVerifiedAt).not.toBeNull();
    expect(await bornWith(row.id)).toEqual({ agents: 1, memberships: 1 });
    const oldPassword = await api.auth.login.post({
      email: EMAIL,
      password: PASSWORD,
    });
    expect(oldPassword.status).toBe(401);
  });

  test("a reset by a mailed code verifies it with the new password", async () => {
    await finishSetup();
    const api = createTestClient();
    await api.auth.signup.post({ email: EMAIL, password: PASSWORD });
    const row = await pendingRow();
    const forgot = await api.auth.password.forgot.post({ email: EMAIL });
    expect(forgot.status).toBe(200);
    const mail = await until("the reset code", async () =>
      mailOutbox.find((m) => m.to === EMAIL),
    );
    const verify = await api.auth.password.verify.post({
      email: EMAIL,
      code: codeFromMail(mail.text),
    });
    const resetToken =
      verify.data && "resetToken" in verify.data
        ? verify.data.resetToken
        : undefined;
    if (typeof resetToken !== "string")
      throw new Error("the verified code gives a reset token");
    const reset = await api.auth.password.reset.post({
      token: resetToken,
      password: "the-owners-own-1",
    });
    expect(reset.status).toBe(200);
    expect((await pendingRow()).emailVerifiedAt).not.toBeNull();
    expect(await bornWith(row.id)).toEqual({ agents: 1, memberships: 1 });
    expect(
      (await api.auth.login.post({ email: EMAIL, password: PASSWORD })).status,
    ).toBe(401);
    expect(
      (
        await api.auth.login.post({
          email: EMAIL,
          password: "the-owners-own-1",
        })
      ).status,
    ).toBe(200);
  });
});
