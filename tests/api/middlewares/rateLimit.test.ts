import { describe, expect, test } from "bun:test";
import Elysia, { t } from "elysia";
import { DefaultContext } from "elysia-rate-limit";
import config from "@/config";
import { withNativeResponse } from "@/tests/utils/native-response";
import {
  mockApiKeyFindUnique,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { parseTrustedProxies } = await import("@/api/lib/clientIp");
const {
  apiKeyRateLimitMiddleware,
  bearerVerifyRateLimitMiddleware,
  createClientKey,
  isCredentialRequest,
  isLocalReadinessProbe,
  rateLimitMiddleware,
  strictRateLimitMiddleware,
} = await import("@/api/middlewares/rateLimit");
const app = (await import("@/app")).default;

const postJson = (path: string, body: unknown) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("credential rate limiting", () => {
  test("only the credential endpoints are in the strict bucket", () => {
    // NOTE: the password routes (fazer-ai/projects#632) take a guessable password or a 6-digit code;
    // the Google ones accept the one-time `setupToken` for the first-run bootstrap.
    const credential = [
      "/api/auth/login",
      "/api/auth/signup/start",
      "/api/auth/signup",
      "/api/auth/password/forgot",
      "/api/auth/password/verify",
      "/api/auth/password/reset",
      "/api/auth/google",
      "/api/auth/google/code",
      // NOTE: fazer-ai/projects#1021. The password bootstrap takes the same one-time setup token.
      "/api/auth/setup",
      // NOTE: fazer-ai/projects#633. The second step takes a 6-digit guess, the settings take the
      // password and a code, the passkey sign-in and the registration options a credential.
      "/api/auth/login/2fa",
      "/api/auth/2fa/enroll",
      "/api/auth/2fa/enroll/confirm",
      "/api/auth/2fa/disable",
      "/api/auth/2fa/recovery-codes",
      "/api/auth/passkeys/login",
      "/api/auth/passkeys/register/options",
      // NOTE: fazer-ai/projects#1216 and #1627. Scheduling a deletion takes the password and a code.
      "/api/v1/organization/deletion",
      "/api/v1/me/deletion",
      "/api/v1/me/account-deletion",
    ];
    const everythingElse = [
      // NOTE: polled by the frontend on every page load — in the strict bucket it would lock the
      // app out of itself.
      "/api/auth/me",
      // NOTE: /login asks for passkey options on every view (the autofill request); they take no
      // secret and store nothing.
      "/api/auth/passkeys/login/options",
      "/api/auth/logout",
      "/api/health",
      "/api/admin/users",
      "/api/auth/setup/extra",
      "/api/auth/login/extra",
      // A path that merely CONTAINS a credential path is not one.
      "/api/auth/google/extra",
      "/notapi/api/auth/google",
    ];
    const asks = (path: string, method = "POST") =>
      isCredentialRequest(new Request(`http://localhost${path}`, { method }));

    for (const path of credential) {
      expect(`${path}: ${asks(path)}`).toBe(`${path}: true`);
      // NOTE: the same path on any other method is out — it 404s, and a 404 spends the budget.
      for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
        expect(`${method} ${path}: ${asks(path, method)}`).toBe(
          `${method} ${path}: false`,
        );
      }
    }
    for (const path of everythingElse) {
      expect(`${path}: ${asks(path)}`).toBe(`${path}: false`);
    }
  });

  // Regression for the bug this middleware was written to fix and then spent months not fixing: it
  // was exported, configured and documented, but never `.use()`d, so STRICT_RATE_LIMIT_PER_MIN
  // configured nothing at all. Asserting on the REAL app is the point — a purpose-built instance
  // would keep passing after someone drops the mount from src/app.ts. The header is the cheapest
  // observable that names WHICH bucket answered.
  test("the real app puts credential requests on the strict budget, everything else on the global one", async () => {
    const google = await app.handle(
      postJson("/api/auth/google", { credential: "not-a-google-token" }),
    );
    expect(google.status).toBe(401);
    expect(google.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.strictPerMin),
    );

    for (const path of ["/api/auth/me", "/api/health"]) {
      const res = await app.handle(new Request(`http://localhost${path}`));
      expect(`${path}: ${res.headers.get("RateLimit-Limit")}`).toBe(
        `${path}: ${config.rateLimit.perMin}`,
      );
    }
  });

  // NOTE: fazer-ai/projects#989. A path under `/api` or `/.well-known` that ends like a file (a handle
  // `ana.js`) is the API's, never an asset's: it spends the global budget, the preflight too.
  test("an API path that looks like a file is on the global budget, not the static one", async () => {
    for (const [path, method] of [
      ["/api/v1/people/ana.js", "GET"],
      ["/api/v1/people/ana.js", "OPTIONS"],
      ["/api/nada.css", "GET"],
      ["/.well-known/nada.json", "GET"],
    ] as const) {
      const res = await app.handle(
        new Request(`http://localhost${path}`, { method }),
      );
      expect(`${method} ${path}: ${res.headers.get("RateLimit-Limit")}`).toBe(
        `${method} ${path}: ${config.rateLimit.perMin}`,
      );
    }
  });

  // Regression: Elysia answers `/api/auth/google` and `/api/auth/google/` with the same handler, so an
  // exact lookup on the raw pathname let a client opt out of the strict budget by typing one extra
  // character. Rather than pinning the one spelling that was broken, this states the INVARIANT —
  // any spelling that reaches the route must be on the strict budget — over the whole alias space,
  // so it also fails if a future Elysia starts routing a spelling that is a 404 today.
  test("every spelling that reaches a credential route is on the strict budget", async () => {
    const spellings = [
      "/api/auth/google",
      "/api/auth/google/",
      "/api/auth/google//",
      "//api/auth/google",
      "/api//auth//google",
      // NOTE: normalized away by the URL parser before the matcher ever sees them.
      "/api/auth/./google",
      "/api/auth/../auth/google",
      "/api/auth/GOOGLE",
      "/api/auth/goo%67le",
      "/API/auth/google",
    ];
    const escaped: string[] = [];
    for (const path of spellings) {
      const res = await app.handle(
        postJson(path, { credential: "not-a-google-token" }),
      );
      const routed = res.status !== 404;
      const limit = res.headers.get("RateLimit-Limit");
      if (routed && limit !== String(config.rateLimit.strictPerMin)) {
        escaped.push(`${path} routed (${res.status}) on budget ${limit}`);
      }
    }
    expect(escaped).toEqual([]);
  });

  // The budget is passed in rather than read from config, which also gives this its own counter (the
  // `store` argument defaults to a fresh one), so it cannot be spent — or fail — because of what
  // another test file did: every request in this process shares one rate-limit key, see
  // tests/setup.ts.
  const buildApp = (max: number) =>
    new Elysia()
      .use(strictRateLimitMiddleware(max))
      .post("/api/auth/google", ({ set }) => {
        set.status = 401;
        return { error: "invalid credentials" };
      })
      .get("/api/auth/me", () => ({ user: null }));

  // NOTE: typed by what this needs rather than as `Elysia`, whose generics carry every plugin
  // applied to the instance and so never match a bare `Elysia`.
  const hit = async (
    instance: { handle(request: Request): Promise<Response> },
    request: () => Request,
    times: number,
  ) => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) {
      statuses.push((await instance.handle(request())).status);
    }
    return statuses;
  };

  test("a credential endpoint stops answering once the budget is spent", async () => {
    const statuses = await hit(
      buildApp(2),
      () => postJson("/api/auth/google", { credential: "x" }),
      4,
    );
    expect(statuses).toEqual([401, 401, 429, 429]);
  });

  test("a non-credential endpoint is never touched by the strict limiter", async () => {
    const statuses = await hit(
      buildApp(2),
      () => new Request("http://localhost/api/auth/me"),
      6,
    );
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
  });

  // These paths only exist as POST, and a 404 spends the budget just like a real request does
  // (measured: it is not refunded, with or without `countFailedRequest`). Without a method check a
  // crawler or a broken link doing GET /api/auth/google would burn the sign-in budget for everyone
  // sharing that egress IP — the bucket is keyed by IP, so the cost lands on the neighbours.
  test("a non-POST request does not spend the credential budget", async () => {
    const instance = buildApp(2);
    const gets = await hit(
      instance,
      () => new Request("http://localhost/api/auth/google"),
      5,
    );
    expect(gets).toEqual([404, 404, 404, 404, 404]);
    // The budget is untouched, so a real attempt still gets its full allowance.
    const posts = await hit(
      instance,
      () => postJson("/api/auth/google", { credential: "x" }),
      3,
    );
    expect(posts).toEqual([401, 401, 429]);
  });

  // What the strict budget actually promises: a setup-token guess needs a schema-valid body, and those
  // ARE counted. This pins that guarantee against the known gap documented in docs/rate-limiting.md — a request
  // rejected before `beforeHandle` (malformed JSON, or a body that fails the route schema) never
  // reaches the plugin's only counting hook and is metered by nothing. That gap predates this
  // middleware, applies to the global limiter too, and cannot be closed through configuration; it
  // does not weaken this bucket, because an unparseable body cannot carry a guess.
  test("schema-valid attempts are counted, which is what bounds guessing", async () => {
    const statuses = await hit(
      buildApp(3),
      () =>
        postJson("/api/auth/google", {
          credential: "x",
          setupToken: "wrong",
        }),
      5,
    );
    expect(statuses).toEqual([401, 401, 401, 429, 429]);
  });

  // The 429 must carry the same `{ error: string }` every other /api failure does. It is answered
  // from the limiter's own hook, so `onError` never sees it and cannot normalize the shape.
  test("the 429 keeps the standard error shape", async () => {
    const instance = buildApp(1);
    const body = { credential: "x" };
    await instance.handle(postJson("/api/auth/google", body));
    const limited = await instance.handle(postJson("/api/auth/google", body));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("content-type")).toContain("application/json");
    expect(await limited.json()).toEqual({ error: expect.any(String) });
  });

  // `countFailedRequest` defaults to FALSE, which REFUNDS the counter for anything that reaches
  // `onError` — a route that rejects by throwing would then never be limited at all. Today's
  // /auth/google rejects with `set.status` and a return, so it counts either way; this pins the
  // setting so a refactor to `throw` cannot silently delete the protection.
  test("a route that rejects by throwing still spends its budget", async () => {
    const instance = new Elysia()
      .use(strictRateLimitMiddleware(2))
      .post("/api/auth/google", () => {
        throw new Error("boom");
      });
    const statuses = await hit(
      instance,
      () => postJson("/api/auth/google", { credential: "x" }),
      4,
    );
    expect(statuses).toEqual([500, 500, 429, 429]);
  });
});

