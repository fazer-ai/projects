import { beforeEach, describe, expect, test } from "bun:test";
import Elysia from "elysia";
import { DefaultContext } from "elysia-rate-limit";
import config from "@/config";
import {
  mockApiKeyFindUnique,
  mockVerifiedKeyRow,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { authPlugin } = await import("@/api/lib/auth");
const { generateApiKeyToken, hashApiKeyToken } = await import(
  "@/api/features/core/api-keys/api-keys.service"
);
const { apiKeyRateLimitMiddleware, rateLimitMiddleware } = await import(
  "@/api/middlewares/rateLimit"
);
const app = (await import("@/app")).default;

const bearer = (token: string, path = "/api/v1/me") =>
  new BunRequest(`http://localhost${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

// NOTE: keys are told apart by hash, so the mock answers per token: two known tokens map to two
// key rows with different ids, anything else is unknown.
function knownKeys(tokens: Record<string, bigint>) {
  const byHash = new Map(
    Object.entries(tokens).map(([token, id]) => [hashApiKeyToken(token), id]),
  );
  mockApiKeyFindUnique.mockImplementation((args) => {
    const hash = (args as { where: { tokenHash: string } }).where.tokenHash;
    const id = byHash.get(hash);
    return Promise.resolve(
      id === undefined ? null : mockVerifiedKeyRow({ id }),
    );
  });
}

// NOTE: budgets are passed in and each limiter gets its own counter so this file cannot spend, or
// fail because of, what another file did (every request in a test process shares one IP key).
const buildApp = (ipBudget: number, keyBudget: number) =>
  new Elysia()
    .use(rateLimitMiddleware(ipBudget, new DefaultContext()))
    .use(apiKeyRateLimitMiddleware(keyBudget, new DefaultContext()))
    .use(authPlugin)
    .get(
      "/api/v1/me",
      async ({ requirePrincipal }) => ({
        via: (await requirePrincipal()).via,
      }),
      { requireScope: "read" },
    )
    .get("/api/health", () => ({ ok: true }));

describe("per-key rate limiting", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("the fourth call with the same key in a minute is 429 with RateLimit-Limit 3", async () => {
    const k1 = generateApiKeyToken();
    knownKeys({ [k1]: BigInt(1) });
    const instance = buildApp(100, 3);

    const seen: Array<[number, string | null, string | null]> = [];
    for (let i = 0; i < 4; i++) {
      const res = await instance.handle(bearer(k1));
      seen.push([
        res.status,
        res.headers.get("RateLimit-Limit"),
        res.headers.get("RateLimit-Remaining"),
      ]);
    }
    expect(seen).toEqual([
      [200, "3", "2"],
      [200, "3", "1"],
      [200, "3", "0"],
      [429, "3", "0"],
    ]);
    const last = await instance.handle(bearer(k1));
    expect(await last.json()).toEqual({ error: expect.any(String) });
  });

  test("a different key on the same IP keeps its own budget", async () => {
    const k1 = generateApiKeyToken();
    const k2 = generateApiKeyToken();
    knownKeys({ [k1]: BigInt(1), [k2]: BigInt(2) });
    const instance = buildApp(100, 3);

    for (let i = 0; i < 4; i++) await instance.handle(bearer(k1));
    const other = await instance.handle(bearer(k2));
    expect(other.status).toBe(200);
    expect(other.headers.get("RateLimit-Limit")).toBe("3");
    expect(other.headers.get("RateLimit-Remaining")).toBe("2");
  });

  test("calls authenticated by a valid key do not spend the IP budget", async () => {
    const k1 = generateApiKeyToken();
    knownKeys({ [k1]: BigInt(1) });
    const instance = buildApp(5, 50);

    const before = await instance.handle(
      new Request("http://localhost/api/health"),
    );
    expect(before.headers.get("RateLimit-Limit")).toBe("5");
    const r0 = Number(before.headers.get("RateLimit-Remaining"));

    for (let i = 0; i < 3; i++) {
      const res = await instance.handle(bearer(k1));
      expect(res.status).toBe(200);
      expect(res.headers.get("RateLimit-Limit")).toBe("50");
    }

    const after = await instance.handle(
      new Request("http://localhost/api/health"),
    );
    expect(after.headers.get("RateLimit-Limit")).toBe("5");
    expect(Number(after.headers.get("RateLimit-Remaining"))).toBe(r0 - 1);
  });

  // NOTE: the point of verifying before exiting the IP bucket: a made-up token must not buy a fresh
  // budget, or the per-IP guard evaporates for anyone willing to send garbage in the header.
  test("an unknown or malformed Bearer stays on the IP budget", async () => {
    knownKeys({});
    const instance = buildApp(5, 50);

    const unknown = await instance.handle(bearer(generateApiKeyToken()));
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get("RateLimit-Limit")).toBe("5");

    const malformed = await instance.handle(bearer("abc"));
    expect(malformed.status).toBe(401);
    expect(malformed.headers.get("RateLimit-Limit")).toBe("5");

    const health = await instance.handle(
      new Request("http://localhost/api/health"),
    );
    expect(health.headers.get("RateLimit-Remaining")).toBe("2");
  });

  // NOTE: the limiter is the FIRST thing that verifies the token (root app, onBeforeHandle), so a
  // lookup failure there is what the client sees. It has to be the retryable 503 the cookie path
  // gives, not a 500 and not a 401 (which would read as "your key is invalid" during an outage).
  test("a database failure while verifying the token answers 503 from the real app", async () => {
    mockApiKeyFindUnique.mockRejectedValue(new Error("connection refused"));
    const res = await app.handle(bearer(generateApiKeyToken()));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: expect.any(String) });
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  // REGRESSION: the plugin calls `skip`/`generator` from its `onError` hook too (that is how a 404
  // and a malformed body get charged), and a rejection thrown from inside an error hook escapes
  // Elysia entirely: measured before the fix, `app.handle()` REJECTED instead of answering. The
  // limiters therefore use a verifier that never rejects. Both error-hook codes are covered,
  // because each reaches that hook by a different route (PARSE before the router's schema, and a
  // path the router does not resolve at all).
  test("a lookup failure inside the limiter's error hook still produces a response", async () => {
    mockApiKeyFindUnique.mockRejectedValue(new Error("connection refused"));
    const token = generateApiKeyToken();

    const malformed = await app.handle(
      new BunRequest("http://localhost/api/v1/agents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "not json",
      }),
    );
    expect([400, 422]).toContain(malformed.status);
    expect(await malformed.json()).toEqual({ error: expect.any(String) });

    const missing = await app.handle(
      new BunRequest("http://localhost/api/v1/does-not-exist", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: expect.any(String) });
  });

  // Asserting on the REAL app is the point: a purpose-built instance would keep passing after
  // someone drops the mount from src/app.ts.
  test("the real app puts key-authenticated requests on API_KEY_RATE_LIMIT_PER_MIN", async () => {
    const k1 = generateApiKeyToken();
    knownKeys({ [k1]: BigInt(1) });
    const res = await app.handle(bearer(k1));
    expect(res.status).toBe(200);
    expect(res.headers.get("RateLimit-Limit")).toBe(
      String(config.rateLimit.apiKeyPerMin),
    );
    expect(config.rateLimit.apiKeyPerMin).not.toBe(config.rateLimit.perMin);
  });
});

// NOTE: config is evaluated once per process, so the boot-time rejections are observed from a child
// process that imports it with the offending value. `bun -e` resolves the tsconfig paths of the
// imported file, so the relative import is enough.
describe("API_KEY_RATE_LIMIT_PER_MIN at boot", () => {
  const boot = (value: string, extra: Record<string, string> = {}) =>
    Bun.spawnSync(["bun", "-e", "await import('./src/config.ts')"], {
      cwd: `${import.meta.dir}/../../..`,
      env: {
        ...process.env,
        RATE_LIMIT_PER_MIN: "300",
        STRICT_RATE_LIMIT_PER_MIN: "10",
        API_KEY_RATE_LIMIT_PER_MIN: value,
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

  test("a zero, negative or non-numeric budget refuses to boot and names the variable", () => {
    for (const value of ["0", "-5", "abc"]) {
      const result = boot(value);
      const output = `${result.stdout}${result.stderr}`;
      expect(`${value}: exit ${result.exitCode}`).not.toBe(`${value}: exit 0`);
      expect(output).toContain("API_KEY_RATE_LIMIT_PER_MIN");
    }
  });

  test("a budget equal to another limiter's is refused, because the plugin would deduplicate them", () => {
    for (const value of ["300", "10", "1000"]) {
      const result = boot(value);
      const output = `${result.stdout}${result.stderr}`;
      expect(`${value}: exit ${result.exitCode}`).not.toBe(`${value}: exit 0`);
      expect(output).toContain("API_KEY_RATE_LIMIT_PER_MIN");
    }
    expect(boot("600").exitCode).toBe(0);
  });
});

// NOTE: #1299 (fullstack-master#952). A request with a valid key skips the global limiter, so the
// headers after it are still the Bearer verification window's. Recording only the global budget
// dropped that window, and a password refusal could then advertise a retry that met another 429.
test("a request with a valid key records the Bearer verification window after the global limiter", async () => {
  const { DeadlineContext, recordSpentIpWindow, spentIpWindows } = await import(
    "@/api/lib/ip-window"
  );
  const { bearerVerifyRateLimitMiddleware, limiterKey } = await import(
    "@/api/middlewares/rateLimit"
  );
  resetPrismaMocks();
  const k1 = generateApiKeyToken();
  knownKeys({ [k1]: BigInt(1) });
  const verify = new DeadlineContext();
  const global = new DeadlineContext();
  const instance = new Elysia()
    .use(bearerVerifyRateLimitMiddleware(1, verify))
    .use(rateLimitMiddleware(100, global))
    .onBeforeHandle(
      { as: "global" },
      recordSpentIpWindow(
        { max: 100, context: global, key: limiterKey },
        { max: 1, context: verify, key: limiterKey },
      ),
    )
    .get("/api/v1/me", ({ set }) => spentIpWindows(set));

  const windows = (await (await instance.handle(bearer(k1))).json()) as Array<{
    limit: string;
  }>;
  expect(windows.map((w) => w.limit)).toEqual(["1"]);
});
