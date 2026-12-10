import { beforeEach, describe, expect, test } from "bun:test";
import Elysia from "elysia";
import { DefaultContext } from "elysia-rate-limit";
import { SignJWT } from "jose";
import config from "@/config";
import {
  mockApiKeyFindUnique,
  mockFindUnique,
  mockUser,
  mockVerifiedKeyRow,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { authPlugin, LEGACY_COOKIE_NAME } = await import("@/api/lib/auth");
const {
  rateLimitMiddleware,
  sessionRateLimitMiddleware,
  strictRateLimitMiddleware,
} = await import("@/api/middlewares/rateLimit");
const { verifiedSessionUserIdForLimiter } = await import(
  "@/api/lib/session-request"
);
const { generateApiKeyToken, hashApiKeyToken } = await import(
  "@/api/features/core/api-keys/api-keys.service"
);
const app = (await import("@/app")).default;

// NOTE: a session cookie minted by the app's own `setAuthCookie`, so the test signs exactly what a
// sign-in hands the browser (algorithm, claims, expiry) rather than a lookalike.
const minter = new Elysia()
  .use(authPlugin)
  .get("/mint/:id", ({ params, setAuthCookie }) =>
    setAuthCookie({ id: BigInt(params.id), email: null, role: "USER" }),
  );
async function sessionOf(userId: number): Promise<string> {
  const res = await minter.handle(
    new BunRequest(`http://localhost/mint/${userId}`),
  );
  return await res.text();
}

const signed = (
  secret: string,
  claims: Record<string, unknown>,
  exp: number | string,
) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(exp)
    .sign(new TextEncoder().encode(secret));

const get = (token?: string, path = "/api/health") =>
  new BunRequest(`http://localhost${path}`, {
    headers: token ? { cookie: `${LEGACY_COOKIE_NAME}=${token}` } : {},
  });

const heads = (res: Response) => ({
  status: res.status,
  limit: res.headers.get("RateLimit-Limit"),
  remaining: res.headers.get("RateLimit-Remaining"),
  reset: res.headers.get("RateLimit-Reset"),
});

// NOTE: budgets are passed in and every limiter gets its own counter, so this file cannot spend,
// or fail because of, what another file did (every request in a test process shares one IP key).
const buildApp = (ipBudget: number, userBudget: number, strictBudget = 10) =>
  new Elysia()
    .use(rateLimitMiddleware(ipBudget, new DefaultContext()))
    .use(strictRateLimitMiddleware(strictBudget, new DefaultContext()))
    .use(sessionRateLimitMiddleware(userBudget, new DefaultContext()))
    .get("/api/health", () => ({ ok: true }))
    .get("/assets/app.js", () => "ok")
    .post("/api/auth/google", () => ({ ok: true }));

describe("per-person rate limiting (fazer-ai/projects#300)", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("two people behind one IP make 250 requests each in a minute against a 300 IP budget, and none is a 429", async () => {
    const instance = buildApp(300, 400);
    const ana = await sessionOf(1);
    const bia = await sessionOf(2);
    const statuses = new Map<number, number>();
    for (let i = 0; i < 250; i++) {
      for (const token of [ana, bia]) {
        const { status } = await instance.handle(get(token));
        statuses.set(status, (statuses.get(status) ?? 0) + 1);
      }
    }
    expect(Object.fromEntries(statuses)).toEqual({ 200: 500 });
  });

  test("a person over the ceiling gets 429 with the RateLimit headers, and the next person on the same IP does not", async () => {
    const instance = buildApp(300, 3);
    const ana = await sessionOf(1);
    const bia = await sessionOf(2);
    const seen = [];
    for (let i = 0; i < 4; i++)
      seen.push(heads(await instance.handle(get(ana))));
    expect(seen.map((s) => [s.status, s.limit, s.remaining])).toEqual([
      [200, "3", "2"],
      [200, "3", "1"],
      [200, "3", "0"],
      [429, "3", "0"],
    ]);
    expect(Number(seen[3]?.reset)).toBeGreaterThan(0);
    const spent = await instance.handle(get(ana));
    expect(await spent.json()).toEqual({ error: expect.any(String) });

    const other = heads(await instance.handle(get(bia)));
    expect([other.status, other.limit, other.remaining]).toEqual([
      200,
      "3",
      "2",
    ]);
  });

  test("a signed-in person is not capped by the IP budget their neighbours spent", async () => {
    const instance = buildApp(3, 50);
    for (let i = 0; i < 3; i++) await instance.handle(get());
    expect((await instance.handle(get())).status).toBe(429);
    const ana = heads(await instance.handle(get(await sessionOf(1))));
    expect([ana.status, ana.limit]).toEqual([200, "50"]);
  });

  test("300 anonymous requests from one IP still end in a 429 on the IP budget", async () => {
    const instance = buildApp(300, 400);
    let last: ReturnType<typeof heads> | undefined;
    for (let i = 0; i < 301; i++) last = heads(await instance.handle(get()));
    expect([last?.status, last?.limit, last?.remaining]).toEqual([
      429,
      "300",
      "0",
    ]);
  });

  test("the strict sign-in budget is unchanged, per IP, for a signed-in caller too", async () => {
    const instance = buildApp(300, 400, 2);
    const ana = await sessionOf(1);
    const bia = await sessionOf(2);
    const post = (token: string) =>
      new BunRequest("http://localhost/api/auth/google", {
        method: "POST",
        headers: { cookie: `${LEGACY_COOKIE_NAME}=${token}` },
      });
    expect((await instance.handle(post(ana))).status).toBe(200);
    expect((await instance.handle(post(bia))).status).toBe(200);
    const third = heads(await instance.handle(post(ana)));
    expect([third.status, third.limit]).toEqual([429, "2"]);
  });

  test("a forged, expired, malformed or algorithm-swapped cookie is counted per IP", async () => {
    const now = Math.floor(Date.now() / 1000);
    const real = await sessionOf(1);
    const [header, payload] = real.split(".");
    const bogus = {
      forged: await signed("not-the-secret", { userId: "1" }, "7d"),
      expired: await signed(config.jwtSecret, { userId: "1" }, now - 60),
      malformed: "not.a.jwt",
      tampered: `${header}.${Buffer.from(JSON.stringify({ userId: "2", exp: now + 3600 })).toString("base64url")}.${real.split(".")[2]}`,
      unsigned: `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${payload}.`,
      nonNumericUser: await signed(config.jwtSecret, { userId: "x" }, "7d"),
      badPercentEncoding: "%E0%A4%A",
    };
    for (const [name, token] of Object.entries(bogus)) {
      const instance = buildApp(2, 50);
      const seen = [];
      for (let i = 0; i < 3; i++) {
        seen.push(heads(await instance.handle(get(token))));
      }
      expect({ name, seen: seen.map((s) => [s.status, s.limit]) }).toEqual({
        name,
        seen: [
          [200, "2"],
          [200, "2"],
          [429, "2"],
        ],
      });
    }
  });

  test("a Bearer header wins over the cookie: with an unknown key the request stays on the IP budget", async () => {
    const instance = buildApp(2, 50);
    const ana = await sessionOf(1);
    const both = () =>
      new BunRequest("http://localhost/api/health", {
        headers: {
          cookie: `${LEGACY_COOKIE_NAME}=${ana}`,
          Authorization: "Bearer fzp_unknown",
        },
      });
    const seen = [];
    for (let i = 0; i < 3; i++) seen.push(heads(await instance.handle(both())));
    expect(seen.map((s) => [s.status, s.limit])).toEqual([
      [200, "2"],
      [200, "2"],
      [429, "2"],
    ]);
  });

  test("a static asset stays off the person's budget, which the static limiter covers", async () => {
    const instance = buildApp(2, 50);
    const res = await instance.handle(
      get(await sessionOf(1), "/assets/app.js"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("RateLimit-Limit")).toBeNull();
  });

  test("the session cookie is found among other cookies, and an empty one is no session", async () => {
    const instance = buildApp(2, 50);
    const ana = await sessionOf(1);
    const mixed = heads(
      await instance.handle(
        new BunRequest("http://localhost/api/health", {
          headers: {
            cookie: `other=1; ${LEGACY_COOKIE_NAME}=${ana}; theme=dark`,
          },
        }),
      ),
    );
    expect([mixed.status, mixed.limit]).toEqual([200, "50"]);
    const empty = heads(
      await instance.handle(
        new BunRequest("http://localhost/api/health", {
          headers: { cookie: `${LEGACY_COOKIE_NAME}=` },
        }),
      ),
    );
    expect([empty.status, empty.limit]).toEqual([200, "2"]);
  });

  // Asserting on the REAL app is the point: a purpose-built instance would keep passing after
  // someone drops the mount from src/app.ts.
  test("the real app puts a signed-in request on USER_RATE_LIMIT_PER_MIN and an anonymous one on RATE_LIMIT_PER_MIN", async () => {
    const signedIn = await app.handle(get(await sessionOf(1)));
    expect(signedIn.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.userPerMin),
    );
    const anonymous = await app.handle(get());
    expect(anonymous.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.perMin),
    );
    expect(config.rateLimit.userPerMin).not.toBe(config.rateLimit.perMin);
  });
});

