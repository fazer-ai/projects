import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { Elysia } from "elysia";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import * as plans from "@/api/features/plans/plans";
import { authPlugin, COOKIE_NAME } from "@/api/lib/auth";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
import { callTool, toolData } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1053. What the verdict of #1036 left open about pending accounts
// (ACCOUNT_VERIFICATION=admin): an invite's password is not a proof of the mailbox, an invite reaches an
// address that already asked for an account, a release that knows nothing of pending accounts never opens
// one, `bun set-admin` does not promote an unproven password, and the MCP verification is confirmed and
// recorded with its replay.

type Person = Awaited<ReturnType<typeof createHuman>>;

const INVITED = "convidada@example.com";
const HOLDER_PASSWORD = "senha de quem recebeu o link";
const OWNER_PASSWORD = "senha da dona do endereco";

const cookieOf = (person: Person) =>
  sessionCookieFor({ ...person, googleId: null });

const inOrg = (cookie: string, slug = "outra") =>
  withCookie(cookie, {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });

// NOTE: a session signed under the password the account holds, as the password sign-in mints it.
const minter = new Elysia()
  .use(authPlugin)
  .post("/mint", ({ setAuthCookie, body }) => {
    const { id, passwordHash } = body as {
      id: string;
      passwordHash: string | null;
    };
    return setAuthCookie(
      { id: BigInt(id), email: "", role: "USER" },
      passwordHash ?? undefined,
    );
  });

