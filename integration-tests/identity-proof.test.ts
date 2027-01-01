import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  createGoogleUser,
  hashPassword,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import { PASSWORD_FAILURES_PER_HOUR } from "@/api/features/auth/password-budget.service";
import { issueAccessToken } from "@/api/features/mcp/oauth/tokens";
import {
  loginOptions,
  registerPasskey,
  registrationOptions,
} from "@/api/features/passkeys/passkeys.service";
import type { SignInMethod } from "@/api/lib/auth";
import { requestHashOf } from "@/api/lib/idempotency";
import { passwordFingerprint } from "@/api/lib/password-fingerprint";
import { totpAt, totpStep } from "@/api/lib/totp";
import config from "@/config";
import { fakeAuthenticator } from "@/tests/utils/fake-authenticator";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withClockStopped } from "./helpers/clock";
import { type FakeGoogle, startFakeGoogle } from "./helpers/google";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  api,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { okJson, resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#1216 (docs/deletion.md, "Who asks proves who they are"). A browser session
// schedules the deletion of an organization or of the person's account only with a proof of who asks.

const PASSWORD = "old-password-123";
const ACCOUNT = "/api/v1/me/deletion";
const ORGANIZATION = "/api/v1/organization/deletion";
const original = {
  organizationsMode: config.organizationsMode,
  passwordLoginEnabled: config.passwordLoginEnabled,
  googleClientId: config.googleClientId,
  googleOAuthEnabled: config.googleOAuthEnabled,
};

type Person = Awaited<ReturnType<typeof signUp>>;

async function signUp(handle: string, { password = true } = {}) {
  const created = await createGoogleUser({
    googleId: `google-${handle}`,
    email: `${handle}@example.com`,
    name: handle,
  });
  if (password)
    await updatePasswordHash(created.id, null, await hashPassword(PASSWORD));
  const { orgId } = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: created.id },
  });
  await prisma.organization.update({
    where: { id: orgId },
    data: { slug: `org-${handle}` },
  });
  return { ...created, orgId, slug: `org-${handle}` };
}

async function headersOf(person: Person, method?: SignInMethod) {
  const { id, email, name, role, googleId } = person;
  const cookie = await sessionCookieFor(
    { id, email, name, role, googleId },
    method,
  );
  return withCookie(cookie, {
    "X-Organization": person.slug,
    "X-Organization-Id": `${person.slug}:`,
  });
}

async function answer(response: Response) {
  const body = (await response.json()) as { code?: string };
  return [response.status, body.code];
}

const openRequests = () =>
  prisma.deletionRequest.count({ where: { canceledAt: null } });

async function passkeyOf(person: Person) {
  const url = new URL(config.publicUrl);
  const key = await fakeAuthenticator({
    rpId: url.hostname,
    origin: url.origin,
  });
  const { challengeId, options } = await registrationOptions(person, {
    twoFactorEnabledAt: null,
  });
  const row = await prisma.user.findUniqueOrThrow({ where: { id: person.id } });
  await registerPasskey(
    person.id,
    passwordFingerprint(row.passwordHash),
    challengeId,
    await key.register(options.challenge, options.user.id),
    undefined,
    { browser: null, os: null },
  );
  return async () => {
    const login = await loginOptions();
    return {
      challengeId: login.challengeId,
      response: await key.login(login.options.challenge),
    };
  };
}

async function turnTwoFactorOn(headers: Record<string, string>) {
  const { secret } = await okJson<{ secret: string }>(
    await json("/api/auth/2fa/enroll", "POST", { password: PASSWORD }, headers),
  );
  return withClockStopped(async (now) => {
    const step = totpStep(now);
    const { recoveryCodes } = await okJson<{ recoveryCodes: string[] }>(
      await json(
        "/api/auth/2fa/enroll/confirm",
        "POST",
        { code: totpAt(secret, step - 1) },
        headers,
      ),
    );
    return { secret, step, recoveryCodes };
  });
}