// NOTE: Codex r2 on #310. The limiter and the auth layer must agree on WHO a cookie signs in, for
// every spelling of the header: a cookie the auth layer accepts but the limiter counts per IP is a
// way past a spent per-person budget, and the reverse buys a person's budget with no session. So
// the same headers go through both, the real `getAuthUser()` (Elysia's own cookie parsing and the
// app's verification, with the user row found) and the limiter's reading, and they must name the
// same person or both nobody.
describe("the limiter and getAuthUser() agree on who a cookie signs in", () => {
  const who = new Elysia()
    .use(authPlugin)
    .get("/who", async ({ getAuthUser }) => ({
      id: (await getAuthUser())?.id.toString() ?? null,
    }));

  test("for every spelling of the cookie header", async () => {
    resetPrismaMocks();
    // NOTE: no password on the row, so a token minted here without the `pwd` claim
    // (fazer-ai/projects#632) is as valid as one `setAuthCookie` signs: this table is about how the
    // header is spelled. A token whose password changed is refused by the auth layer and still
    // counted on its person's budget, like a deactivated person's (docs/rate-limiting.md).
    mockFindUnique.mockImplementation((args) =>
      Promise.resolve({
        ...mockUser,
        passwordHash: null,
        id: (args as { where: { id: bigint } }).where.id,
      }),
    );
    const now = Math.floor(Date.now() / 1000);
    const real = await sessionOf(7);
    const numeric = await signed(config.jwtSecret, { userId: 8 }, "7d");
    const hs512 = await new SignJWT({ userId: "9" })
      .setProtectedHeader({ alg: "HS512" })
      .setExpirationTime("7d")
      .sign(new TextEncoder().encode(config.jwtSecret));
    const headers: Record<string, string> = {
      plain: `${LEGACY_COOKIE_NAME}=${real}`,
      dotsEncodedOnce: `${LEGACY_COOKIE_NAME}=${real.replaceAll(".", "%2E")}`,
      dotsEncodedTwice: `${LEGACY_COOKIE_NAME}=${real.replaceAll(".", "%252E")}`,
      quoted: `${LEGACY_COOKIE_NAME}="${real}"`,
      amongOthers: `a=1; ${LEGACY_COOKIE_NAME}=${real}; b=2`,
      repeated: `${LEGACY_COOKIE_NAME}=${real}; ${LEGACY_COOKIE_NAME}=garbage`,
      repeatedGarbageFirst: `${LEGACY_COOKIE_NAME}=garbage; ${LEGACY_COOKIE_NAME}=${real}`,
      numericUserId: `${LEGACY_COOKIE_NAME}=${numeric}`,
      hs512: `${LEGACY_COOKIE_NAME}=${hs512}`,
      forged: `${LEGACY_COOKIE_NAME}=${await signed("not-the-secret", { userId: "1" }, "7d")}`,
      expired: `${LEGACY_COOKIE_NAME}=${await signed(config.jwtSecret, { userId: "1" }, now - 60)}`,
      nonNumericUserId: `${LEGACY_COOKIE_NAME}=${await signed(config.jwtSecret, { userId: "x" }, "7d")}`,
      jsonValue: `${LEGACY_COOKIE_NAME}=${encodeURIComponent('{"userId":"1"}')}`,
      badPercentEncoding: `${LEGACY_COOKIE_NAME}=%E0%A4%A`,
      empty: `${LEGACY_COOKIE_NAME}=`,
    };
    const seen: Record<
      string,
      { auth: string | null; limiter: string | null }
    > = {};
    for (const [name, cookie] of Object.entries(headers)) {
      const res = await who.handle(
        new BunRequest("http://localhost/who", { headers: { cookie } }),
      );
      const auth =
        res.status === 200 ? (await res.json()).id : `HTTP ${res.status}`;
      const limiter = await verifiedSessionUserIdForLimiter(
        new BunRequest("http://localhost/who", { headers: { cookie } }),
      );
      seen[name] = { auth, limiter };
    }
    const disagreements = Object.entries(seen).filter(
      ([, { auth, limiter }]) => auth !== limiter,
    );
    expect(disagreements).toEqual([]);
    // NOTE: and the table is not vacuous: the real cookie, in the spellings Elysia decodes, signs in.
    expect(seen.plain?.auth).toBe("7");
    expect(seen.dotsEncodedTwice?.auth).toBe("7");
    expect(seen.numericUserId?.auth).toBe("8");
    expect(seen.forged?.auth).toBeNull();
  });
});

