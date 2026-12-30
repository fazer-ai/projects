import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Elysia } from "elysia";
import api from "@/api";
import { hashPassword } from "@/api/features/auth/auth.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import { PASSKEY_OFFER } from "@/api/features/passkeys/offer";
import { authPlugin, COOKIE_NAME, type SignInMethod } from "@/api/lib/auth";
import { totpAt, totpStep } from "@/api/lib/totp";
import config from "@/config";
import { fakeAuthenticator } from "@/tests/utils/fake-authenticator";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { withPublishedBody } from "@/tests/utils/published-bodies";

const PASSWORD = "offer-password-123";

const authenticator = () => {
  const url = new URL(config.publicUrl);
  return fakeAuthenticator({ rpId: url.hostname, origin: url.origin });
};
type Authenticator = Awaited<ReturnType<typeof authenticator>>;

async function call(
  cookie: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  // NOTE: Bun's native Response, as in passkeys.test.ts: happy-dom's strips
  // Set-Cookie, and these tests are about the session a login issues.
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

type RegistrationOptions = {
  challengeId: string;
  options: {
    challenge: string;
    user?: { id: string };
    authenticatorSelection?: { userVerification?: string };
  };
};

async function passwordLogin(email: string) {
  const r = await call(null, "POST", "/auth/login", {
    email,
    password: PASSWORD,
  });
  expect(r.status).toBe(200);
  return r.session as string;
}

async function registerWith(
  session: string,
  key: Authenticator,
  body: Record<string, unknown> = {},
  presence: { userPresent?: boolean; userVerified?: boolean } = {},
) {
  const o = await call(
    session,
    "POST",
    "/auth/passkeys/register/options",
    body,
  );
  if (o.status !== 200) return o;
  const { challengeId, options } = o.json as unknown as RegistrationOptions;
  return call(session, "POST", "/auth/passkeys/register", {
    challengeId,
    response: await key.register(options.challenge, options.user?.id, presence),
  });
}

async function offerAnswer(session: string) {
  const r = await call(session, "GET", "/auth/passkeys/offer");
  expect(r.status).toBe(200);
  return r.json as { offer: boolean; expiresAt: string | null };
}

async function offered(session: string) {
  return (await offerAnswer(session)).offer;
}

// NOTE: a session as the Google route issues it, without a Google token to
// verify: the method is what the window reads.
async function sessionVia(
  user: { id: bigint; email: string },
  method: SignInMethod | undefined,
) {
  const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  const minter = new Elysia()
    .use(authPlugin)
    .post("/mint", ({ setAuthCookie }) =>
      setAuthCookie(
        {
          id: row.id,
          email: row.email,
          role: row.role,
        },
        row.passwordHash,
        method,
      ),
    );
  const token = await (
    await minter.handle(
      new BunRequest("http://localhost/mint", { method: "POST" }),
    )
  ).text();
  return `${COOKIE_NAME}=${token}`;
}

// NOTE: the app clock is moved from here, but a passkey sign-in records its
// challenge against the DATABASE clock (#299), so T0 is the real now, rounded
// to the second, rather than a fixed date that would be past every expiry.
const T0 = new Date(Math.floor(Date.now() / 1000) * 1000);
const later = (ms: number) => new Date(T0.getTime() + ms);

describeIntegration("passkey offer after a password sign-in", () => {
  let ana: { id: bigint; email: string };

  beforeEach(async () => {
    completeSetup();
    setSystemTime(T0);
    const row = await prisma.user.create({
      data: {
        email: "ana@example.com",
        handle: "ana",
        passwordHash: await hashPassword(PASSWORD),
      },
    });
    ana = { id: row.id, email: row.email as string };
  });

  afterEach(() => {
    setSystemTime();
  });

  test("right after a password login, registering skips the password, and only inside the window", async () => {
    const session = await passwordLogin(ana.email);
    expect((await registerWith(session, await authenticator())).status).toBe(
      200,
    );

    setSystemTime(later(PASSKEY_OFFER.freshSignInMs + 15_000));
    const stale = await call(
      session,
      "POST",
      "/auth/passkeys/register/options",
      {},
    );
    expect(stale.status).toBe(400);
    expect((await call(session, "GET", "/auth/me")).json.user).not.toBeNull();
    const withPassword = await call(
      session,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    expect(withPassword.status).toBe(200);
  });

  // NOTE: #301 asks for the code when a password proves a passkey
  // registration on an account with two-step verification. A session issued
  // by the code step already passed it, so inside the window neither the
  // password nor the code is asked again; outside it both are.
  test("on an account with two-step verification, a fresh sign-in through the code skips both the password and the code", async () => {
    const first = await passwordLogin(ana.email);
    const start = await call(first, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    expect(start.status).toBe(200);
    const secret = start.json.secret as string;
    expect(
      (
        await call(first, "POST", "/auth/2fa/enroll/confirm", {
          code: totpAt(secret, totpStep(new Date()) - 1),
        })
      ).status,
    ).toBe(200);

    setSystemTime(later(PASSKEY_OFFER.freshSignInMs * 2));
    const pending = await call(null, "POST", "/auth/login", {
      email: ana.email,
      password: PASSWORD,
    });
    expect(pending.json.twoFactorRequired).toBe(true);
    const signedIn = await call(null, "POST", "/auth/login/2fa", {
      token: pending.json.twoFactorToken,
      code: totpAt(secret, totpStep(new Date())),
    });
    expect(signedIn.status).toBe(200);
    const session = signedIn.session as string;
    expect(await offered(session)).toBe(true);
    expect((await registerWith(session, await authenticator())).status).toBe(
      200,
    );

    await prisma.passkey.deleteMany({});
    setSystemTime(later(PASSKEY_OFFER.freshSignInMs * 4));
    const stale = await call(
      session,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    expect(stale.status).toBe(400);
  });

  // NOTE: fazer-ai/projects#633. Bunfire pins here that a password change from Settings, which
  // re-signs the cookie, opens no window; projects changes a password only through the reset by
  // code, which signs nobody in. What stays is the token that names no method (one issued before
  // the claim existed, or by a path that proved nothing): it is never a recent sign-in.
  test("a session that names no sign-in method does not open the recent sign-in window", async () => {
    const unnamed = await sessionVia(ana, undefined);
    expect(
      (await call(unnamed, "POST", "/auth/passkeys/register/options", {}))
        .status,
    ).toBe(400);
  });

  test("a password-only sign-in stops counting once two-step verification is turned on", async () => {
    const session = await passwordLogin(ana.email);
    const start = await call(session, "POST", "/auth/2fa/enroll", {
      password: PASSWORD,
    });
    const secret = start.json.secret as string;
    expect(
      (
        await call(session, "POST", "/auth/2fa/enroll/confirm", {
          code: totpAt(secret, totpStep(new Date()) - 1),
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(session, "POST", "/auth/passkeys/register/options", {}))
        .status,
    ).toBe(400);
    expect(await offered(session)).toBe(false);
  });

  // NOTE: a passkey proves the person has the device, not that they know the
  // account's credential, so it does not open the window: a stolen unlocked
  // device would otherwise plant a second passkey with no password.
  test("a session a passkey opened does not skip the password", async () => {
    const key = await authenticator();
    const first = await passwordLogin(ana.email);
    expect((await registerWith(first, key)).status).toBe(200);

    const o = await call(null, "POST", "/auth/passkeys/login/options");
    const { challengeId, options } = o.json as unknown as RegistrationOptions;
    const login = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response: await key.login(options.challenge),
    });
    expect(login.status).toBe(200);
    const viaPasskey = login.session as string;
    const r = await call(
      viaPasskey,
      "POST",
      "/auth/passkeys/register/options",
      {},
    );
    expect(r.status).toBe(400);
  });

  test("a wrong password inside the window is still a wrong password", async () => {
    const session = await passwordLogin(ana.email);
    const r = await call(session, "POST", "/auth/passkeys/register/options", {
      password: "not-the-password",
    });
    expect(r.status).toBe(400);
  });

  test("the offer is made after a password login with no passkey, and not after a passkey login", async () => {
    const session = await passwordLogin(ana.email);
    expect(await offered(session)).toBe(true);

    const key = await authenticator();
    expect((await registerWith(session, key)).status).toBe(200);
    expect(await offered(session)).toBe(false);

    const lo = await call(null, "POST", "/auth/passkeys/login/options");
    const { challengeId, options } = lo.json as unknown as RegistrationOptions;
    const viaPasskey = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response: await key.login(options.challenge),
    });
    expect(viaPasskey.status).toBe(200);
    // NOTE: with the passkey gone, only the sign-in method is left to refuse.
    await prisma.passkey.deleteMany({});
    expect(await offered(viaPasskey.session as string)).toBe(false);
  });

  // NOTE: a fresh Google sign-in skips the password when registering, but the
  // nudge is for password users only.
  test("a fresh Google sign-in skips the password but is not offered a passkey", async () => {
    const viaGoogle = await sessionVia(ana, "google");
    expect(await offered(viaGoogle)).toBe(false);
    expect((await registerWith(viaGoogle, await authenticator())).status).toBe(
      200,
    );
  });

  test("the offer is only made inside the window after the login, and says when it closes", async () => {
    const session = await passwordLogin(ana.email);
    expect((await offerAnswer(session)).expiresAt).toBe(
      later(PASSKEY_OFFER.freshSignInMs).toISOString(),
    );
    setSystemTime(later(PASSKEY_OFFER.freshSignInMs + 1));
    expect(await offered(session)).toBe(false);
  });

  test("'not now' is recorded on the account: hidden for the cooldown, then back, and gone after the last allowed dismissal", async () => {
    const session = await passwordLogin(ana.email);
    expect(
      (await call(session, "POST", "/auth/passkeys/offer/dismiss")).status,
    ).toBe(200);
    // NOTE: a retry after a lost response, or a second tab, inside the
    // cooldown does not spend another of the allowed refusals.
    setSystemTime(later(60_000));
    expect(
      (await call(session, "POST", "/auth/passkeys/offer/dismiss")).status,
    ).toBe(200);
    setSystemTime(T0);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(row.passkeyPromptDismissCount).toBe(1);
    expect(row.passkeyPromptDismissedAt?.getTime()).toBe(T0.getTime());

    // NOTE: a new browser is a new session; the refusal still holds.
    setSystemTime(later(PASSKEY_OFFER.cooldownMs - 60_000));
    expect(await offered(await passwordLogin(ana.email))).toBe(false);

    setSystemTime(later(PASSKEY_OFFER.cooldownMs + 1));
    expect(await offered(await passwordLogin(ana.email))).toBe(true);

    await prisma.user.update({
      where: { id: ana.id },
      data: {
        passkeyPromptDismissCount: PASSKEY_OFFER.maxDismissals,
        passkeyPromptDismissedAt: new Date(0),
      },
    });
    expect(await offered(await passwordLogin(ana.email))).toBe(false);
  });

  test("dismissing needs a session", async () => {
    expect(
      (await call(null, "POST", "/auth/passkeys/offer/dismiss")).status,
    ).toBe(401);
    expect((await call(null, "GET", "/auth/passkeys/offer")).status).toBe(401);
  });

  // NOTE: Chrome's conditional create makes the passkey with no prompt, so
  // the authenticator reports neither presence nor verification. Only a
  // challenge asked for as conditional may skip them; every sign-in still
  // requires verification.
  test("a conditional registration accepts no presence or verification; an ordinary one still requires both", async () => {
    const session = await passwordLogin(ana.email);
    const silent = { userPresent: false, userVerified: false };

    const ordinary = await registerWith(
      session,
      await authenticator(),
      {},
      silent,
    );
    expect(ordinary.status).toBe(400);

    const o = await call(session, "POST", "/auth/passkeys/register/options", {
      conditional: true,
    });
    expect(o.status).toBe(200);
    expect(
      (o.json as unknown as RegistrationOptions).options.authenticatorSelection
        ?.userVerification,
    ).toBe("preferred");
    const conditional = await registerWith(
      session,
      await authenticator(),
      { conditional: true },
      silent,
    );
    expect(conditional.status).toBe(200);
    expect(await prisma.passkey.count({ where: { userId: ana.id } })).toBe(1);
  });
});
