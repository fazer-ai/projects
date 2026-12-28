import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { decodeJwt, SignJWT } from "jose";
import { hashPassword } from "@/api/features/auth/auth.service";
import { resetAccessDedupeForTests } from "@/api/features/core/access-records/access-records";
import { LEGACY_COOKIE_NAME, sessionCookieName } from "@/api/lib/auth";
import { backgroundSettled } from "@/api/lib/background";
import { WS_CLOSE } from "@/api/lib/realtime";
import config from "@/config";
import { DEFAULT_ORGANIZATION_ID } from "@/shared/organizations";
import { PAGE_HIDDEN_HEADER } from "@/shared/page-hidden";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { until } from "@/tests/utils/poll";
import { createHuman } from "./helpers/principals";

// NOTE: fazer-ai/projects#1548 (docs/auth.md, "How long a session lasts"). Time passes by signing the
// session again with its dates moved back, which is what the server would hold that many days later.

const DAY = 24 * 60 * 60;
const now = () => Math.floor(Date.now() / 1000);
type Claims = Record<string, unknown> & { exp: number; jti?: string };
const claimsOf = (token: string) => decodeJwt(token) as Claims;
const sign = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .sign(new TextEncoder().encode(config.jwtSecret));
function aged(token: string, days: number): Promise<string> {
  const claims = claimsOf(token);
  for (const name of ["iat", "exp", "start", "auth_time"])
    if (typeof claims[name] === "number")
      claims[name] = (claims[name] as number) - days * DAY;
  return sign(claims);
}
// NOTE: what the release before this one signed: 7 days, no id and no start.
async function before1548(token: string, daysAgo: number): Promise<string> {
  const { jti: _jti, start: _start, ...claims } = claimsOf(token);
  const at = now() - daysAgo * DAY;
  return sign({ ...claims, iat: at, auth_time: at, exp: at + 7 * DAY });
}

