import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { serializeCookie } from "elysia/cookies";
import type { UserRole } from "@/../generated/prisma/client";
import config from "@/config";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#693. happy-dom strips `Set-Cookie` from a Response (docs/testing.md), so
// each route returns the header lines Elysia itself would send, from its own serializer over the
// cookies the request set: the exact strings that reach the browser.

const mockUser = {
  id: BigInt(1),
  handle: "test",
  kind: "HUMAN",
  email: "test@example.com",
  name: null as string | null,
  passwordHash: "$2b$10$hashedpassword",
  role: "USER" as UserRole,
  googleId: null as string | null,
  deactivatedAt: null as Date | null,
};

const mockPrisma = {
  user: {
    findUnique: mock(
      (): Promise<typeof mockUser | null> => Promise.resolve(mockUser),
    ),
  },
};

await stubModule("@/api/lib/prisma", { default: mockPrisma });

const { authPlugin, LEGACY_COOKIE_NAME } = await import("@/api/lib/auth");
const { verifiedSessionUserIdForLimiter } = await import(
  "@/api/lib/session-request"
);

const original = { env: config.env, publicUrl: config.publicUrl };

function useEnv(
  env: "development" | "production",
  publicUrl = env === "production"
    ? "https://projects.example.com"
    : "http://localhost:3000",
) {
  Object.assign(config, { env, publicUrl });
}

beforeEach(() => {
  mockPrisma.user.findUnique.mockClear();
});

afterEach(() => {
  Object.assign(config, original);
});

function setCookieLines(cookie: unknown): string[] {
  const lines = serializeCookie(
    cookie as Parameters<typeof serializeCookie>[0],
  );
  if (!lines) return [];
  return Array.isArray(lines) ? lines : [lines];
}

function app() {
  return new Elysia()
    .use(authPlugin)
    .post("/login", async ({ setAuthCookie, set }) => {
      const token = await setAuthCookie(mockUser, mockUser.passwordHash);
      return { token, setCookie: setCookieLines(set.cookie) };
    })
    .get("/me", async ({ getAuthUser, set }) => {
      const user = await getAuthUser();
      return {
        userId: user ? user.id.toString() : null,
        setCookie: setCookieLines(set.cookie),
      };
    })
    .post("/logout", ({ clearAuthCookie, set }) => {
      clearAuthCookie();
      return { setCookie: setCookieLines(set.cookie) };
    });
}

async function login(): Promise<{ token: string; setCookie: string[] }> {
  const response = await app().handle(
    new Request("http://localhost/login", { method: "POST" }),
  );
  return response.json();
}

function withCookies(
  path: string,
  cookies: Record<string, string>,
  method = "GET",
) {
  const header = Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  return new BunRequest(`http://localhost${path}`, {
    method,
    headers: { Cookie: header },
  });
}

function lineFor(lines: string[], name: string): string | undefined {
  return lines.find((line) => line.startsWith(`${name}=`));
}

function attributes(line: string): string[] {
  return line
    .split(";")
    .slice(1)
    .map((part) => part.trim().toLowerCase());
}