// The guard runs at module scope in src/config.ts, so it can only be exercised in a fresh process:
// this one already has `@/config` resolved, and the env vars are pinned by tests/setup.ts.
describe("the strict budget must be below the global one", () => {
  const load = async (perMin: string, strictPerMin: string) => {
    const proc = Bun.spawn(
      ["bun", "--eval", 'await import("./src/config.ts")'],
      {
        env: {
          ...process.env,
          NODE_ENV: "development",
          RATE_LIMIT_PER_MIN: perMin,
          STRICT_RATE_LIMIT_PER_MIN: strictPerMin,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stderr };
  };

  // Two different failures, and the messages are worth keeping apart: sharing a budget silently
  // unmounts one of the THREE limiters (`max:duration:scoping` is the plugin's whole seed), while a
  // strict budget merely above the global one is inert rather than dangerous.
  test("budgets that collide, or that invert, are refused at boot", async () => {
    const cases = [
      // strict == global: the two credential limiters collapse into one.
      { perMin: "300", strict: "300", says: "are both 300" },
      // strict == the fixed static budget, which is the collision a `strict < global` check misses.
      { perMin: "2000", strict: "1000", says: "are both 1000" },
      // global == the static budget: same hazard, different pair.
      { perMin: "1000", strict: "10", says: "are both 1000" },
      {
        perMin: "300",
        strict: "500",
        says: "must be below RATE_LIMIT_PER_MIN",
      },
    ] as const;
    for (const { perMin, strict, says } of cases) {
      const { exitCode, stderr } = await load(perMin, strict);
      expect(`${perMin}/${strict}: exit ${exitCode}`).toBe(
        `${perMin}/${strict}: exit 1`,
      );
      expect(`${perMin}/${strict}: ${stderr.includes(says)}`).toBe(
        `${perMin}/${strict}: true`,
      );
    }
  });

  // `elysia-rate-limit` re-checks `max` on every request and answers with the error response when it
  // is invalid, so these values do not fail at boot on their own: the app comes up and then 429s
  // every request in that bucket. Measured before the fix: the FIRST sign-in attempt got a 429.
  test("a budget that is not a positive whole number is refused at boot", async () => {
    for (const value of ["0", "-5", "abc", "2.5"]) {
      const { exitCode, stderr } = await load("300", value);
      expect(`${value}: exit ${exitCode}`).toBe(`${value}: exit 1`);
      expect(
        `${value}: ${stderr.includes("must be a positive whole number")}`,
      ).toBe(`${value}: true`);
    }
  });

  // TRUST_PROXY decides whether a caller can name its own rate-limit bucket, so an unrecognised
  // value is not something to fall back from silently.
  test("an unrecognised TRUST_PROXY is refused at boot", async () => {
    const proc = Bun.spawn(
      ["bun", "--eval", 'await import("./src/config.ts")'],
      {
        env: { ...process.env, NODE_ENV: "development", TRUST_PROXY: "sim" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('TRUST_PROXY must be "auto", "true" or "false"');
  });

  // fazer-ai/projects#1188 (fullstack-master#802). TRUSTED_PROXY_HOPS was replaced by the trusted list, but an
  // installation that only has the count keeps it: swapping the image must not change who shares a
  // bucket, nor stop the boot. Each case resolves a real request through the booted config, so "boots"
  // also means "resolves right".
  test("the hop count keeps working alone, is ignored beside the list, and refuses only an invalid value", async () => {
    const boot = async (env: Record<string, string>) => {
      const proc = Bun.spawn(
        [
          "bun",
          "--eval",
          `const { default: config } = await import("./src/config.ts");
const { resolveClientIp } = await import("./src/api/lib/clientIp.ts");
const request = new Request("http://localhost/", { headers: { "x-forwarded-for": "203.0.113.77, 198.51.100.17, 192.0.2.12" } });
console.log(JSON.stringify({ key: resolveClientIp({ request, peer: "10.42.1.7", trustProxy: config.trustProxy, trusted: config.trustedProxies, legacyHops: config.legacyProxyHops }), notice: config.proxyHopsNotice ?? null }));`,
        ],
        {
          env: {
            ...process.env,
            NODE_ENV: "development",
            TRUST_PROXY: "auto",
            TRUSTED_PROXY_HOPS: "",
            TRUSTED_PROXIES: "",
            ...env,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const last = stdout.trim().split("\n").at(-1) ?? "";
      return {
        exitCode,
        stderr,
        result: exitCode === 0 ? JSON.parse(last) : undefined,
      };
    };

    // NOTE: two proxies in front, as Cloudflare plus the origin proxy: the client is two in.
    const twoHops = await boot({ TRUSTED_PROXY_HOPS: "2" });
    expect(twoHops.exitCode).toBe(0);
    expect(twoHops.result.key).toBe("198.51.100.17");
    expect(twoHops.result.notice).toContain(
      'TRUSTED_PROXY_HOPS="2" still decides the client',
    );
    expect(twoHops.result.notice).toContain("Move to TRUSTED_PROXIES");

    const oneHop = await boot({ TRUSTED_PROXY_HOPS: "1" });
    expect(oneHop.result.key).toBe("192.0.2.12");
    expect(oneHop.result.notice).toContain("Move to TRUSTED_PROXIES");

    // NOTE: beside the list the count is ignored, and the notice names the setting that counted.
    const beside = await boot({
      TRUSTED_PROXY_HOPS: "2",
      TRUSTED_PROXIES: "private,192.0.2.0/24",
    });
    expect(beside.exitCode).toBe(0);
    expect(beside.result.key).toBe("198.51.100.17");
    expect(beside.result.notice).toBe(
      'TRUSTED_PROXY_HOPS="2" is ignored: TRUSTED_PROXIES="private,192.0.2.0/24" decides which proxies are believed. Remove TRUSTED_PROXY_HOPS once rolling back to a version that reads it is no longer needed.',
    );

    const neither = await boot({});
    expect(neither.result).toEqual({ key: "192.0.2.12", notice: null });

    // NOTE: #1221 (template #894). TRUST_PROXY=false never reads the header, so the key is the peer
    // whatever the two settings say, and the notice must not credit either of them with picking the
    // client.
    for (const env of [
      {},
      { TRUSTED_PROXIES: "private,192.0.2.0/24" },
    ] as Record<string, string>[]) {
      const off = await boot({ TRUST_PROXY: "false", ...env });
      expect(off.result).toEqual({ key: "10.42.1.7", notice: null });
    }
    const offCount = await boot({
      TRUST_PROXY: "false",
      TRUSTED_PROXY_HOPS: "2",
    });
    expect(offCount.result).toEqual({
      key: "10.42.1.7",
      notice:
        'TRUST_PROXY=false ignores X-Forwarded-For, so the client is the address of the connection, and neither TRUSTED_PROXY_HOPS="2" nor TRUSTED_PROXIES has any effect. Remove TRUSTED_PROXY_HOPS, or set TRUST_PROXY=auto when a proxy sits in front of the app. See docs/self-hosting.md, "The client\'s real IP".',
    });
    const offBoth = await boot({
      TRUST_PROXY: "false",
      TRUSTED_PROXY_HOPS: "2",
      TRUSTED_PROXIES: "private,192.0.2.0/24",
    });
    expect(offBoth.result.key).toBe("10.42.1.7");
    expect(offBoth.result.notice).toContain(
      'neither TRUSTED_PROXY_HOPS="2" nor TRUSTED_PROXIES="private,192.0.2.0/24" has any effect',
    );
    // NOTE: TRUST_PROXY=true reads the header from any peer, so the count still decides there.
    const onCount = await boot({
      TRUST_PROXY: "true",
      TRUSTED_PROXY_HOPS: "2",
    });
    expect(onCount.result.key).toBe("198.51.100.17");
    expect(onCount.result.notice).toContain(
      'TRUSTED_PROXY_HOPS="2" still decides the client',
    );

    for (const hops of ["0", "-1", "abc", "2.5"]) {
      const { exitCode, stderr } = await boot({ TRUSTED_PROXY_HOPS: hops });
      expect(`${hops}: ${exitCode}`).toBe(`${hops}: 1`);
      expect(stderr).toContain(
        "TRUSTED_PROXY_HOPS must be a positive whole number",
      );
    }
    const { exitCode, stderr } = await boot({ TRUSTED_PROXIES: "10.0.0.0/40" });
    expect(exitCode).toBe(1);
    expect(stderr).toContain(
      "TRUSTED_PROXIES must list addresses or CIDR ranges",
    );
  });

  test("a budget below the global one boots", async () => {
    const { exitCode } = await load("300", "10");
    expect(exitCode).toBe(0);
  });
});

// A request the router rejects BEFORE the handler — an unknown path, a body that is not JSON, a body
// that fails the route schema — never reaches the plugin's counting hook, so the plugin counts those
// from its own `onError` (rayriffy/elysia-rate-limit#76 for 404, #89 for the other two). Elysia stops
// at the first error handler that RETURNS, so this only works while `src/app.ts` registers its own
// `onError` after the limiters. Every test here goes through the real app, because the ordering is
// the thing under test and a purpose-built app cannot regress it.
//
// The suite's budgets are pinned far out of reach (tests/setup.ts), so these assert on the
// `RateLimit-Limit` header — which names the bucket that answered — rather than by exhausting one.
describe("requests rejected before the route runs are still metered", () => {
  test("a malformed body on a credential path reports the credential budget", async () => {
    const res = await app.handle(
      new Request("http://localhost/api/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      }),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.strictPerMin),
    );
  });

  test("a body that fails the route schema reports the credential budget", async () => {
    const res = await app.handle(
      new Request("http://localhost/api/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "not-an-email" }),
      }),
    );
    expect(res.status).toBe(422);
    expect(res.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.strictPerMin),
    );
  });

  // NOTE: any route with a body schema outside the credential set works here. /auth/google used to
  // be the example until it joined the strict bucket; the admin role change is picked because its
  // 422 lands before the requireOperator guard (a beforeHandle), so the probe needs no session.
  test("a non-credential invalid body spends the global budget", async () => {
    const res = await app.handle(
      new Request("http://localhost/api/admin/users/1/role", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notAField: 1 }),
      }),
    );
    expect(res.status).toBe(422);
    expect(res.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.perMin),
    );
  });

  // The hole this ordering closed. `.get("/api/*")` in src/app.ts turns an unknown GET into a MATCHED
  // route, so those were metered by the normal hook all along; anything else — a POST to a path that
  // does not exist, a method a route does not serve — reaches Elysia's NOT_FOUND instead. Measured on
  // the old ordering: five such requests cost zero budget and carried no RateLimit-* header at all.
  test("a path that does not exist spends the global budget", async () => {
    const res = await app.handle(postJson("/api/nao-existe", { a: 1 }));
    expect(res.status).toBe(404);
    expect(res.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.perMin),
    );
  });

  test("a method a credential route does not serve is a 404, and still counted", async () => {
    const res = await app.handle(
      new Request("http://localhost/api/auth/google", { method: "DELETE" }),
    );
    expect(res.status).toBe(404);
    // Global, not strict: `isCredentialRequest` is POST-only, so the strict limiter skips this and a
    // crawler cannot burn the sign-in budget for everyone sharing an egress IP.
    expect(res.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.perMin),
    );
  });
});

// Elysia reports a bad REQUEST body and a bad RESPONSE body under the same `VALIDATION` code, but
// they land on opposite sides of the counting hook: a bad request is rejected before it, a bad
// response is thrown after the handler has already been counted. The plugin charges from `onError`
// only when `error.type !== "response"`, which is what keeps one request from being billed twice.
// Losing that exclusion would be invisible without this.
describe("a response schema failure is counted once, not twice", () => {
  test("the handler's own count is the only one", async () => {
    const store = new DefaultContext();
    const probe = new Elysia()
      .use(strictRateLimitMiddleware(50, store))
      .post("/api/auth/google", () => ({ ok: 1 }) as never, {
        body: t.Object({ email: t.String() }),
        response: t.Object({ ok: t.String() }),
      });

    // NOTE: the key is "unknown", not "": these limiters use OUR generator, which falls back to that
    // when there is no peer address, and `handle()` has no server. Reading the plugin's default key
    // instead reports 0 for everything and makes this pass no matter what.
    const counted = () =>
      (
        store as unknown as {
          store: { get(key: string): { count: number } | undefined };
        }
      ).store.get("unknown")?.count ?? 0;

    const before = counted();
    const res = await probe.handle(
      postJson("/api/auth/google", { email: "a@b.example" }),
    );
    expect(res.status).toBe(422);
    expect(`response failure charged: ${counted() - before}`).toBe(
      "response failure charged: 1",
    );
  });

  // The control: a REQUEST failure is charged by the same `onError` branch, so a `type` check that
  // excluded too much would show up here as zero.
  test("a request failure on the same route is charged too", async () => {
    const store = new DefaultContext();
    const probe = new Elysia()
      .use(strictRateLimitMiddleware(50, store))
      .post("/api/auth/google", () => ({ ok: "1" }), {
        body: t.Object({ email: t.String() }),
      });

    const counted = () =>
      (
        store as unknown as {
          store: { get(key: string): { count: number } | undefined };
        }
      ).store.get("unknown")?.count ?? 0;

    const before = counted();
    const res = await probe.handle(postJson("/api/auth/google", { email: 1 }));
    expect(res.status).toBe(422);
    expect(`body failure charged: ${counted() - before}`).toBe(
      "body failure charged: 1",
    );
  });
});

// The lookup that decides which of the two API-key budgets a request belongs to costs a query, and
// the plugin asks that question (in `skip`, and in the per-key limiter's `generator`) BEFORE it
// consults its own counter. Measured before the fix, with a budget of 2: eight requests carrying an
// unknown token answered six 429s and still ran eight key lookups, so being throttled did not stop
// an unauthenticated caller from spending a database connection per request.
describe("bearer verification budget", () => {
  const bearer = (path = "/api/health") =>
    new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer fzp_${"a".repeat(43)}` },
    });

  const appWithLimiters = (verifyMax: number, ipMax: number) =>
    new Elysia()
      .use(bearerVerifyRateLimitMiddleware(verifyMax, new DefaultContext()))
      .use(rateLimitMiddleware(ipMax, new DefaultContext()))
      .use(apiKeyRateLimitMiddleware(ipMax + 1, new DefaultContext()))
      .get("/api/health", () => ({ ok: true }));

  test("stops looking the token up once the caller is over budget", async () => {
    mockApiKeyFindUnique.mockResolvedValue(null);
    mockApiKeyFindUnique.mockClear();
    const app = appWithLimiters(2, 100);

    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      statuses.push((await app.handle(bearer())).status);
    }

    expect(statuses).toEqual([200, 200, 429, 429, 429, 429, 429, 429]);
    // NOTE: the two requests that were served, and not one lookup more. The six throttled ones are
    // answered by the first limiter's own hook, and Elysia stops the chain there.
    expect(mockApiKeyFindUnique).toHaveBeenCalledTimes(2);
  });

  // The two tests above mount their own chain, so they would keep passing if someone dropped the
  // mount from src/app.ts — exactly the bug the strict limiter shipped with for months. The real
  // app cannot be measured the same way (its budget comes from config, and the `RateLimit-*`
  // headers of the request that IS served name the last bucket it passed through, not this one),
  // so the mount and its position are asserted in the source instead.
  test("the real app mounts it, ahead of the limiters that verify the token", async () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const source = await Bun.file(`${root}src/app.ts`).text();
    const code = source
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*)/.test(line))
      .join("\n");

    const verify = code.indexOf(".use(bearerVerifyRateLimitMiddleware(");
    const global = code.indexOf(".use(rateLimitMiddleware(");
    const perKey = code.indexOf(".use(apiKeyRateLimitMiddleware(");

    expect(verify).toBeGreaterThan(-1);
    expect(global).toBeGreaterThan(-1);
    expect(perKey).toBeGreaterThan(-1);
    expect(verify).toBeLessThan(global);
    expect(verify).toBeLessThan(perKey);
  });

  test("a request with no Bearer header costs nothing in this bucket", async () => {
    mockApiKeyFindUnique.mockResolvedValue(null);
    mockApiKeyFindUnique.mockClear();
    const app = appWithLimiters(2, 100);

    const plain = () => new Request("http://localhost/api/health");
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await app.handle(plain())).status);
    }

    // NOTE: five requests through a budget of two, all served: `skip` reads the header only, so a
    // browser request never enters this bucket and keeps the per-IP budget it had before.
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect(mockApiKeyFindUnique).toHaveBeenCalledTimes(0);
  });
});

// NOTE: the readiness probe polled from inside the container must never get a 429, which a platform
// reads as "not ready" (HEALTHCHECK.md); the same path from anywhere else is counted.
describe("the local readiness probe", () => {
  const probe = (path: string, method = "GET") =>
    new Request(`http://localhost${path}`, { method });

  test("only a GET of the readiness path from loopback skips the global budget", () => {
    expect(isLocalReadinessProbe(probe("/api/health/ready"), "127.0.0.1")).toBe(
      true,
    );
    expect(isLocalReadinessProbe(probe("/api/health/ready/"), "::1")).toBe(
      true,
    );
    expect(
      isLocalReadinessProbe(probe("/api/health/ready"), "::ffff:127.0.0.1"),
    ).toBe(true);
    // NOTE: proxied traffic is keyed by the client's address, so the probe reached from outside is
    // counted.
    expect(
      isLocalReadinessProbe(probe("/api/health/ready"), "203.0.113.7"),
    ).toBe(false);
    expect(
      isLocalReadinessProbe(probe("/api/health/ready"), "172.17.0.1"),
    ).toBe(false);
    expect(isLocalReadinessProbe(probe("/api/health/ready"), undefined)).toBe(
      false,
    );
    expect(isLocalReadinessProbe(probe("/api/health"), "127.0.0.1")).toBe(
      false,
    );
    expect(
      isLocalReadinessProbe(probe("/api/health/ready", "POST"), "127.0.0.1"),
    ).toBe(false);
  });

  test("a probe polled over a real loopback socket never gets 429, while other routes do", async () => {
    // NOTE: a real Bun.serve, because the key under test is the socket peer, which app.handle() does
    // not have. Bun's socket layer only takes its own Response, and the limiter builds its 429 when
    // it is constructed, so the native one is installed for the whole test.
    const g = globalThis as { Response: typeof Response };
    const saved = g.Response;
    g.Response = BunResponse;
    const server = new Elysia()
      .use(rateLimitMiddleware(2, new DefaultContext()))
      .get("/api/health/ready", () => ({ status: "ready" }))
      .get("/api/other", () => ({ ok: true }))
      .listen({ port: 0, hostname: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${server.server?.port}`;
      const statuses = async (path: string, n: number) => {
        const out: number[] = [];
        for (let i = 0; i < n; i++) {
          out.push((await Bun.fetch(`${base}${path}`)).status);
        }
        return out;
      };
      expect(await statuses("/api/health/ready", 5)).toEqual([
        200, 200, 200, 200, 200,
      ]);
      expect(await statuses("/api/other", 3)).toEqual([200, 200, 429]);
    } finally {
      await server.stop();
      g.Response = saved;
    }
  });
});

// fazer-ai/projects#1188 (fullstack-master#802) over a real socket, since the peer is what decides
// whether the header is believed and app.handle() has none. The loopback peer is a trusted proxy by
// default, and the list adds Cloudflare's range, so the same client keeps its budget whichever path it
// came by.
describe("the limiter keys on the resolved client", () => {
  const pinConfig = (trusted: string) => {
    const saved = {
      trustedProxies: config.trustedProxies,
      trustProxy: config.trustProxy,
      legacyProxyHops: config.legacyProxyHops,
    };
    const pinned = config as {
      trustedProxies: typeof saved.trustedProxies;
      trustProxy: typeof saved.trustProxy;
      legacyProxyHops: typeof saved.legacyProxyHops;
    };
    pinned.legacyProxyHops = undefined;
    pinned.trustedProxies = parseTrustedProxies(trusted);
    pinned.trustProxy = "auto";
    return () => Object.assign(pinned, saved);
  };

  test("one client is one bucket through Cloudflare or not, another client has its own", async () => {
    const restore = pinConfig("private 173.245.48.0/20");
    try {
      await withNativeResponse(async () => {
        const server = new Elysia()
          .use(rateLimitMiddleware(2, new DefaultContext()))
          .get("/api/other", () => ({ ok: true }))
          .listen({ port: 0, hostname: "127.0.0.1" });
        try {
          const base = `http://127.0.0.1:${server.server?.port}`;
          const out: number[] = [];
          for (const chain of [
            "203.0.113.1, 198.51.100.17",
            "203.0.113.2, ::ffff:198.51.100.17, 173.245.50.9",
            "203.0.113.3, 198.51.100.17",
            "198.51.100.18",
          ]) {
            const response = await Bun.fetch(`${base}/api/other`, {
              headers: { "x-forwarded-for": chain },
            });
            out.push(response.status);
          }
          expect(out).toEqual([200, 200, 429, 200]);
        } finally {
          await server.stop();
        }
      });
    } finally {
      restore();
    }
  });

  // NOTE: every limiter keyed by IP calls the generator, and the in-container readiness probe arrives
  // from loopback every few seconds: sampling either way would decide the private-majority warning by
  // itself.
  test("the watch samples a request once and leaves direct health checks out", () => {
    const restore = pinConfig("private");
    try {
      const recorded: string[] = [];
      const key = createClientKey({
        record: (address) => recorded.push(address),
      });
      const server = {
        requestIP: () => ({ address: "::ffff:127.0.0.1" }),
      };
      const page = new Request("http://localhost/api/other", {
        headers: { "x-forwarded-for": "10.42.1.7" },
      });
      expect(key(page, server)).toBe("10.42.1.7");
      expect(key(page, server)).toBe("10.42.1.7");
      for (const path of ["/api/health/ready", "/api/health", "/api/health/"]) {
        expect(key(new Request(`http://localhost${path}`), server)).toBe(
          "127.0.0.1",
        );
        // NOTE: #1196 (fullstack-master#916). A monitor may probe with HEAD.
        expect(
          key(
            new Request(`http://localhost${path}`, { method: "HEAD" }),
            server,
          ),
        ).toBe("127.0.0.1");
      }
      // NOTE: a kubelet probe arrives from the node's address, straight at the app.
      const node = { requestIP: () => ({ address: "10.0.0.5" }) };
      expect(key(new Request("http://localhost/api/health/ready"), node)).toBe(
        "10.0.0.5",
      );
      // NOTE: the same path from a client is traffic like any other.
      key(
        new Request("http://localhost/api/health", {
          headers: { "x-forwarded-for": "203.0.113.9" },
        }),
        server,
      );
      expect(recorded).toEqual(["10.42.1.7", "203.0.113.9"]);
    } finally {
      restore();
    }
  });
});