async function call(
  path: string,
  token: string | null,
  init: { method?: string; body?: unknown; hidden?: boolean } = {},
) {
  const response = await withNativeResponse(() =>
    BunFetch(`http://localhost:${server.port}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(token
          ? {
              cookie: `${LEGACY_COOKIE_NAME}=${token}; ${sessionCookieName()}=${token}`,
            }
          : {}),
        ...(init.hidden ? { [PAGE_HIDDEN_HEADER]: "1" } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    }),
  );
  // NOTE: the two names arrive joined in one header here, as in access-records.test.ts.
  const header = response.headers.get("set-cookie") ?? "";
  const set = (name: string) => {
    const [, value, maxAge] =
      header.match(new RegExp(`${name}=([^;]*); Max-Age=(\\d+)`)) ?? [];
    return { value: value || null, maxAge: Number(maxAge ?? Number.NaN) };
  };
  return {
    response,
    cookie: set(LEGACY_COOKIE_NAME).value,
    maxAge: set(LEGACY_COOKIE_NAME).maxAge,
    renamed: set(sessionCookieName()).value,
  };
}
async function me(token: string, hidden = false) {
  const { response, ...cookies } = await call("/api/auth/me", token, {
    hidden,
  });
  const body = (await response.json()) as { user: { id: string } | null };
  return { signedIn: body.user !== null, ...cookies };
}

// NOTE: over a real port: the sockets need one, and a cookie of the whole app reaches the test only so.
const app = (await import("@/app")).default;
const { publishStatusesChange, setPublisher } = await import(
  "@/api/features/realtime/realtime.service"
);
let server: { port?: number; stop(force: boolean): unknown };

const PASSWORD = "correct horse battery";
async function signIn(): Promise<string> {
  const { cookie } = await call("/api/auth/login", null, {
    method: "POST",
    body: { email: "ana@example.com", password: PASSWORD },
  });
  if (!cookie) throw new Error("no session cookie");
  return cookie;
}
const signOut = (token: string | null) =>
  call("/api/auth/logout", token, { method: "POST" });

describeIntegration("a session in use is extended (#1548)", () => {
  let ana: { id: bigint };
  beforeAll(() => {
    const bound = app.listen(0).server;
    if (!bound) throw new Error("the server did not start");
    server = bound;
    setPublisher((topic, data) => bound.publish(topic, data));
  });
  beforeEach(async () => {
    resetAccessDedupeForTests();
    ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    await prisma.user.update({
      where: { id: ana.id },
      data: { passwordHash: await hashPassword(PASSWORD) },
    });
  });
  afterAll(async () => {
    await backgroundSettled();
    setPublisher(() => undefined);
    server.stop(true);
  });

  test("a sign-in lasts 30 days, and reading it on the same day writes no cookie", async () => {
    const session = await signIn();
    expect(Math.abs(claimsOf(session).exp - now() - 30 * DAY)).toBeLessThan(60);
    expect(await me(session)).toMatchObject({ signedIn: true, cookie: null });
  });

  test("past a day it is extended under both names, as the same session, and only by /auth/me", async () => {
    const session = await aged(await signIn(), 20);
    expect((await call("/api/v1/me", session)).cookie).toBeNull();
    const { cookie, maxAge, renamed } = await me(session);
    expect(renamed).toBe(cookie);
    const [before, after] = [claimsOf(session), claimsOf(cookie as string)];
    expect(Math.abs(after.exp - now() - 30 * DAY)).toBeLessThan(60);
    expect(Math.abs(maxAge - 30 * DAY)).toBeLessThan(60);
    const { exp: _a, iat: _b, ...same } = before;
    expect(after).toMatchObject(same);
    expect(await me(cookie as string)).toMatchObject({
      signedIn: true,
      cookie: null,
    });
  });

  test("a hidden page reads the session without extending it", async () => {
    const session = await aged(await signIn(), 20);
    expect(await me(session, true)).toMatchObject({
      signedIn: true,
      cookie: null,
    });
  });

  test("used every 20 days it ends 180 days after the sign-in", async () => {
    let session = await signIn();
    for (let days = 20; days <= 160; days += 20) {
      session = await aged(session, 20);
      session = (await me(session)).cookie ?? session;
    }
    expect(Math.abs(claimsOf(session).exp - now() - 20 * DAY)).toBeLessThan(60);
    expect(await me(await aged(session, 21))).toMatchObject({
      signedIn: false,
    });
  });

  test("a session from before keeps working, is extended with one id and counts from its sign-in", async () => {
    const old = await before1548(await signIn(), 5);
    const [first, second] = [await me(old), await me(old)];
    const claims = claimsOf(first.cookie as string);
    expect(claims.start).toBe(claimsOf(old).auth_time);
    expect(claims.jti).toBeTruthy();
    expect(claimsOf(second.cookie as string).jti).toBe(claims.jti);

    await signOut(first.cookie);
    for (const copy of [old, first.cookie, second.cookie])
      expect(await me(copy as string)).toMatchObject({ signedIn: false });
  });

  test("a sign-out ends every copy of that session and leaves the other device alone", async () => {
    const phone = await signIn();
    const session = await aged(await signIn(), 20);
    const extended = (await me(session)).cookie as string;
    expect((await signOut(session)).response.status).toBe(200);
    for (const copy of [session, extended]) {
      expect(await me(copy)).toMatchObject({ signedIn: false });
      expect((await call("/api/v1/me", copy)).response.status).toBe(401);
    }
    expect(await me(phone)).toMatchObject({ signedIn: true });
    expect((await signOut(null)).response.status).toBe(200);
  });

  test("a sign-out that cannot be recorded answers 503 and keeps the cookie", async () => {
    const session = await signIn();
    await prisma.$executeRawUnsafe(
      "ALTER TABLE ended_sessions RENAME TO ended_sessions_away",
    );
    try {
      const { response } = await signOut(session);
      expect(response.status).toBe(503);
      expect(response.headers.get("set-cookie")).toBeNull();
    } finally {
      await prisma.$executeRawUnsafe(
        "ALTER TABLE ended_sessions_away RENAME TO ended_sessions",
      );
    }
    expect(await me(session)).toMatchObject({ signedIn: true });
  });

  test("a sign-out drops the records whose copies are all past their end", async () => {
    await prisma.endedSession.create({
      data: { jti: "gone", userId: ana.id, expiresAt: new Date(0) },
    });
    const session = await signIn();
    await signOut(session);
    const rows = await prisma.endedSession.findMany();
    expect(rows.map((row) => row.jti)).toEqual([
      claimsOf(session).jti as string,
    ]);
    const kept = (rows[0]?.expiresAt.getTime() ?? 0) / 1000 - now();
    expect(kept).toBeGreaterThan(30 * DAY);
  });

  test("extending is no new access: one sign-in, one use", async () => {
    const session = await aged(await signIn(), 20);
    await me(session);
    await backgroundSettled();
    const count = () =>
      prisma.accessRecord.count({ where: { userId: ana.id } });
    const before = await count();
    const extended = (await me(session)).cookie as string;
    await me(extended);
    await backgroundSettled();
    expect(await count()).toBe(before);
  });

  test("a sign-out closes the sockets of that session, here and by the sweep, and no other", async () => {
    const { sweepRevokedSessionSockets, stopSuspensionSweepForTests } =
      await import("@/api/features/realtime/realtime.controller");
    const open = async (token: string) => {
      const ws = new BunWebSocket(
        `ws://localhost:${server.port}/api/realtime/echo`,
        {
          headers: { Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
        } as unknown as string[],
      );
      const state: { code: number | null } = { code: null };
      const closed = new Promise<number>((resolve) => {
        ws.addEventListener("close", (event) => {
          state.code = (event as CloseEvent).code;
          resolve(state.code);
        });
      });
      let heard = false;
      ws.addEventListener("message", () => {
        heard = true;
      });
      await until("the socket to be admitted", () => {
        if (!heard) publishStatusesChange(DEFAULT_ORGANIZATION_ID);
        return heard;
      });
      return { ws, state, closed };
    };
    const [laptop, phone, tablet] = [
      await signIn(),
      await signIn(),
      await signIn(),
    ];
    const onLaptop = await open(laptop);
    const onPhone = await open(phone);
    const onTablet = await open(tablet);
    stopSuspensionSweepForTests();
    await backgroundSettled();

    await signOut(laptop);
    expect(await onLaptop.closed).toBe(WS_CLOSE.SESSION_EXPIRED);

    expect(await sweepRevokedSessionSockets()).toBe(0);
    await prisma.endedSession.create({
      data: {
        jti: claimsOf(tablet).jti as string,
        userId: ana.id,
        expiresAt: new Date(Date.now() + DAY * 1000),
      },
    });
    expect(await sweepRevokedSessionSockets()).toBe(1);
    expect(await onTablet.closed).toBe(WS_CLOSE.SESSION_EXPIRED);
    expect(onPhone.state.code).toBeNull();
    onPhone.ws.close();
  });
});
