import {
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { Elysia } from "elysia";
import { clearAttempts, retry } from "@/api/features/auth/attempt-watch";
import { authController } from "@/api/features/auth/auth.controller";
import { hashPassword } from "@/api/features/auth/auth.service";
import { refreshSetupState } from "@/api/features/auth/setup.service";
import { twoFactorController } from "@/api/features/auth/two-factor.controller";
import {
  type DeliveryRow,
  reasonNotToSend,
} from "@/api/features/notifications/push/push.service";
import { passkeysController } from "@/api/features/passkeys/passkeys.controller";
import {
  BURST_ATTEMPTS,
  BURST_QUIET_MS,
  FAST_ACCOUNTS,
} from "@/api/lib/attempt-window";
import { handleApiError } from "@/api/lib/error-handler";
import logger from "@/api/lib/logger";
import { clearMailOutbox } from "@/api/lib/mail";
import { runInOrganization } from "@/api/lib/org-context";
import { pendingBackground } from "@/api/lib/shutdown";
import { localeMiddleware } from "@/api/middlewares/locale";
import { strictRateLimitMiddleware } from "@/api/middlewares/rateLimit";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { toolData } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  setRole,
  api as v1,
  withCookie,
} from "./helpers/principals";
import { okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#1671, docs/auth.md, "Bursts of attempts".

const IP = "203.0.113.7";
const PASSWORD = "right-password-123";
// NOTE: only the watched controllers: the whole API mounted a second time changes the document that
// src/app.ts serves, which another file of the same process reads.
const signIn = new Elysia({ prefix: "/api" })
  .use(authController)
  .use(twoFactorController)
  .use(passkeysController);

// NOTE: with the error handler of src/app.ts and under its prefix, which are what answers a refused body.
const app = new Elysia()
  .use(localeMiddleware)
  .onError((context) => {
    const response = handleApiError({
      path: context.path,
      error: context.error,
      code: context.code,
      method: context.request.method,
    });
    if (response) context.set.status = response.status;
    return response;
  })
  .use(signIn);

const send = (
  path: string,
  body: unknown,
  ip = IP,
  target: { handle: typeof app.handle } = app,
) => {
  sent++;
  return withNativeResponse(() =>
    target.handle(
      new BunRequest(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
          "accept-language": "en",
        },
        body: JSON.stringify(body),
      }),
    ),
  );
};

// NOTE: the watch runs after the answer, which on a loaded machine may be long after. Each attempt is logged as
// it is counted, in the same turn that starts the notice.
let sent = 0;
let logged = 0;
const info = logger.info;
const countLogged = ((...args: Parameters<typeof info>) => {
  if (args[1] === "Authentication attempt") logged++;
  return info.apply(logger, args);
}) as typeof info;

async function settled() {
  while (logged < sent) await Bun.sleep(1);
  while (pendingBackground() > 0) await Bun.sleep(5);
}

const wrongLogin = (i: number, ip = IP) =>
  send(
    "/api/auth/login",
    { email: `p${i}@example.com`, password: "wrong-one" },
    ip,
  );
const each = (n: number, fn: (i: number) => Promise<Response>) =>
  Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

const notices = () =>
  prisma.notification.findMany({
    where: { kind: "auth_burst", channel: "WEB" },
    orderBy: { userId: "asc" },
  });