// NOTE: Codex r4 on #310. The same agreement with a Bearer header next to the cookie, on the REAL
// app and on both kinds of route: `GET /api/auth/me` (cookie-only, `getAuthUser()`, as /admin/*,
// PATCH /auth/me and the realtime socket) and `GET /api/v1/me` (`resolvePrincipal()`, as every
// /api/v1 route). Whoever a route signs the request in as is whose budget it spent; a request no
// route signs in may be counted on the key it presented or on the IP, never on a person's budget it
// could otherwise escape.
describe("the limiter and both kinds of route agree on mixed credentials", () => {
  test("cookie plus Bearer, valid and invalid, on a cookie-only route and on a Bearer route", async () => {
    resetPrismaMocks();
    mockFindUnique.mockImplementation((args) =>
      Promise.resolve({
        ...mockUser,
        id: (args as { where: { id: bigint } }).where.id,
      }),
    );
    const key = generateApiKeyToken();
    mockApiKeyFindUnique.mockImplementation((args) =>
      Promise.resolve(
        (args as { where: { tokenHash: string } }).where.tokenHash ===
          hashApiKeyToken(key)
          ? mockVerifiedKeyRow({ id: BigInt(40) }, { id: BigInt(41) })
          : null,
      ),
    );
    const cookie = `${LEGACY_COOKIE_NAME}=${await sessionOf(7)}`;
    const forged = `${LEGACY_COOKIE_NAME}=${await signed("not-the-secret", { userId: "7" }, "7d")}`;
    const cases: Record<string, Record<string, string>> = {
      validCookieInvalidBearer: { cookie, authorization: "Bearer fzp_invalid" },
      validCookieEmptyBearer: { cookie, authorization: "Bearer" },
      validCookieValidBearer: { cookie, authorization: `Bearer ${key}` },
      invalidCookieValidBearer: {
        cookie: forged,
        authorization: `Bearer ${key}`,
      },
      validCookieOnly: { cookie },
      validBearerOnly: { authorization: `Bearer ${key}` },
    };
    const bucketOf = (res: Response) =>
      ({
        [String(config.rateLimit.userPerMin)]: "person",
        [String(config.rateLimit.apiKeyPerMin)]: "key",
        [String(config.rateLimit.perMin)]: "ip",
      })[res.headers.get("RateLimit-Limit") ?? ""] ?? "none";
    const seen: Record<string, unknown> = {};
    for (const [name, headers] of Object.entries(cases)) {
      const cookieOnly = await app.handle(
        new BunRequest("http://localhost/api/auth/me", { headers }),
      );
      const bearerRoute = await app.handle(
        new BunRequest("http://localhost/api/v1/me", { headers }),
      );
      const session = await verifiedSessionUserIdForLimiter(
        new BunRequest("http://localhost/api/v1/me", { headers }),
      );
      const v1 =
        bearerRoute.status === 200 ? await bearerRoute.json() : undefined;
      seen[name] = {
        cookieOnly: {
          as: (await cookieOnly.json()).user?.id ?? null,
          bucket: bucketOf(cookieOnly),
        },
        bearerRoute: {
          as: v1 ? `${v1.via}:${v1.user.id}` : `HTTP ${bearerRoute.status}`,
          bucket: bucketOf(bearerRoute),
        },
        limiterPerson: session,
      };
    }
    expect(seen).toEqual({
      // A Bearer header is an attempt at Bearer auth on every route: a bad one signs nobody in, and
      // the request stays on the IP's budget, not the person's.
      validCookieInvalidBearer: {
        cookieOnly: { as: null, bucket: "ip" },
        bearerRoute: { as: "HTTP 401", bucket: "ip" },
        limiterPerson: null,
      },
      validCookieEmptyBearer: {
        cookieOnly: { as: null, bucket: "ip" },
        bearerRoute: { as: "HTTP 401", bucket: "ip" },
        limiterPerson: null,
      },
      // A good key is the caller, on the key's budget, and the cookie next to it signs in nobody.
      validCookieValidBearer: {
        cookieOnly: { as: null, bucket: "key" },
        bearerRoute: { as: "API_KEY:41", bucket: "key" },
        limiterPerson: null,
      },
      invalidCookieValidBearer: {
        cookieOnly: { as: null, bucket: "key" },
        bearerRoute: { as: "API_KEY:41", bucket: "key" },
        limiterPerson: null,
      },
      validCookieOnly: {
        cookieOnly: { as: "7", bucket: "person" },
        bearerRoute: { as: "WEB:7", bucket: "person" },
        limiterPerson: "7",
      },
      validBearerOnly: {
        cookieOnly: { as: null, bucket: "key" },
        bearerRoute: { as: "API_KEY:41", bucket: "key" },
        limiterPerson: null,
      },
    });
  });

  test("the cookie-only guards (requireAuth, requireOperator) refuse a valid session sent with any Bearer header", async () => {
    resetPrismaMocks();
    mockFindUnique.mockImplementation((args) =>
      Promise.resolve({
        ...mockUser,
        role: "ADMIN",
        id: (args as { where: { id: bigint } }).where.id,
      }),
    );
    const guarded = new Elysia()
      .use(authPlugin)
      .get("/auth-only", () => ({ ok: true }), { requireAuth: true });
    const cookie = `${LEGACY_COOKIE_NAME}=${await sessionOf(7)}`;
    const statuses: Record<string, number> = {};
    for (const [name, headers] of Object.entries({
      cookieOnly: { cookie } as Record<string, string>,
      withBadBearer: { cookie, authorization: "Bearer fzp_invalid" },
    })) {
      const auth = await guarded.handle(
        new BunRequest("http://localhost/auth-only", { headers }),
      );
      const admin = await app.handle(
        new BunRequest("http://localhost/api/admin/users", { headers }),
      );
      statuses[`${name} requireAuth`] = auth.status;
      statuses[`${name} /api/admin/users`] = admin.status;
    }
    expect(statuses).toEqual({
      "cookieOnly requireAuth": 200,
      "cookieOnly /api/admin/users": 200,
      "withBadBearer requireAuth": 401,
      "withBadBearer /api/admin/users": 401,
    });
  });
});