async function passwordSession(user: {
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
  return `${COOKIE_NAME}=${await res.text()}`;
}

async function sessionEmail(cookie: string): Promise<string | null> {
  const res = await api("/api/auth/me", { headers: withCookie(cookie) });
  const body = (await res.json()) as { user: { email: string } | null };
  return body.user?.email ?? null;
}

function tokenOfMail(text: string): string {
  const match = text.match(/\/convite\/([A-Za-z0-9_-]{43})/);
  if (!match?.[1]) throw new Error(`no invite link in:\n${text}`);
  return match[1];
}

function codeOfMail(text: string): string {
  const match = text.match(/^(\d{6})$/m);
  if (!match?.[1]) throw new Error(`no code in:\n${text}`);
  return match[1];
}

async function codeMailedTo(email: string, after: number): Promise<string> {
  const mail = await until("the mailed code", async () =>
    mailOutbox.slice(after).find((m) => m.to === email),
  );
  return codeOfMail(mail.text);
}

async function login(email: string, password: string) {
  return json("/api/auth/login", "POST", { email, password });
}

async function credentialsOf(email: string) {
  const row = await prisma.user.findFirstOrThrow({
    where: { email },
    select: {
      id: true,
      passwordHash: true,
      pendingPasswordHash: true,
      passwordUnproven: true,
      emailVerifiedAt: true,
      totpEnabledAt: true,
      googleId: true,
      lastOrgId: true,
      lastLoginAt: true,
    },
  });
  const passkeys = await prisma.passkey.count({ where: { userId: row.id } });
  return { ...row, passkeys };
}

// NOTE: what the holder of a forwarded link could have added to the account under its password.
async function addPasskeyAndSecondStep(userId: bigint) {
  await prisma.passkey.create({
    data: {
      id: `passkey-${userId}`,
      userId,
      publicKey: new Uint8Array([1, 2, 3]),
      transports: [],
      deviceType: "singleDevice",
      backedUp: false,
    },
  });
  await prisma.user.update({
    where: { id: userId },
    data: { totpSecret: "cipher", totpEnabledAt: new Date() },
  });
}

// NOTE: Codex r1 on #1077. An agent key the holder of the link made, and a browser it subscribed to push:
// neither depends on the password, so the owner's proof has to cut them too.
async function addAgentKeyAndPush(userId: bigint): Promise<bigint> {
  const agent = await prisma.user.findFirstOrThrow({
    where: { ownerId: userId, kind: "AGENT" },
    select: { id: true },
  });
  const key = await prisma.apiKey.create({
    data: {
      orgId: 1n,
      userId: agent.id,
      name: "feita com o link",
      tokenHash: `hash-${agent.id}-${crypto.randomUUID()}`,
      prefix: "fzp_x",
      scopes: ["read"],
    },
    select: { id: true },
  });
  await prisma.pushSubscription.create({
    data: {
      userId,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "p256dh",
      auth: "auth",
    },
  });
  // NOTE: fazer-ai/projects#1235. A forge account the holder connected (Codex r2 on #1246).
  await prisma.forgeConnection.create({
    data: {
      userId,
      forge: "github",
      accountLogin: "quem-tinha-o-link",
      credentials: "cipher",
    },
  });
  return key.id;
}

async function expectAgentKeyAndPushGone(userId: bigint, keyId: bigint) {
  const key = await prisma.apiKey.findUniqueOrThrow({
    where: { id: keyId },
    select: { revokedAt: true },
  });
  expect(key.revokedAt).not.toBeNull();
  expect(await prisma.pushSubscription.count({ where: { userId } })).toBe(0);
  expect(await prisma.forgeConnection.count({ where: { userId } })).toBe(0);
}

describeIntegration("pending accounts after #1053", () => {
  const original = {
    signupEnabled: config.signupEnabled,
    setupTokenRequired: config.setupTokenRequired,
    accountVerification: config.accountVerification,
    emailCodeLoginEnabled: config.emailCodeLoginEnabled,
    organizationsMode: config.organizationsMode,
    allowedSignupDomains: config.allowedSignupDomains,
    allowedSignupEmails: config.allowedSignupEmails,
  };
  let owner: Person;
  let ownerCookie: string;

  beforeAll(() => {
    config.setupTokenRequired = false;
  });

  beforeEach(async () => {
    await dropOtherOrganizations();
    await openOrganization(2n, "outra");
    clearMailOutbox();
    config.signupEnabled = true;
    config.accountVerification = "admin";
    config.emailCodeLoginEnabled = false;
    config.organizationsMode = "single";
    config.allowedSignupDomains = [];
    config.allowedSignupEmails = [];
    owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
      name: "Dona",
      role: "ADMIN",
      orgRole: "owner",
    });
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: owner.id, role: "owner" },
    });
    ownerCookie = await cookieOf(owner);
    completeSetup();
  });

  afterEach(async () => {
    await dropOtherOrganizations();
  });

  afterAll(() => {
    Object.assign(config, original);
    clearMailOutbox();
  });

  async function inviteToken(email: string): Promise<string> {
    const before = mailOutbox.length;
    const res = await json(
      "/api/v1/organization/invites",
      "POST",
      { email, role: "member" },
      inOrg(ownerCookie),
    );
    expect(res.status).toBe(201);
    const mail = await until("the invite", async () =>
      mailOutbox.slice(before).find((m) => m.to === email),
    );
    return tokenOfMail(mail.text);
  }

  async function signUpThroughInvite(email: string, password: string) {
    const token = await inviteToken(email);
    const res = await json("/api/auth/signup", "POST", {
      email,
      password,
      inviteToken: token,
    });
    return { res, token };
  }

  test("a pending account's password is out of password_hash, which an older release reads", async () => {
    const res = await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    expect(await res.json()).toEqual({ pending: true });
    const row = await credentialsOf(INVITED);
    expect(row.emailVerifiedAt).toBeNull();
    expect(row.passwordHash).toBeNull();
    expect(row.pendingPasswordHash).not.toBeNull();
    // NOTE: and this release refuses it like a wrong password (Codex r3 on #1077).
    const pending = await login(INVITED, HOLDER_PASSWORD);
    expect(pending.status).toBe(401);
    expect((await login(INVITED, "outra senha qualquer")).status).toBe(401);
  });

  test("the administrator's verification moves the sign-up's password into place", async () => {
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const { id } = await credentialsOf(INVITED);
    const verified = await api(`/api/admin/users/${id}/verify`, {
      method: "POST",
      headers: withCookie(ownerCookie),
    });
    expect(verified.status).toBe(200);
    const row = await credentialsOf(INVITED);
    expect(row.pendingPasswordHash).toBeNull();
    expect(row.passwordHash).not.toBeNull();
    expect(row.passwordUnproven).toBe(false);
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(200);
  });

  test("an invite's password without a code is unproven, and the owner's Google drops it with what was added under it", async () => {
    const { res } = await signUpThroughInvite(INVITED, HOLDER_PASSWORD);
    expect(res.status).toBe(200);
    const born = await credentialsOf(INVITED);
    expect(born.emailVerifiedAt).not.toBeNull();
    expect(born.passwordUnproven).toBe(true);
    await addPasskeyAndSecondStep(born.id);
    const holderSession = await passwordSession(born);
    expect(await sessionEmail(holderSession)).toBe(INVITED);
    const holderKey = await addAgentKeyAndPush(born.id);

    const signedIn = await upsertGoogleUser({
      sub: "google-dona-do-endereco",
      email: INVITED,
      emailVerified: true,
      name: "Convidada",
    });
    expect(signedIn.id).toBe(born.id);
    const after = await credentialsOf(INVITED);
    expect(after).toMatchObject({
      passwordHash: null,
      passwordUnproven: false,
      totpEnabledAt: null,
      passkeys: 0,
      googleId: "google-dona-do-endereco",
    });
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(401);
    expect(await sessionEmail(holderSession)).toBeNull();
    await expectAgentKeyAndPushGone(born.id, holderKey);
  });

  test("a mailed code drops an unproven password before any second step", async () => {
    config.emailCodeLoginEnabled = true;
    await signUpThroughInvite(INVITED, HOLDER_PASSWORD);
    const born = await credentialsOf(INVITED);
    await addPasskeyAndSecondStep(born.id);
    const holderKey = await addAgentKeyAndPush(born.id);
    const before = mailOutbox.length;
    expect(
      (await json("/api/auth/code", "POST", { email: INVITED })).status,
    ).toBe(200);
    const code = await codeMailedTo(INVITED, before);
    const verify = await json("/api/auth/code/verify", "POST", {
      email: INVITED,
      code,
    });
    expect(verify.status).toBe(200);
    const body = (await verify.json()) as Record<string, unknown>;
    expect(body.twoFactorRequired).toBeUndefined();
    expect(body.user).toMatchObject({ email: INVITED });
    expect(await credentialsOf(INVITED)).toMatchObject({
      passwordHash: null,
      passwordUnproven: false,
      totpEnabledAt: null,
      passkeys: 0,
    });
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(401);
    await expectAgentKeyAndPushGone(born.id, holderKey);
  });

  test("a reset by code makes the owner's password the proven one and drops what was added under the other", async () => {
    await signUpThroughInvite(INVITED, HOLDER_PASSWORD);
    const born = await credentialsOf(INVITED);
    await addPasskeyAndSecondStep(born.id);
    const holderKey = await addAgentKeyAndPush(born.id);
    const before = mailOutbox.length;
    await json("/api/auth/password/forgot", "POST", { email: INVITED });
    const code = await codeMailedTo(INVITED, before);
    const verify = await json("/api/auth/password/verify", "POST", {
      email: INVITED,
      code,
    });
    const { resetToken } = (await verify.json()) as { resetToken: string };
    const reset = await json("/api/auth/password/reset", "POST", {
      token: resetToken,
      password: OWNER_PASSWORD,
    });
    expect(reset.status).toBe(200);
    expect(await credentialsOf(INVITED)).toMatchObject({
      passwordUnproven: false,
      totpEnabledAt: null,
      passkeys: 0,
    });
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(401);
    expect((await login(INVITED, OWNER_PASSWORD)).status).toBe(200);
    await expectAgentKeyAndPushGone(born.id, holderKey);
  });

  // NOTE: Codex r4 on #1077. A pending account's password lives apart from `password_hash`, so the token is bound
  // to the pending state too: Google activating the account without a password must not leave it live.
  test("a reset token taken while pending dies with the Google sign-in that activates the account", async () => {
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const before = mailOutbox.length;
    await json("/api/auth/password/forgot", "POST", { email: INVITED });
    const code = await codeMailedTo(INVITED, before);
    const verify = await json("/api/auth/password/verify", "POST", {
      email: INVITED,
      code,
    });
    const { resetToken } = (await verify.json()) as { resetToken: string };
    expect(resetToken).toBeTruthy();
    await upsertGoogleUser({
      sub: "google-dona-do-endereco",
      email: INVITED,
      emailVerified: true,
      name: "Convidada",
    });
    expect((await credentialsOf(INVITED)).emailVerifiedAt).not.toBeNull();
    const reset = await json("/api/auth/password/reset", "POST", {
      token: resetToken,
      password: OWNER_PASSWORD,
    });
    expect(reset.status).not.toBe(200);
    expect((await credentialsOf(INVITED)).passwordHash).toBeNull();
  });

  // NOTE: Codex r4 on #1077. A reset code the link's holder asked for before the owner's proof is spent by it.
  test("the owner's Google sign-in spends a reset code the invite's holder asked for", async () => {
    await signUpThroughInvite(INVITED, HOLDER_PASSWORD);
    const before = mailOutbox.length;
    await json("/api/auth/password/forgot", "POST", { email: INVITED });
    const code = await codeMailedTo(INVITED, before);
    await upsertGoogleUser({
      sub: "google-dona-do-endereco",
      email: INVITED,
      emailVerified: true,
      name: "Convidada",
    });
    const verify = await json("/api/auth/password/verify", "POST", {
      email: INVITED,
      code,
    });
    expect(verify.status).not.toBe(200);
  });

  test("an invite reaches an address that already asked for an account", async () => {
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const pending = await credentialsOf(INVITED);
    const { res, token } = await signUpThroughInvite(INVITED, OWNER_PASSWORD);
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { user?: { email: string } }).user?.email,
    ).toBe(INVITED);
    const after = await credentialsOf(INVITED);
    expect(after.id).toBe(pending.id);
    expect(after.emailVerifiedAt).not.toBeNull();
    expect(after.pendingPasswordHash).toBeNull();
    expect(after.passwordUnproven).toBe(true);
    // NOTE: Codex r1 on #1077. The route signed the person in: their first login.
    expect(after.lastLoginAt).not.toBeNull();
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(401);
    expect((await login(INVITED, OWNER_PASSWORD)).status).toBe(200);
    expect(
      await prisma.user.count({ where: { ownerId: after.id, kind: "AGENT" } }),
    ).toBe(1);
    // NOTE: the invite is still there for the account to accept, as after any invite's sign-up.
    const accepted = await api(`/api/auth/invites/${token}/accept`, {
      method: "POST",
      headers: withCookie(
        await sessionCookieFor({
          id: after.id,
          email: INVITED,
          name: null,
          role: "USER",
          googleId: null,
        }),
      ),
    });
    expect(accepted.status).toBe(200);
  });

  test("in multi, proving a pending address through an invite lands in the invite's organization", async () => {
    config.organizationsMode = "multi";
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const organizations = await prisma.organization.count();
    const token = await inviteToken(INVITED);
    const signedIn = await upsertGoogleUser(
      {
        sub: "google-convidada",
        email: INVITED,
        emailVerified: true,
        name: "Convidada",
      },
      { inviteToken: token },
    );
    const row = await credentialsOf(INVITED);
    expect(row.id).toBe(signedIn.id);
    expect(row.emailVerifiedAt).not.toBeNull();
    expect(row.lastOrgId).toBe(2n);
    expect(await prisma.organization.count()).toBe(organizations);
  });

  test("in multi, a mailed code through an invite also lands in the invite's organization", async () => {
    config.organizationsMode = "multi";
    config.emailCodeLoginEnabled = true;
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const organizations = await prisma.organization.count();
    const token = await inviteToken(INVITED);
    const before = mailOutbox.length;
    await json("/api/auth/code", "POST", {
      email: INVITED,
      inviteToken: token,
    });
    const code = await codeMailedTo(INVITED, before);
    const verify = await json("/api/auth/code/verify", "POST", {
      email: INVITED,
      code,
      inviteToken: token,
    });
    expect(verify.status).toBe(200);
    expect((await credentialsOf(INVITED)).lastOrgId).toBe(2n);
    expect(await prisma.organization.count()).toBe(organizations);
  });

  test("the sign-up with no code answers an address that has an account as it answers any other", async () => {
    const taken = await json("/api/auth/signup", "POST", {
      email: owner.email,
      password: HOLDER_PASSWORD,
    });
    expect(taken.status).toBe(200);
    expect(await taken.json()).toEqual({ pending: true });
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: owner.id },
      select: {
        passwordHash: true,
        pendingPasswordHash: true,
        emailVerifiedAt: true,
      },
    });
    expect(row.passwordHash).toBeNull();
    expect(row.pendingPasswordHash).toBeNull();
    expect(row.emailVerifiedAt).not.toBeNull();
    // NOTE: a second sign-up of a pending address leaves the first one's password as it was.
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const again = await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: "outra senha qualquer",
    });
    expect(await again.json()).toEqual({ pending: true });
    const { pendingPasswordHash } = await credentialsOf(INVITED);
    expect(
      await Bun.password.verify(HOLDER_PASSWORD, pendingPasswordHash ?? ""),
    ).toBe(true);
  });

  // NOTE: Codex r1 on #1077. The holder of the link signed in as a verified account, but its password
  // proves no mailbox: Admin > Users does not make it an administrator until the owner's proof.
  test("Admin > Users does not promote an account whose password is unproven", async () => {
    await signUpThroughInvite(INVITED, HOLDER_PASSWORD);
    const { id } = await credentialsOf(INVITED);
    const refused = await json(
      `/api/admin/users/${id}/role`,
      "PATCH",
      { role: "ADMIN" },
      withCookie(ownerCookie),
    );
    expect(refused.status).toBe(409);
    // NOTE: Codex r2 on #1077. Not "verify it first": the account is verified and has no Verify action.
    expect(((await refused.json()) as { error: string }).error).toContain(
      "invite's link",
    );
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).role).toBe(
      "USER",
    );
  });

  // NOTE: Codex r1 on #1077. A pending row a build before the column wrote (`password_hash` only, during a
  // rolling update): still pending at the login, and the administrator's verification keeps its password.
  test("a pending row with its password in password_hash keeps it through the verification", async () => {
    const legacy = await prisma.user.create({
      data: {
        email: INVITED,
        handle: "convidada",
        passwordHash: await Bun.password.hash(HOLDER_PASSWORD, {
          algorithm: "bcrypt",
          cost: 4,
        }),
        emailVerifiedAt: null,
      },
    });
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(401);
    const verified = await api(`/api/admin/users/${legacy.id}/verify`, {
      method: "POST",
      headers: withCookie(ownerCookie),
    });
    expect(verified.status).toBe(200);
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(200);
  });

  test("the MCP verification asks for confirm and commits with its replay", async () => {
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const { id } = await credentialsOf(INVITED);
    const opAgent = await defaultAgentOf(owner.id);
    const minted = await json(
      `/api/v1/agents/${opAgent.id}/api-keys`,
      "POST",
      {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        instanceOperator: true,
      },
      withCookie(ownerCookie),
    );
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };

    const unconfirmed = await callTool(
      token,
      "operator_pending_account_verify",
      {
        userId: id.toString(),
      },
    );
    expect(unconfirmed.isError).toBe(true);
    expect(unconfirmed.structuredContent).toMatchObject({
      code: "confirmation_required",
    });
    expect((await credentialsOf(INVITED)).emailVerifiedAt).toBeNull();

    const args = {
      userId: id.toString(),
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    };
    const first = await toolData(
      token,
      "operator_pending_account_verify",
      args,
    );
    expect(first).toMatchObject({ after: { pending: false } });
    const replay = await toolData(
      token,
      "operator_pending_account_verify",
      args,
    );
    expect(replay).toEqual(first);
    expect((await login(INVITED, HOLDER_PASSWORD)).status).toBe(200);
  });

  // NOTE: fazer-ai/projects#1692.
  test("the work after the MCP verification's commit is one event when it fails, and the account stays verified", async () => {
    config.organizationsMode = "multi";
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const { id } = await credentialsOf(INVITED);
    const opAgent = await defaultAgentOf(owner.id);
    const minted = await json(
      `/api/v1/agents/${opAgent.id}/api-keys`,
      "POST",
      {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        instanceOperator: true,
      },
      withCookie(ownerCookie),
    );
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };

    const broken = spyOn(plans, "afterOrganizationCommitted").mockRejectedValue(
      // NOTE: a database briefly away too, since nothing does that work again here.
      Object.assign(new Error("no trial: private-detail"), {
        name: "PrismaClientKnownRequestError",
        code: "P1001",
      }),
    );
    try {
      const events = await eventsOf(async () => {
        const answer = await toolData(
          token,
          "operator_pending_account_verify",
          {
            userId: id.toString(),
            confirm: true,
            idempotencyKey: crypto.randomUUID(),
          },
        );
        expect(answer).toMatchObject({ after: { pending: false } });
        await backgroundSettled();
      });
      expect(events.map((event) => event.tags)).toEqual([
        { path: "pending account verified" },
      ]);
      expect(JSON.stringify(events)).not.toMatch(/private-|convidada/);
    } finally {
      broken.mockRestore();
    }
    expect((await credentialsOf(INVITED)).emailVerifiedAt).not.toBeNull();
  });

  test("the MCP refusal commits with its replay too", async () => {
    await json("/api/auth/signup", "POST", {
      email: INVITED,
      password: HOLDER_PASSWORD,
    });
    const { id } = await credentialsOf(INVITED);
    const opAgent = await defaultAgentOf(owner.id);
    const minted = await json(
      `/api/v1/agents/${opAgent.id}/api-keys`,
      "POST",
      {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        instanceOperator: true,
      },
      withCookie(ownerCookie),
    );
    const { token } = (await minted.json()) as { token: string };
    const args = {
      userId: id.toString(),
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    };
    const first = await toolData(
      token,
      "operator_pending_account_reject",
      args,
    );
    const replay = await toolData(
      token,
      "operator_pending_account_reject",
      args,
    );
    expect(replay).toEqual(first);
    expect(await prisma.user.count({ where: { email: INVITED } })).toBe(0);
  });

  // NOTE: fazer-ai/projects#1701. The refusal names the ways to prove the address that this install has.
  test("the refused promotion names the sign-in by a code only where it is on", async () => {
    const admin = await createHuman({
      email: "operadora@example.com",
      handle: "operadora",
      role: "ADMIN",
      orgRole: "owner",
    });
    const invited = await createHuman({ email: INVITED, handle: "convidada" });
    await prisma.user.update({
      where: { id: invited.id },
      data: { passwordUnproven: true },
    });
    const headers = withCookie(await cookieOf(admin));
    const before = config.emailCodeLoginEnabled;
    try {
      for (const on of [true, false]) {
        config.emailCodeLoginEnabled = on;
        const refused = await json(
          `/api/admin/users/${invited.id}/role`,
          "PATCH",
          { role: "ADMIN" },
          headers,
        );
        expect(refused.status).toBe(409);
        const { error } = (await refused.json()) as { error: string };
        expect(error).toContain("reset the password");
        expect(error.includes("a code by email")).toBe(on);
      }
    } finally {
      config.emailCodeLoginEnabled = before;
    }
  });
});
