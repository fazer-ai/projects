import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { authController } from "@/api/features/auth/auth.controller";
import {
  GoogleRegistrationDisabledError,
  upsertGoogleUser,
} from "@/api/features/auth/google.service";
import {
  completeSetup,
  initSetupState,
  isSetupRequired,
} from "@/api/features/auth/setup.service";
import logger from "@/api/lib/logger";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withPublishedBody } from "@/tests/utils/published-bodies";

const post = (path: string, body: unknown) =>
  withPublishedBody(
    "POST",
    `http://localhost${path}`,
    new Elysia().use(authController).handle(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    ),
  );

// NOTE: The unit suite proves the branching against a mocked Prisma. What it cannot prove is that
// the whole path (service, transaction, Prisma schema, migrated tables) actually lines up, because
// every persisted value there is a value the test itself handed back. The Google bootstrap goes
// through the Google service, since the ID token is verified against Google's JWKS and is the one
// thing this suite cannot mint; the password bootstrap (fazer-ai/projects#1021) goes through the route.
describeIntegration("auth against a real database", () => {
  const originalSetupTokenRequired = config.setupTokenRequired;
  const originalSignupEnabled = config.signupEnabled;

  beforeAll(() => {
    config.setupTokenRequired = false;
    config.signupEnabled = false;
  });

  afterAll(() => {
    config.setupTokenRequired = originalSetupTokenRequired;
    config.signupEnabled = originalSignupEnabled;
    completeSetup();
  });

  test("first-run setup through Google persists an admin with no password and closes the setup window", async () => {
    await initSetupState();
    expect(isSetupRequired()).toBe(true);

    const admin = await upsertGoogleUser({
      sub: "google-operator",
      email: "Operator@Example.com",
      emailVerified: true,
      name: "Operator",
    });

    expect(admin.role).toBe("ADMIN");
    expect(isSetupRequired()).toBe(false);
    // NOTE: fazer-ai/projects#1271. The setup also creates the admin's default agent, which has no email,
    // so the row is read by kind: with no filter the first tuple of the heap answers, and that is the
    // agent whenever the admin's row sits after it.
    const stored = await prisma.user.findFirstOrThrow({
      where: { kind: "HUMAN" },
    });
    // NOTE: The service lowercases on write; asserting it here is what proves
    // the value survived the round trip rather than being echoed by a mock.
    expect(stored.email).toBe("operator@example.com");
    expect(stored.googleId).toBe("google-operator");
    expect(stored.passwordHash).toBeNull();
  });

  test("once the admin exists, a second Google identity gets no account while signup is closed", async () => {
    await initSetupState();
    await upsertGoogleUser({
      sub: "google-operator",
      email: "operator@example.com",
      emailVerified: true,
      name: null,
    });

    const refused = await upsertGoogleUser({
      sub: "google-usurper",
      email: "usurper@example.com",
      emailVerified: true,
      name: null,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(GoogleRegistrationDisabledError);
    // NOTE: the operator and their default agent, nothing for the usurper.
    expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);
    expect(await prisma.user.count({ where: { kind: "AGENT" } })).toBe(1);
  });

  // NOTE: fazer-ai/projects#1021. The first administrator can also arrive with an email and a password,
  // gated like the Google bootstrap (the setup token, the empty table, the advisory lock), and that
  // password is what signs them in afterwards with no mail provider. A sign-up while the setup is
  // pending creates nothing (fazer-ai/projects#1032: with or without a code, it is a 403 until then).
  test("first-run setup by password persists an admin, closes the window, and the password logs in", async () => {
    await initSetupState();
    config.signupEnabled = true;
    try {
      const signup = await post("/auth/signup", {
        email: "member@example.com",
        password: "password123",
      });
      expect(signup.status).toBe(403);
      expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(0);

      const setup = await post("/auth/setup", {
        email: "Admin@Example.com",
        password: "password123",
      });
      expect(setup.status).toBe(200);
      const body = (await setup.json()) as { user: { role: string } };
      expect(body.user.role).toBe("ADMIN");
      expect(isSetupRequired()).toBe(false);

      const stored = await prisma.user.findFirstOrThrow({
        where: { kind: "HUMAN" },
      });
      expect(stored.email).toBe("admin@example.com");
      expect(stored.googleId).toBeNull();
      expect(stored.passwordHash).not.toBeNull();
      expect(stored.passwordHash).not.toBe("password123");
      expect(stored.role).toBe("ADMIN");

      const login = await post("/auth/login", {
        email: "admin@example.com",
        password: "password123",
      });
      expect(login.status).toBe(200);
      const wrong = await post("/auth/login", {
        email: "admin@example.com",
        password: "password124",
      });
      expect(wrong.status).toBe(401);

      // NOTE: the window is closed: a second setup creates nothing, whoever sends it.
      const second = await post("/auth/setup", {
        email: "usurper@example.com",
        password: "password123",
      });
      expect(second.status).toBe(403);
      expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);
    } finally {
      config.signupEnabled = false;
    }
  });

  test("with the setup token required, only the token from the boot log creates the admin", async () => {
    config.setupTokenRequired = true;
    const info = spyOn(logger, "info");
    try {
      await initSetupState();
      const line = info.mock.calls
        .map((call) => String(call[0]))
        .find((message) => message.includes("setup?token="));
      const token = line?.split("setup?token=")[1] ?? "";
      expect(token.length).toBeGreaterThan(20);

      const missing = await post("/auth/setup", {
        email: "admin@example.com",
        password: "password123",
      });
      const wrong = await post("/auth/setup", {
        email: "admin@example.com",
        password: "password123",
        setupToken: `${token}x`,
      });
      expect([missing.status, wrong.status]).toEqual([401, 401]);
      expect(await prisma.user.count()).toBe(0);

      const short = await post("/auth/setup", {
        email: "admin@example.com",
        password: "short",
        setupToken: token,
      });
      expect(short.status).toBe(422);
      expect(await prisma.user.count()).toBe(0);

      const setup = await post("/auth/setup", {
        email: "admin@example.com",
        password: "password123",
        setupToken: token,
      });
      expect(setup.status).toBe(200);
      expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);

      // NOTE: the token is spent with the window: the same token again creates nothing.
      const again = await post("/auth/setup", {
        email: "other@example.com",
        password: "password123",
        setupToken: token,
      });
      expect(again.status).toBe(403);
      expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);
    } finally {
      info.mockRestore();
      config.setupTokenRequired = false;
    }
  });
});
