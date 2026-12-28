import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { serializeCookie } from "elysia/cookies";
import type { UserRole } from "@/../generated/prisma/client";
import { authPlugin, LEGACY_COOKIE_NAME } from "@/api/lib/auth";
import { verifiedSessionUserIdForLimiter } from "@/api/lib/session-request";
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

const originalEnv = config.env;

function useEnv(env: "development" | "production") {
  (config as { env: string }).env = env;
}

beforeEach(() => {
  mockPrisma.user.findUnique.mockClear();
});

afterEach(() => {
  (config as { env: string }).env = originalEnv;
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

describe("during the transition release the old name is the session", () => {
  test("a new-name cookie left without the old one (signed out by the previous release) signs nobody in and is cleared", async () => {
    useEnv("production");
    const { token } = await login();

    const response = await app().handle(
      withCookies("/me", { "__Host-projects_session": token }),
    );
    const body = await response.json();

    expect(body.userId).toBeNull();
    const line = lineFor(body.setCookie, "__Host-projects_session");
    expect(line?.startsWith("__Host-projects_session=;")).toBe(true);
    expect(attributes(line ?? "")).toEqual(
      expect.arrayContaining(["max-age=0", "path=/", "secure"]),
    );
  });

  test("the per-person rate limiter does not count a new-name cookie left without the old one", async () => {
    useEnv("production");
    const { token } = await login();

    const userId = await verifiedSessionUserIdForLimiter(
      withCookies("/x", { "__Host-projects_session": token }),
    );

    expect(userId).toBeNull();
  });
});

describe("a session signed in before the rename", () => {
  for (const env of ["production", "development"] as const) {
    test(`a request with only the old cookie signs in, gets the new one and keeps the old (${env})`, async () => {
      useEnv(env);
      const { token } = await login();
      const current =
        env === "production" ? "__Host-projects_session" : "projects_session";

      const response = await app().handle(
        withCookies("/me", { [LEGACY_COOKIE_NAME]: token }),
      );
      const body = await response.json();

      expect(body.userId).toBe("1");
      const moved = lineFor(body.setCookie, current);
      expect(moved?.startsWith(`${current}=${token};`)).toBe(true);
      expect(attributes(moved ?? "")).toContain("path=/");
      // NOTE: a replica of the previous release still reads only the old name (rolling update,
      // rollback), so the old cookie is not cleared.
      expect(lineFor(body.setCookie, LEGACY_COOKIE_NAME)).toBeUndefined();
    });
  }

  test("an old cookie with an invalid token signs nobody in and is not copied", async () => {
    useEnv("production");

    const response = await app().handle(
      withCookies("/me", { [LEGACY_COOKIE_NAME]: "not-a-jwt" }),
    );
    const body = await response.json();

    expect(body.userId).toBeNull();
    expect(lineFor(body.setCookie, "__Host-projects_session")).toBeUndefined();
  });

  test("with both cookies holding different tokens the old one signs in and the new one is overwritten with it", async () => {
    useEnv("production");
    const { token } = await login();

    const response = await app().handle(
      withCookies("/me", {
        "__Host-projects_session": "stale",
        [LEGACY_COOKIE_NAME]: token,
      }),
    );
    const body = await response.json();

    expect(body.userId).toBe("1");
    expect(
      lineFor(body.setCookie, "__Host-projects_session")?.startsWith(
        `__Host-projects_session=${token};`,
      ),
    ).toBe(true);
    expect(lineFor(body.setCookie, LEGACY_COOKIE_NAME)).toBeUndefined();
  });

  test("with a valid new cookie and an invalid old one nobody is signed in", async () => {
    useEnv("production");
    const { token } = await login();

    const response = await app().handle(
      withCookies("/me", {
        "__Host-projects_session": token,
        [LEGACY_COOKIE_NAME]: "stale",
      }),
    );
    const body = await response.json();

    expect(body.userId).toBeNull();
  });

  test("the per-person rate limiter counts the old cookie as the person's", async () => {
    useEnv("production");
    const { token } = await login();

    const userId = await verifiedSessionUserIdForLimiter(
      withCookies("/x", { [LEGACY_COOKIE_NAME]: token }),
    );

    expect(userId).toBe("1");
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
});