const root = `${import.meta.dir}/../../..`;
const childEnv = (extra: Record<string, string | undefined>) => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    RATE_LIMIT_PER_MIN: "300",
    STRICT_RATE_LIMIT_PER_MIN: "10",
    API_KEY_RATE_LIMIT_PER_MIN: "600",
    API_KEY_VERIFY_RATE_LIMIT_PER_MIN: "1200",
    ...extra,
  };
  if (extra.USER_RATE_LIMIT_PER_MIN === undefined) {
    delete env.USER_RATE_LIMIT_PER_MIN;
  }
  return env;
};

// NOTE: config is evaluated once per process, so the defaults and the boot-time rejections are
// observed from a child process. `bun -e` resolves the tsconfig paths of the imported file.
describe("USER_RATE_LIMIT_PER_MIN at boot", () => {
  const boot = (value: string | undefined) =>
    Bun.spawnSync(
      [
        "bun",
        "-e",
        "const c = (await import('./src/config.ts')).default; console.log('userPerMin=' + c.rateLimit.userPerMin)",
      ],
      {
        cwd: root,
        env: childEnv({ USER_RATE_LIMIT_PER_MIN: value }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );

  test("the default leaves room for two busy tabs of the busiest person measured (docs/realtime.md)", () => {
    const result = boot(undefined);
    expect(result.exitCode).toBe(0);
    const value = Number(/userPerMin=(\d+)/.exec(`${result.stdout}`)?.[1]);
    expect(value).toBeGreaterThanOrEqual(2 * 250);
    // NOTE: and it is the value docs/realtime.md derives, not just anything above it: a budget far
    // past what a person measured needs lets one runaway tab spend the server instead.
    expect(value).toBe(720);
  });

  test("a zero, negative or non-numeric budget refuses to boot and names the variable", () => {
    for (const value of ["0", "-5", "abc"]) {
      const result = boot(value);
      const output = `${result.stdout}${result.stderr}`;
      expect(`${value}: exit ${result.exitCode}`).not.toBe(`${value}: exit 0`);
      expect(output).toContain("USER_RATE_LIMIT_PER_MIN");
    }
  });

  test("a budget equal to another limiter's is refused, because the plugin would deduplicate them", () => {
    for (const value of ["300", "10", "1000", "600", "1200"]) {
      const result = boot(value);
      const output = `${result.stdout}${result.stderr}`;
      expect(`${value}: exit ${result.exitCode}`).not.toBe(`${value}: exit 0`);
      expect(output).toContain("USER_RATE_LIMIT_PER_MIN");
    }
  });
});

// NOTE: the issue's first acceptance, on the real app with the real default budgets: two people on
// one IP, 250 signed-in requests each inside one minute, against RATE_LIMIT_PER_MIN=300.
describe("the real app at its default budgets", () => {
  test("two signed-in people on one IP at 250 requests each get no 429", () => {
    const script = `
      const { SignJWT } = await import("jose");
      const { LEGACY_COOKIE_NAME } = await import("./src/api/lib/auth.ts");
      const app = (await import("./src/app.ts")).default;
      const key = new TextEncoder().encode(process.env.JWT_SECRET);
      const mint = (id) => new SignJWT({ userId: String(id), email: null, role: "USER" })
        .setProtectedHeader({ alg: "HS256" }).setExpirationTime("7d").sign(key);
      const tokens = [await mint(1), await mint(2)];
      const counts = {};
      for (let i = 0; i < 250; i++) {
        for (const token of tokens) {
          const res = await app.handle(new Request("http://localhost/api/health", {
            headers: { cookie: LEGACY_COOKIE_NAME + "=" + token },
          }));
          counts[res.status] = (counts[res.status] ?? 0) + 1;
        }
      }
      console.log("counts=" + JSON.stringify(counts));
      process.exit(0);
    `;
    const result = Bun.spawnSync(["bun", "-e", script], {
      cwd: root,
      env: childEnv({
        USER_RATE_LIMIT_PER_MIN: undefined,
        JOBS_ENABLED: "false",
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const counts = /counts=(.*)/.exec(`${result.stdout}`)?.[1];
    expect({ counts, stderr: counts ? "" : `${result.stderr}` }).toEqual({
      counts: JSON.stringify({ 200: 500 }),
      stderr: "",
    });
  }, 60000);
});