describe("the session cookie's name", () => {
  test("in production it is __Host- prefixed, Secure, Path=/ and has no Domain", async () => {
    useEnv("production");
    const { token, setCookie } = await login();

    const line = lineFor(setCookie, "__Host-projects_session");
    expect(line).toBe(
      `__Host-projects_session=${token}; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
    expect(attributes(line ?? "").some((a) => a.startsWith("domain"))).toBe(
      false,
    );
    expect(lineFor(setCookie, "projects_session")).toBeUndefined();
  });

  test("for one release a sign-in also writes the old name, so a replica of the previous release reads it", async () => {
    useEnv("production");
    const { token, setCookie } = await login();

    expect(lineFor(setCookie, LEGACY_COOKIE_NAME)).toBe(
      `${LEGACY_COOKIE_NAME}=${token}; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
  });

  // NOTE: Safari drops a `__Host-` cookie at http://localhost, so there the image would never keep the
  // session.
  test("the production image at a plain HTTP address uses the name with no prefix, and signs in with it", async () => {
    useEnv("production", "http://localhost:3000");
    const { token, setCookie } = await login();
    expect(lineFor(setCookie, "projects_session")).toBe(
      `projects_session=${token}; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
    expect(setCookie.some((l) => l.startsWith("__Host-"))).toBe(false);
    const response = await app().handle(
      withCookies("/me", { projects_session: token }),
    );
    expect((await response.json()).userId).toBe("1");
  });

  test("in development it has no prefix and is not Secure", async () => {
    useEnv("development");
    const { token, setCookie } = await login();

    const line = lineFor(setCookie, "projects_session");
    expect(line).toBe(
      `projects_session=${token}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`,
    );
    expect(setCookie.some((l) => l.startsWith("__Host-"))).toBe(false);
  });

  test("a request with both names holding the same token signs in and rewrites neither", async () => {
    useEnv("production");
    const { token } = await login();

    const response = await app().handle(
      withCookies("/me", {
        "__Host-projects_session": token,
        [LEGACY_COOKIE_NAME]: token,
      }),
    );
    const body = await response.json();

    expect(body.userId).toBe("1");
    expect(body.setCookie).toEqual([]);
  });

  test("a request with no session cookie at all gets no Set-Cookie", async () => {
    useEnv("production");

    const response = await app().handle(withCookies("/me", { theme: "dark" }));
    const body = await response.json();

    expect(body.userId).toBeNull();
    expect(body.setCookie).toEqual([]);
  });
});

// NOTE: fazer-ai/projects#876. The old name has no `__Host-` prefix, so another application of the same
// domain can plant it: nothing reads it.
describe("only the session cookie is the session", () => {
  const me = async (cookies: Record<string, string>) =>
    (await app().handle(withCookies("/me", cookies))).json();
  const limited = (cookies: Record<string, string>) =>
    verifiedSessionUserIdForLimiter(withCookies("/x", cookies));

  for (const env of ["production", "development"] as const) {
    const current =
      env === "production" ? "__Host-projects_session" : "projects_session";

    test(`alone it signs in, for the rate limiter too, and is not written again (${env})`, async () => {
      useEnv(env);
      const { token } = await login();
      const body = await me({ [current]: token });
      expect(body.userId).toBe("1");
      expect(body.setCookie).toEqual([]);
      expect(await limited({ [current]: token })).toBe("1");
    });

    test(`a request with only the old cookie is signed out and gets no cookie (${env})`, async () => {
      useEnv(env);
      const { token } = await login();
      const body = await me({ [LEGACY_COOKIE_NAME]: token });
      expect(body.userId).toBeNull();
      expect(body.setCookie).toEqual([]);
      expect(await limited({ [LEGACY_COOKIE_NAME]: token })).toBeNull();
    });

    test(`an old cookie beside it changes nothing, whichever of the two is bad (${env})`, async () => {
      useEnv(env);
      const { token } = await login();
      const good = { [current]: token, [LEGACY_COOKIE_NAME]: "planted" };
      expect((await me(good)).userId).toBe("1");
      expect(await limited(good)).toBe("1");
      const bad = { [current]: "stale", [LEGACY_COOKIE_NAME]: token };
      const body = await me(bad);
      expect(body.userId).toBeNull();
      expect(body.setCookie).toEqual([]);
      expect(await limited(bad)).toBeNull();
    });
  }

  test("in production the name with no prefix is not the session", async () => {
    useEnv("production");
    const { token } = await login();
    expect((await me({ projects_session: token })).userId).toBeNull();
  });
});

describe("signing out", () => {
  test("clears both names with Path=/, and Secure in production", async () => {
    useEnv("production");
    const { token } = await login();

    const response = await app().handle(
      withCookies(
        "/logout",
        { "__Host-projects_session": token, [LEGACY_COOKIE_NAME]: token },
        "POST",
      ),
    );
    const { setCookie } = await response.json();

    for (const name of ["__Host-projects_session", LEGACY_COOKIE_NAME]) {
      const line = lineFor(setCookie, name);
      expect(line?.startsWith(`${name}=;`)).toBe(true);
      expect(attributes(line ?? "")).toEqual(
        expect.arrayContaining(["max-age=0", "path=/", "secure"]),
      );
    }
  });

  test.each([
    ["only the session cookie", { "__Host-projects_session": "x" }],
    ["only the old one", { [LEGACY_COOKIE_NAME]: "x" }],
  ])("a sign-out with %s expires both names", async (_name, cookies) => {
    useEnv("production");
    const response = await app().handle(
      withCookies("/logout", cookies, "POST"),
    );
    const { setCookie } = await response.json();
    for (const name of ["__Host-projects_session", LEGACY_COOKIE_NAME])
      expect(lineFor(setCookie, name)).toStartWith(`${name}=; Max-Age=0;`);
  });

  test("a sign-out that carried neither, as another site's form sends it, expires nothing", async () => {
    useEnv("production");
    const response = await app().handle(withCookies("/logout", {}, "POST"));
    const { setCookie } = await response.json();
    expect(setCookie).toEqual([]);
  });
});
