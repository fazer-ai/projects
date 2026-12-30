import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import api from "@/api";
import { hashPassword } from "@/api/features/auth/auth.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import { authPlugin, COOKIE_NAME } from "@/api/lib/auth";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { withPublishedBody } from "@/tests/utils/published-bodies";

const PASSWORD = "stored-password-123";
const EMAIL = "person@example.com";

async function sessionFor(
  user: { id: bigint; passwordHash: string | null },
  method?: "password",
) {
  const minter = new Elysia()
    .use(authPlugin)
    .post("/mint", ({ setAuthCookie }) =>
      setAuthCookie(
        { id: user.id, email: "", role: "USER" },
        user.passwordHash,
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
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

// NOTE: fazer-ai/projects#1032, the template's #331 (docs/auth.md). With PASSWORD_LOGIN_ENABLED=false (the
// internal instance: Google only) every route that takes a password, or only serves the password
// sign-in, answers 403 before reading anything, /auth/me says so, and the stored password is kept.
describeIntegration("PASSWORD_LOGIN_ENABLED=false", () => {
  const original = {
    passwordLoginEnabled: config.passwordLoginEnabled,
    signupEnabled: config.signupEnabled,
    setupTokenRequired: config.setupTokenRequired,
  };
  let person: { id: bigint; passwordHash: string | null };
  let cookie: string;

  beforeEach(async () => {
    config.signupEnabled = true;
    config.setupTokenRequired = false;
    person = await prisma.user.create({
      data: {
        email: EMAIL,
        handle: "person",
        passwordHash: await hashPassword(PASSWORD),
      },
      select: { id: true, passwordHash: true },
    });
    completeSetup();
    cookie = await sessionFor(person);
    config.passwordLoginEnabled = false;
  });

  afterEach(() => {
    Object.assign(config, original);
  });

  test("/auth/me says the password is off, and folds it into sign-up and reset", async () => {
    const me = await call(null, "GET", "/auth/me");
    expect(me.json.passwordLoginEnabled).toBe(false);
    expect(me.json.passwordSignupEnabled).toBe(false);
    expect(me.json.passwordResetEnabled).toBe(false);
  });

  test("every password route answers 403 with the message, and nothing is written", async () => {
    const routes: Array<[string, unknown]> = [
      ["/auth/login", { email: EMAIL, password: PASSWORD }],
      [
        "/auth/setup",
        { email: "first@example.com", password: "first-password-1" },
      ],
      ["/auth/signup/start", { email: "new@example.com" }],
      [
        "/auth/signup",
        { email: "new@example.com", password: "new-password-12" },
      ],
      ["/auth/password/forgot", { email: EMAIL }],
      ["/auth/password/verify", { email: EMAIL, code: "123456" }],
      ["/auth/password/reset", { token: "x", password: "new-password-12" }],
      ["/auth/login/2fa", { token: "x", code: "123456" }],
    ];
    for (const [path, body] of routes) {
      const res = await call(null, "POST", path, body);
      expect(`${path}: ${res.status}`).toBe(`${path}: 403`);
      expect(res.json.error).toContain("Password sign-in is turned off");
    }
    expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: person.id },
      select: { passwordHash: true },
    });
    expect(row.passwordHash).toBe(person.passwordHash);
  });

  test("two-step verification and a passkey proven by password answer 403 too", async () => {
    for (const path of [
      "/auth/2fa/enroll",
      "/auth/2fa/disable",
      "/auth/2fa/recovery-codes",
    ]) {
      const res = await call(cookie, "POST", path, {
        password: PASSWORD,
        code: "123456",
      });
      expect(`${path}: ${res.status}`).toBe(`${path}: 403`);
    }
    const passkey = await call(
      cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    expect(passkey.status).toBe(403);
  });

  // NOTE: as the template's #331. A password signs in nowhere while it is off, so it is not "another way
  // in" that lets the last passkey go, and a session minted from a password before the flip does not
  // stand in as the proof for a new passkey.
  test("a stored password is not another way in, nor a recent password session a proof", async () => {
    await prisma.passkey.create({
      data: {
        id: "the-only-passkey",
        userId: person.id,
        publicKey: new Uint8Array([1, 2, 3]),
        transports: [],
        deviceType: "singleDevice",
        backedUp: false,
      },
    });
    const removed = await call(
      cookie,
      "DELETE",
      "/auth/passkeys/the-only-passkey",
    );
    expect(removed.status).toBe(409);
    expect(await prisma.passkey.count({ where: { userId: person.id } })).toBe(
      1,
    );

    const recent = await sessionFor(person, "password");
    const refused = await call(
      recent,
      "POST",
      "/auth/passkeys/register/options",
      {},
    );
    expect(refused.status).not.toBe(200);

    config.passwordLoginEnabled = true;
    const allowed = await call(
      recent,
      "POST",
      "/auth/passkeys/register/options",
      {},
    );
    expect(allowed.status).toBe(200);
  });

  // NOTE: Codex r10 on #1036. With the sign-in by mailed code on, the address is a way in of its own, so
  // the last passkey can go even with the password off and no Google.
  test("with the code sign-in on, the last passkey can be removed", async () => {
    const before = {
      emailCodeLoginEnabled: config.emailCodeLoginEnabled,
      mailEnabled: config.mail.enabled,
    };
    config.emailCodeLoginEnabled = true;
    config.mail.enabled = true;
    try {
      await prisma.passkey.create({
        data: {
          id: "the-only-passkey",
          userId: person.id,
          publicKey: new Uint8Array([1, 2, 3]),
          transports: [],
          deviceType: "singleDevice",
          backedUp: false,
        },
      });
      const removed = await call(
        cookie,
        "DELETE",
        "/auth/passkeys/the-only-passkey",
      );
      expect(removed.status).toBeLessThan(300);
      expect(await prisma.passkey.count({ where: { userId: person.id } })).toBe(
        0,
      );
    } finally {
      config.emailCodeLoginEnabled = before.emailCodeLoginEnabled;
      config.mail.enabled = before.mailEnabled;
    }
  });

  test("turned back on, the stored password signs in as before", async () => {
    config.passwordLoginEnabled = true;
    const res = await call(null, "POST", "/auth/login", {
      email: EMAIL,
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
  });
});