describeIntegration("attempts from one address", () => {
  const { trustProxy, accountVerification, signupEnabled } = config;
  const { firstMs } = retry;
  let admins: bigint[];

  afterEach(async () => {
    await settled();
    logger.info = info;
    Object.assign(config, { trustProxy, accountVerification, signupEnabled });
    retry.firstMs = firstMs;
    await dropOtherOrganizations();
  });
  beforeEach(async () => {
    config.trustProxy = true;
    sent = 0;
    logged = 0;
    logger.info = countLogged;
    clearAttempts();
    clearMailOutbox();
    const a = await createHuman({
      email: "a1@example.com",
      handle: "a1",
      role: "ADMIN",
      timezone: "America/Manaus",
    });
    const b = await createHuman({
      email: "a2@example.com",
      handle: "a2",
      role: "ADMIN",
    });
    // NOTE: an owner of an organization is not an operator of the instance.
    const user = await createHuman({
      email: "user@example.com",
      handle: "user",
      orgRole: "owner",
    });
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(PASSWORD) },
    });
    admins = [a.id, b.id];
    await refreshSetupState();
  });

  test("a burst of refused logins tells every operator once, and nobody else", async () => {
    const first = await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    const later = await each(BURST_ATTEMPTS, wrongLogin);
    await settled();

    const rows = await notices();
    expect(rows.map((row) => row.userId)).toEqual(admins);
    expect(rows[0]?.payload).toMatchObject({
      ip: IP,
      attempts: BURST_ATTEMPTS,
      kinds: { login: BURST_ATTEMPTS },
      timeZone: "America/Manaus",
    });
    expect(JSON.stringify(rows[0]?.payload)).not.toContain("example.com");
    expect([...first, ...later].map((res) => res.status)).toEqual(
      Array(2 * BURST_ATTEMPTS).fill(401),
    );
  });

  test("each operator is told where their Inbox opens, and reads it only while an operator", async () => {
    const org = await openOrganization();
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: admins[1] as bigint, role: "member" },
    });
    await prisma.user.update({
      where: { id: admins[1] },
      data: { lastOrgId: org.id },
    });
    await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    expect((await notices()).map((row) => row.orgId)).toEqual([1n, org.id]);

    const inbox = async () => {
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: admins[0] },
      });
      return okJson<{
        data: { path: string | null; authBurst: { ip: string } | null }[];
        total: number;
        unread: number;
      }>(
        await v1("/api/v1/notifications", {
          headers: withCookie(await sessionCookieFor(user)),
        }),
      );
    };
    expect(await inbox()).toMatchObject({
      data: [{ path: "/inbox?kind=auth_burst", authBurst: { ip: IP } }],
      unread: 1,
    });
    // NOTE: a key of theirs that is not the operator's reads that there is a notice, not what it says.
    const operator = await prisma.user.findUniqueOrThrow({
      where: { id: admins[0] },
    });
    const key = await createKeyByCookie(await sessionCookieFor(operator), {
      name: "comum",
      scopes: ["read"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const listed = await toolData<{ data: { authBurst: unknown }[] }>(
      key.token,
      "notifications_list",
      {},
    );
    expect(listed.data.map((row) => row.authBurst)).toEqual([null]);
    // NOTE: a push still waiting is judged again when it goes.
    const [waiting] = await notices();
    const refusal = () =>
      runInOrganization(1n, null, () =>
        reasonNotToSend({ ...waiting, actor: null } as DeliveryRow),
      );
    expect(await refusal()).toBeNull();
    await setRole(admins[0] as bigint, "USER");
    expect(await refusal()).toBe("not_an_operator");
    expect(await inbox()).toMatchObject({ data: [], total: 0, unread: 0 });
  });

  test("an operator turns it off, and only an operator has the choice", async () => {
    const [off, member] = await Promise.all(
      ["a1@example.com", "user@example.com"].map(async (email) =>
        withCookie(
          await sessionCookieFor(
            await prisma.user.findUniqueOrThrow({ where: { email } }),
          ),
        ),
      ),
    );
    const path = "/api/v1/me/notification-preferences";
    const mine = await okJson<{ channels: Record<string, unknown> }>(
      await v1(path, { headers: off }),
    );
    expect(mine.channels.auth_burst).toEqual({ web: true, push: false });
    const theirs = await okJson<{ channels: Record<string, unknown> }>(
      await v1(path, { headers: member }),
    );
    expect(theirs.channels).not.toHaveProperty("auth_burst");
    const saved = await json(
      path,
      "PATCH",
      { channels: { auth_burst: { web: false } } },
      off,
    );
    expect(saved.status).toBe(200);
    await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    expect((await notices()).map((row) => row.userId)).toEqual([
      admins[1] as bigint,
    ]);
  });

  test("one address written in several ways is one account", async () => {
    const written = ["p@example.com", "P@example.com", "p@Example.com"];
    await each(FAST_ACCOUNTS, (i) =>
      send("/api/auth/password/forgot", {
        email: written[i % written.length] ?? "P@EXAMPLE.COM",
      }),
    );
    await each(2, (i) =>
      send("/api/auth/password/forgot", {
        email: ["P@EXAMPLE.COM", "p@EXAMPLE.com"][i],
      }),
    );
    await settled();
    expect(await notices()).toEqual([]);
  });

  test("codes asked for several accounts in a row tell the admins too", async () => {
    await each(FAST_ACCOUNTS, (i) =>
      send("/api/auth/password/forgot", { email: `p${i}@example.com` }),
    );
    await settled();
    expect((await notices())[0]?.payload).toMatchObject({
      kinds: { password_reset_code: FAST_ACCOUNTS },
    });
  });

  test("another replica, or a restart, does not tell them again within the hour", async () => {
    await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    clearAttempts();
    await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    expect(await notices()).toHaveLength(admins.length);

    await prisma.notification.updateMany({
      data: { createdAt: new Date(Date.now() - BURST_QUIET_MS - 60_000) },
    });
    clearAttempts();
    await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    expect(await notices()).toHaveLength(2 * admins.length);
  });

  test("accounts asked for, which wait for an administrator, tell the admins like codes do", async () => {
    Object.assign(config, {
      accountVerification: "admin",
      signupEnabled: true,
    });
    const answers = await each(FAST_ACCOUNTS, (i) =>
      send("/api/auth/signup", {
        email: `p${i}@example.com`,
        password: PASSWORD,
      }),
    );
    expect(new Set(answers.map((res) => res.status))).toEqual(new Set([200]));
    await settled();
    expect((await notices())[0]?.payload).toMatchObject({
      kinds: { signup_code: FAST_ACCOUNTS },
    });
  });

  test("the hour counts from the notice already given, also in a process that did not give it", async () => {
    await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    await prisma.notification.updateMany({
      data: { createdAt: new Date(Date.now() - BURST_QUIET_MS + 5 * 60_000) },
    });
    clearAttempts();
    await each(BURST_ATTEMPTS, wrongLogin);
    await settled();
    expect(await notices()).toHaveLength(admins.length);
    setSystemTime(new Date(Date.now() + 6 * 60_000));
    try {
      await wrongLogin(0);
      await settled();
    } finally {
      setSystemTime();
    }
    expect(await notices()).toHaveLength(2 * admins.length);
  });

  test("requests the route's schema refuses are attempts like any other", async () => {
    const answers = await each(BURST_ATTEMPTS, (i) =>
      send("/api/auth/login", { email: `p${i}@example.com` }),
    );
    expect(new Set(answers.map((res) => res.status))).toEqual(new Set([422]));
    await settled();
    expect(await notices()).toHaveLength(admins.length);
  });

  test("an error of ours takes nobody's misses out of the count", async () => {
    await each(BURST_ATTEMPTS - 1, wrongLogin);
    await settled();
    await prisma.$executeRaw`ALTER TABLE users RENAME TO users_away`;
    const failed = await wrongLogin(0).finally(
      () => prisma.$executeRaw`ALTER TABLE users_away RENAME TO users`,
    );
    expect(failed.status).toBe(500);
    await settled();
    await wrongLogin(99);
    await settled();
    expect(await notices()).toHaveLength(admins.length);
  });

  test("the addresses of one IPv6 network are one source, and other networks are not", async () => {
    await each(BURST_ATTEMPTS, (i) => wrongLogin(i, `198.51.100.${i + 1}`));
    await settled();
    expect(await notices()).toEqual([]);
    await each(BURST_ATTEMPTS, (i) => wrongLogin(i, `2001:db8:1:2::${i + 1}`));
    await settled();
    expect((await notices()).map(({ payload }) => payload)).toEqual(
      admins.map(() => expect.objectContaining({ ip: "2001:db8:1:2::/64" })),
    );
  });

  test("a table slow to write still gets the notice, with no attempt after the burst", async () => {
    // NOTE: past the 5 s a transaction gets by default.
    await prisma.$executeRawUnsafe(
      "CREATE FUNCTION slow_notice() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(6); RETURN NEW; END $$ LANGUAGE plpgsql",
    );
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER slow_notice BEFORE INSERT ON notifications FOR EACH STATEMENT EXECUTE FUNCTION slow_notice()",
    );
    try {
      await each(BURST_ATTEMPTS, wrongLogin);
      await settled();
    } finally {
      await prisma.$executeRawUnsafe(
        "DROP TRIGGER slow_notice ON notifications",
      );
      await prisma.$executeRawUnsafe("DROP FUNCTION slow_notice()");
    }
    expect(await notices()).toHaveLength(admins.length);
  });

  test("a notice that cannot be written is tried again, with nobody coming back", async () => {
    retry.firstMs = 20;
    const failed = spyOn(logger, "error").mockImplementation(() => {});
    await prisma.$executeRawUnsafe(
      "CREATE FUNCTION no_notice() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$ LANGUAGE plpgsql",
    );
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER no_notice BEFORE INSERT ON notifications FOR EACH STATEMENT EXECUTE FUNCTION no_notice()",
    );
    try {
      await each(BURST_ATTEMPTS, wrongLogin);
      while (failed.mock.calls.length < 2) await Bun.sleep(5);
      expect(await notices()).toEqual([]);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER no_notice ON notifications");
      await prisma.$executeRawUnsafe("DROP FUNCTION no_notice()");
      failed.mockRestore();
    }
    while ((await notices()).length < admins.length) await Bun.sleep(5);
    expect(await notices()).toHaveLength(admins.length);
  });

  test.each([
    ["with another try ahead is no event", BURST_QUIET_MS - 1, []],
    ["given up for good is one", BURST_QUIET_MS, ["sign-in burst notice"]],
  ])("a notice the database was away for, %s", async (_, wait, routes) => {
    retry.firstMs = wait;
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    await prisma.$executeRawUnsafe(
      "CREATE FUNCTION no_notice() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'away' USING ERRCODE = '57P01'; END $$ LANGUAGE plpgsql",
    );
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER no_notice BEFORE INSERT ON notifications FOR EACH STATEMENT EXECUTE FUNCTION no_notice()",
    );
    try {
      const events = await eventsOf(async () => {
        await each(BURST_ATTEMPTS, wrongLogin);
        await settled();
      });
      expect(logged).toHaveBeenCalledTimes(1);
      expect(events.map((event) => event.tags?.path)).toEqual(routes);
      expect(JSON.stringify(events)).not.toContain(IP);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER no_notice ON notifications");
      await prisma.$executeRawUnsafe("DROP FUNCTION no_notice()");
      logged.mockRestore();
    }
  });

  test("a locked notifications table holds no answer, and the burst is told later", async () => {
    // NOTE: on a slow machine the notice gives the lock up before it is released, and is tried again.
    retry.firstMs = 20;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const lock = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE notifications IN ACCESS EXCLUSIVE MODE`;
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const refused = await each(BURST_ATTEMPTS, wrongLogin);
    const entered = await send("/api/auth/login", {
      email: "user@example.com",
      password: PASSWORD,
    });
    release();
    await lock;
    expect(new Set(refused.map((res) => res.status))).toEqual(new Set([401]));
    expect(entered.status).toBe(200);
    while ((await notices()).length < admins.length) await Bun.sleep(5);
    expect(await notices()).toHaveLength(admins.length);
  });

  test("an attempt the rate limit stops counts too", async () => {
    // NOTE: built with Bun's Response, which the limiter's own 429 is an instance of.
    const limiter = await withNativeResponse(async () =>
      strictRateLimitMiddleware(BURST_ATTEMPTS / 2),
    );
    const limited = new Elysia().use(limiter).use(signIn);
    const statuses: number[] = [];
    // NOTE: and so is read while Bun's Response is the global one, the hook after the answer included.
    await withNativeResponse(async () => {
      for (let i = 0; i < BURST_ATTEMPTS; i++) {
        const res = await send(
          "/api/auth/login",
          { email: `p${i}@example.com`, password: "wrong-one" },
          "198.51.100.77",
          limited,
        );
        statuses.push(res.status);
      }
      await settled();
    });
    expect(new Set(statuses)).toEqual(new Set([401, 429]));
    expect(await notices()).toHaveLength(admins.length);
  });

  test("guesses of the second step, which name no account, make a burst", async () => {
    await each(BURST_ATTEMPTS, () =>
      send("/api/auth/login/2fa", { token: "made-up-token", code: "123456" }),
    );
    await settled();
    expect(await notices()).toHaveLength(admins.length);
  });

  test("a limit reached without naming an account is no guess, as when an office signs in with Google", async () => {
    const limiter = await withNativeResponse(async () =>
      strictRateLimitMiddleware(1),
    );
    const limited = new Elysia().use(limiter).use(signIn);
    await withNativeResponse(async () => {
      for (let i = 0; i <= BURST_ATTEMPTS; i++)
        await send(
          "/api/auth/login/2fa",
          { token: "made-up-token", code: "123456" },
          "198.51.100.78",
          limited,
        );
      await settled();
      expect(await notices()).toEqual([]);
    });
  });

  test("the log says the address of each attempt, never who or with what", async () => {
    const lines: string[] = [];
    const info = spyOn(logger, "info").mockImplementation(((
      ...args: unknown[]
    ) => {
      lines.push(JSON.stringify(args));
      countLogged(...(args as Parameters<typeof countLogged>));
    }) as typeof logger.info);
    try {
      const email = "user@example.com";
      await send("/api/auth/login", { email, password: "wrong-one" });
      await send("/api/auth/login", { email, password: PASSWORD });
      await send("/api/auth/password/forgot", { email });
      await send("/api/auth/password/verify", { email, code: "123456" });
      await send("/api/auth/login/2fa", {
        token: "made-up-token",
        code: "123456",
      });
      await send("/api/auth/login", { email });
      await send("/api/auth/passkeys/login", {});
      await settled();
    } finally {
      info.mockRestore();
    }
    const attempts = lines.filter((l) => l.includes("Authentication attempt"));
    expect(attempts.map((l) => JSON.parse(l)[0])).toEqual([
      { kind: "login", status: 401, refused: true, ip: IP },
      { kind: "login", status: 200, refused: false, ip: IP },
      { kind: "password_reset_code", status: 200, refused: false, ip: IP },
      { kind: "password_reset", status: 400, refused: true, ip: IP },
      { kind: "login", status: 401, refused: true, ip: IP },
      { kind: "login", status: 422, refused: true, ip: IP },
      { kind: "login", status: 422, refused: true, ip: IP },
    ]);
    expect(lines.join()).not.toMatch(
      /user@example\.com|wrong-one|right-password|123456/,
    );
  });
});