describeIntegration("the proof a scheduled deletion asks for", () => {
  let google: FakeGoogle;
  let ana: Person;
  let headers: Record<string, string>;
  const originalGoogle = { ...config.google };

  beforeAll(async () => {
    google = await startFakeGoogle();
  });
  afterAll(async () => {
    google.stop();
    await dropOtherOrganizations();
    Object.assign(config, original);
    Object.assign(config.google, originalGoogle);
  });
  beforeEach(async () => {
    await dropOtherOrganizations();
    await resetTaskFixtures();
    Object.assign(config, original, {
      organizationsMode: "multi",
      googleClientId: "test-client-id",
      googleOAuthEnabled: true,
    });
    ana = await signUp("ana");
    headers = await headersOf(ana);
  });

  const account = (proof?: unknown, extra: Record<string, string> = {}) =>
    json(ACCOUNT, "POST", { confirm: "ana", proof }, { ...headers, ...extra });

  test("the session alone schedules nothing, of the organization or of the account", async () => {
    for (const send of [
      () => json(ORGANIZATION, "POST", { confirm: ana.slug }, headers),
      () => account(),
      () => account({}),
      () => account({ code: "123456" }),
    ])
      expect(await answer(await send())).toEqual([403, "identity_required"]);
    expect(await openRequests()).toBe(0);
  });

  test("the current password schedules each; a wrong one schedules nothing and keeps the session", async () => {
    expect(await answer(await account({ password: "nope" }))).toEqual([
      400,
      "identity_wrong_password",
    ]);
    expect(await openRequests()).toBe(0);
    expect(
      (
        await json(
          ORGANIZATION,
          "POST",
          { confirm: ana.slug, proof: { password: PASSWORD } },
          headers,
        )
      ).status,
    ).toBe(201);
    expect((await account({ password: PASSWORD })).status).toBe(201);
  });

  test("with two-step verification the password needs a code too", async () => {
    const { secret, step } = await turnTwoFactorOn(headers);
    for (const code of [undefined, "000000"])
      expect(await answer(await account({ password: PASSWORD, code }))).toEqual(
        [400, "identity_wrong_code"],
      );
    expect(await openRequests()).toBe(0);
    expect(
      (await account({ password: PASSWORD, code: totpAt(secret, step) }))
        .status,
    ).toBe(201);
  });

  test("a deletion refused for another reason says so and spends no recovery code", async () => {
    const { recoveryCodes } = await turnTwoFactorOn(headers);
    const proof = { password: PASSWORD, code: recoveryCodes[0] };
    expect(
      await answer(
        await json(ACCOUNT, "POST", { confirm: "outra", proof }, headers),
      ),
    ).toEqual([422, "confirmation_mismatch"]);
    expect((await account(proof)).status).toBe(201);
    // NOTE: spent by the schedule, so it proves nothing a second time.
    await api(ACCOUNT, { method: "DELETE", headers });
    expect(await answer(await account(proof))).toEqual([
      400,
      "identity_wrong_code",
    ]);
  });

  test("Google proves it only as the identity linked to the account", async () => {
    Object.assign(config.google, { jwksUrl: `${google.url}/jwks` });
    const as = (sub: string) =>
      google.idToken({ sub, email: "ana@example.com" });
    expect(
      await answer(await account({ googleCredential: await as("other") })),
    ).toEqual([400, "identity_wrong_google"]);
    expect(await openRequests()).toBe(0);
    expect(
      (await account({ googleCredential: await as("google-ana") })).status,
    ).toBe(201);
  });

  test("a passkey proves it only for its own account, and its challenge once", async () => {
    const bia = await signUp("bia");
    const [hers, other] = [await passkeyOf(ana), await passkeyOf(bia)];
    expect(await answer(await account({ passkey: await other() }))).toEqual([
      400,
      "identity_wrong_passkey",
    ]);
    // NOTE: the right password next to a passkey of someone else does not save it.
    expect(
      await answer(
        await account({ passkey: await other(), password: PASSWORD }),
      ),
    ).toEqual([400, "identity_wrong_passkey"]);
    expect(await openRequests()).toBe(0);
    const passkey = await hers();
    expect((await account({ passkey })).status).toBe(201);
    // NOTE: fazer-ai/projects#1615. The passkey is right, its challenge is spent.
    await api(ACCOUNT, { method: "DELETE", headers });
    expect(await answer(await account({ passkey }))).toEqual([
      400,
      "identity_passkey_expired",
    ]);
  });

  test("a sign-in of the last minutes is enough, but not with a passkey nor around a wrong password", async () => {
    headers = await headersOf(ana, "passkey");
    expect(await answer(await account())).toEqual([403, "identity_required"]);
    headers = await headersOf(ana, "password");
    expect(await answer(await account({ password: "nope" }))).toEqual([
      400,
      "identity_wrong_password",
    ]);
    expect((await account()).status).toBe(201);
  });

  test("wrong passwords here spend the login's budget, past which the right one is refused", async () => {
    await prisma.passwordFailure.deleteMany({});
    for (let i = 0; i < PASSWORD_FAILURES_PER_HOUR; i++)
      expect((await account({ password: `nope-${i}` })).status).toBe(400);
    const refused = await account({ password: PASSWORD });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await answer(refused)).toEqual([429, "identity_password_limited"]);
    expect(
      (
        await json("/api/auth/login", "POST", {
          email: "ana@example.com",
          password: PASSWORD,
        })
      ).status,
    ).toBe(429);
    expect(await openRequests()).toBe(0);
  });

  test("with password sign-in off, a password proves nothing", async () => {
    config.passwordLoginEnabled = false;
    expect(await answer(await account({ password: PASSWORD }))).toEqual([
      403,
      "identity_password_off",
    ]);
  });

  test("a retry of an accepted request replays it unasked, and no secret is kept", async () => {
    const key = { "idempotency-key": "same" };
    const first = await okJson<{ deletion: { id: string } }>(
      await account({ password: PASSWORD }, key),
      201,
    );
    const again = await account(undefined, key);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await again.json()).toEqual(first);
    const { requestHash } = await prisma.idempotencyKey.findFirstOrThrow({
      where: { key: "same" },
    });
    expect(requestHash).toBe(
      requestHashOf("POST", ACCOUNT, { confirm: "ana" }),
    );
  });

  test("the options name the ways this account has", async () => {
    const options = async (h: Record<string, string>) =>
      okJson<Record<string, boolean | number>>(
        await api("/api/auth/identity-proof", { headers: h }),
      );
    expect(await options(headers)).toEqual({
      recentSignIn: false,
      recentSignInSeconds: 0,
      password: true,
      twoFactor: false,
      google: true,
      passkey: false,
    });
    await passkeyOf(ana);
    await turnTwoFactorOn(headers);
    // NOTE: a passkey sign-in never counts, and a password alone does not once two-step verification is on.
    for (const method of ["passkey", "password"] as const)
      expect(await options(await headersOf(ana, method))).toMatchObject({
        recentSignIn: false,
        recentSignInSeconds: 0,
      });
    const fresh = await options(await headersOf(ana, "password+code"));
    expect(Number(fresh.recentSignInSeconds)).toBeGreaterThan(240);
    expect(Number(fresh.recentSignInSeconds)).toBeLessThanOrEqual(300);
    expect(fresh).toMatchObject({
      recentSignIn: true,
      twoFactor: true,
      passkey: true,
    });
    config.passwordLoginEnabled = false;
    expect(await options(headers)).toMatchObject({
      password: false,
      twoFactor: false,
    });
    expect((await api("/api/auth/identity-proof")).status).toBe(401);
  });

  // NOTE: fazer-ai/projects#1615. Creating a credential takes only an open session, so one that could
  // schedule would go around the proof above.
  test("an API key and an OAuth token schedule neither, are sent to the page, and still read and cancel", async () => {
    const agents = await okJson<{
      data: Array<{ id: string; isDefault: boolean }>;
    }>(await api("/api/v1/agents", { headers }));
    const agentId = agents.data.find((a) => a.isDefault)?.id as string;
    const mint = async (scopes: string[]) => {
      const { token } = await okJson<{ token: string }>(
        await json(
          `/api/v1/agents/${agentId}/api-keys`,
          "POST",
          {
            name: scopes.join("-"),
            scopes,
            expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
          },
          headers,
        ),
        201,
      );
      return token;
    };
    // NOTE: the reset of the fixtures keeps the clients, so one of an earlier run would collide.
    await prisma.mcpOAuthClient.deleteMany({ where: { clientId: "exclusao" } });
    const client = await prisma.mcpOAuthClient.create({
      data: {
        clientId: "exclusao",
        name: "exclusao",
        redirectUris: ["http://localhost:1/cb"],
      },
    });
    const { token: oauth } = await issueAccessToken(prisma, {
      clientId: client.clientId,
      agentId: BigInt(agentId),
      orgId: ana.orgId,
      scopes: ["read", "write", "admin"],
      resource: "REST",
      notAfter: new Date(Date.now() + 60 * 60_000),
    });
    const origin = config.publicUrl.replace(/\/$/, "");
    const pages = {
      [ACCOUNT]: `${origin}/settings/profile`,
      [ORGANIZATION]: `${origin}/org-ana/settings/organization`,
    };
    const full = await mint(["read", "write", "admin"]);
    for (const token of [full, await mint(["read"]), oauth]) {
      const bearer = withBearer(token);
      for (const [path, url] of Object.entries(pages)) {
        const confirm = path === ACCOUNT ? "ana" : "org-ana";
        const refused = await json(
          path,
          "POST",
          { confirm, proof: { password: PASSWORD } },
          { ...bearer, "Idempotency-Key": "de-novo" },
        );
        expect(refused.status).toBe(403);
        expect(await refused.json()).toEqual({
          error: expect.stringContaining("only in the app"),
          code: "deletion_web_only",
          url,
        });
        expect(
          await okJson(await api(path, { headers: bearer })),
        ).toMatchObject({ deletion: null, scheduleUrl: url });
      }
    }
    expect(await openRequests()).toBe(0);
    const proof = { password: PASSWORD };
    expect((await account(proof)).status).toBe(201);
    expect(
      (await json(ORGANIZATION, "POST", { confirm: "org-ana", proof }, headers))
        .status,
    ).toBe(201);
    for (const path of [ACCOUNT, ORGANIZATION])
      expect(
        (await api(path, { method: "DELETE", headers: withBearer(full) }))
          .status,
      ).toBe(204);
    expect(await openRequests()).toBe(0);
  });
});
