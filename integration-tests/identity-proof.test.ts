import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  createGoogleUser,
  hashPassword,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import { PASSWORD_FAILURES_PER_HOUR } from "@/api/features/auth/password-budget.service";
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
import { type FakeGoogle, startFakeGoogle } from "./helpers/google";
import { dropOtherOrganizations } from "./helpers/organizations";
import { api, json, sessionCookieFor, withCookie } from "./helpers/principals";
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
  const step = totpStep(new Date());
  const { recoveryCodes } = await okJson<{ recoveryCodes: string[] }>(
    await json(
      "/api/auth/2fa/enroll/confirm",
      "POST",
      { code: totpAt(secret, step - 1) },
      headers,
    ),
  );
  return { secret, step, recoveryCodes };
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
    await api(ACCOUNT, { method: "DELETE", headers });
    expect(await answer(await account({ passkey }))).toEqual([
      400,
      "identity_wrong_passkey",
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
      okJson<Record<string, boolean>>(
        await api("/api/auth/identity-proof", { headers: h }),
      );
    expect(await options(headers)).toEqual({
      recentSignIn: false,
      password: true,
      twoFactor: false,
      google: true,
      passkey: false,
    });
    await passkeyOf(ana);
    await turnTwoFactorOn(headers);
    expect(await options(await headersOf(ana, "password+code"))).toMatchObject({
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
});
