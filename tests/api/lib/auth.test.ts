import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Elysia } from "elysia";
import { SignJWT } from "jose";
import type { UserRole } from "@/../generated/prisma/client";
import { authPlugin, LEGACY_COOKIE_NAME } from "@/api/lib/auth";
import config from "@/config";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: happy-dom's Request drops `Cookie` as a forbidden request header, so
// every request that must carry a session is built with Bun's native Request,
// captured in tests/happy-dom.ts before happy-dom replaces the global. With the
// spec Request the header silently vanishes and the "invalid token" cases below
// pass for the wrong reason: no cookie at all. See docs/testing.md.
function cookieRequest(
  url: string,
  token: string,
  init: RequestInit = {},
): Request {
  return new BunRequest(url, {
    ...init,
    headers: { ...init.headers, Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
  });
}

const mockUser = {
  id: BigInt(1),
  email: "test@example.com",
  name: null as string | null,
  passwordHash: "$2b$10$hashedpassword",
  role: "USER" as UserRole,
  googleId: null as string | null,
};

const mockPrisma = {
  user: {
    findUnique: mock(
      (): Promise<typeof mockUser | null> => Promise.resolve(null),
    ),
  },
};

await stubModule("@/api/lib/prisma", {
  default: mockPrisma,
});

function base64urlToBase64(input: string): string {
  const replaced = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (replaced.length % 4)) % 4;
  return replaced + "=".repeat(padLen);
}

describe("authPlugin", () => {
  beforeEach(() => {
    // NOTE: mockClear preserves the default Promise.resolve(null) stub; using
    // mockReset here would strip it and later tests would receive `undefined`
    // from findUnique() instead of a Prisma-shaped async result.
    mockPrisma.user.findUnique.mockClear();
  });

  describe("setAuthCookie", () => {
    test("returns valid JWT token with correct structure", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .post("/test-set-cookie", async ({ setAuthCookie }) => {
          const token = await setAuthCookie(mockUser);
          return { token };
        });

      const response = await app.handle(
        new Request("http://localhost/test-set-cookie", { method: "POST" }),
      );

      expect(response.status).toBe(200);
      // NOTE: happy-dom (registered via tests/happy-dom.ts) strips `Set-Cookie`
      // from Response headers as a forbidden response header. The cookie
      // side effect is therefore only observable indirectly through the
      // JWT returned by `setAuthCookie`, which we assert below.
      const data = await response.json();
      expect(data.token).toBeDefined();
      expect(typeof data.token).toBe("string");

      const parts = data.token.split(".");
      expect(parts).toHaveLength(3);

      const payload = JSON.parse(atob(base64urlToBase64(parts[1])));
      expect(payload.userId).toBe(mockUser.id.toString());
      expect(payload.email).toBe(mockUser.email);
      expect(payload.role).toBe(mockUser.role);
    });

    test("includes expiration in JWT token", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .post("/test-set-cookie", async ({ setAuthCookie }) => {
          const token = await setAuthCookie(mockUser);
          return { token };
        });

      const response = await app.handle(
        new Request("http://localhost/test-set-cookie", { method: "POST" }),
      );

      const data = await response.json();
      const parts = data.token.split(".");
      const payload = JSON.parse(atob(base64urlToBase64(parts[1])));

      expect(payload.exp).toBeDefined();
      expect(payload.iat).toBeDefined();
      expect(payload.exp).toBeGreaterThan(payload.iat);
    });
  });

  describe("clearAuthCookie", () => {
    test("executes without error", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .post("/test-clear-cookie", ({ clearAuthCookie }) => {
          clearAuthCookie();
          return { success: true };
        });

      const response = await app.handle(
        cookieRequest("http://localhost/test-clear-cookie", "some_token", {
          method: "POST",
        }),
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
    });
  });

  describe("getAuthUser", () => {
    test("returns null when no cookie present", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .get("/test-get-user", async ({ getAuthUser }) => {
          const user = await getAuthUser();
          return { user };
        });

      const response = await app.handle(
        new Request("http://localhost/test-get-user"),
      );

      const data = await response.json();
      expect(data.user).toBeNull();
    });

    test("returns null for invalid token", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .get("/test-get-user", async ({ getAuthUser }) => {
          const user = await getAuthUser();
          return { user };
        });

      const response = await app.handle(
        cookieRequest("http://localhost/test-get-user", "invalid_token"),
      );

      const data = await response.json();
      expect(data.user).toBeNull();
    });

    test("returns null for malformed JWT", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .get("/test-get-user", async ({ getAuthUser }) => {
          const user = await getAuthUser();
          return { user };
        });

      const response = await app.handle(
        cookieRequest(
          "http://localhost/test-get-user",
          "not.a.valid.jwt.token",
        ),
      );

      const data = await response.json();
      expect(data.user).toBeNull();
    });
  });

  describe("requireAuth macro", () => {
    test("rejects unauthenticated requests with 401", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .get("/protected", () => ({ message: "secret data" }), {
          requireAuth: true,
        });

      const response = await app.handle(
        new Request("http://localhost/protected"),
      );

      expect(response.status).toBe(401);
      const data = await response.json();
      expect(data.error).toBe("Unauthorized");
    });

    test("rejects requests with invalid token with 401", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .get("/protected", () => ({ message: "secret data" }), {
          requireAuth: true,
        });

      const response = await app.handle(
        cookieRequest("http://localhost/protected", "invalid"),
      );

      expect(response.status).toBe(401);
    });
  });

  describe("requireOperator macro", () => {
    test("rejects unauthenticated users with 401", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .get("/admin", () => ({ message: "admin data" }), {
          requireOperator: true,
        });

      const response = await app.handle(new Request("http://localhost/admin"));

      expect(response.status).toBe(401);
      const data = await response.json();
      expect(data.error).toBe("Unauthorized");
    });

    test("rejects requests with invalid token with 401", async () => {
      const app = new Elysia()
        .use(authPlugin)
        .get("/admin", () => ({ message: "admin data" }), {
          requireOperator: true,
        });

      const response = await app.handle(
        cookieRequest("http://localhost/admin", "invalid"),
      );

      expect(response.status).toBe(401);
    });
  });

  // The suite above only ever asserted rejections, which is also what happens
  // when the cookie never arrives — so it stayed green while proving nothing.
  // These mint a real session through setAuthCookie and send it back.
  describe("authenticated session", () => {
    // A canary for the helper itself: if someone swaps cookieRequest back to
    // the spec Request, this fails instead of the whole group going vacuous.
    test("the request actually carries the cookie", () => {
      const request = cookieRequest("http://localhost/x", "abc");

      expect(request.headers.get("cookie")).toBe(`${LEGACY_COOKIE_NAME}=abc`);
    });

    async function mintToken(role: "USER" | "ADMIN"): Promise<string> {
      const app = new Elysia()
        .use(authPlugin)
        .post("/login", async ({ setAuthCookie }) => ({
          token: await setAuthCookie(
            { ...mockUser, role },
            mockUser.passwordHash,
          ),
        }));

      const response = await app.handle(
        new Request("http://localhost/login", { method: "POST" }),
      );

      return (await response.json()).token;
    }

    function userApp() {
      return new Elysia()
        .use(authPlugin)
        .get("/test-get-user", async ({ getAuthUser }) => {
          const user = await getAuthUser();
          // NOTE: project to a serializable shape — `id` is a bigint, which
          // JSON.stringify refuses.
          return {
            user: user && {
              id: user.id.toString(),
              email: user.email,
              role: user.role,
            },
          };
        });
    }

    test("getAuthUser resolves the signed-in user", async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(mockUser);
      const token = await mintToken("USER");

      const response = await userApp().handle(
        cookieRequest("http://localhost/test-get-user", token),
      );

      const data = await response.json();
      expect(data.user).toEqual({
        id: "1",
        email: "test@example.com",
        role: "USER",
      });
      expect(mockPrisma.user.findUnique).toHaveBeenCalledTimes(1);
    });

    test("getAuthUser returns null when the token's user is gone", async () => {
      const token = await mintToken("USER");

      const response = await userApp().handle(
        cookieRequest("http://localhost/test-get-user", token),
      );

      expect((await response.json()).user).toBeNull();
    });

    test("requireAuth admits a valid session", async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(mockUser);
      const token = await mintToken("USER");
      const app = new Elysia()
        .use(authPlugin)
        .get("/protected", () => ({ message: "secret data" }), {
          requireAuth: true,
        });

      const response = await app.handle(
        cookieRequest("http://localhost/protected", token),
      );

      expect(response.status).toBe(200);
      expect((await response.json()).message).toBe("secret data");
    });

    test("requireOperator rejects a non-admin session with 403", async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(mockUser);
      const token = await mintToken("USER");
      const app = new Elysia()
        .use(authPlugin)
        .get("/admin", () => ({ message: "admin data" }), {
          requireOperator: true,
        });

      const response = await app.handle(
        cookieRequest("http://localhost/admin", token),
      );

      expect(response.status).toBe(403);
      expect((await response.json()).error).toBe("Forbidden");
    });

    test("requireOperator admits an admin session", async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        ...mockUser,
        role: "ADMIN",
      });
      const token = await mintToken("ADMIN");
      const app = new Elysia()
        .use(authPlugin)
        .get("/admin", () => ({ message: "admin data" }), {
          requireOperator: true,
        });

      const response = await app.handle(
        cookieRequest("http://localhost/admin", token),
      );

      expect(response.status).toBe(200);
      expect((await response.json()).message).toBe("admin data");
    });
  });

  // NOTE: fazer-ai/projects#632. A session is bound to the password it was signed under, so a reset
  // revokes every session signed before it; and a token from before sessions carried the binding
  // reads as signed for an account without a password.
  describe("the session's password binding", () => {
    async function mintWith(passwordHash?: string | null): Promise<string> {
      const app = new Elysia()
        .use(authPlugin)
        .post("/login", async ({ setAuthCookie }) => ({
          token: await setAuthCookie(mockUser, passwordHash),
        }));
      const response = await app.handle(
        new Request("http://localhost/login", { method: "POST" }),
      );
      return (await response.json()).token;
    }

    async function signedInAs(token: string, row: typeof mockUser) {
      mockPrisma.user.findUnique.mockResolvedValueOnce(row);
      const app = new Elysia()
        .use(authPlugin)
        .get("/me", async ({ getAuthUser }) => ({
          signedIn: (await getAuthUser()) !== null,
        }));
      const response = await app.handle(
        cookieRequest("http://localhost/me", token),
      );
      return (await response.json()).signedIn as boolean;
    }

    test("a session signed under one password is refused once the account has another", async () => {
      const token = await mintWith("$2b$10$old");
      expect(
        await signedInAs(token, { ...mockUser, passwordHash: "$2b$10$old" }),
      ).toBe(true);
      expect(
        await signedInAs(token, { ...mockUser, passwordHash: "$2b$10$new" }),
      ).toBe(false);
    });

    test("a session of an account without a password dies when one is set", async () => {
      const token = await mintWith(null);
      expect(
        await signedInAs(token, {
          ...mockUser,
          passwordHash: null as unknown as string,
        }),
      ).toBe(true);
      expect(await signedInAs(token, mockUser)).toBe(false);
    });

    test("a token from before the binding is read as signed for no password", async () => {
      const legacy = await new SignJWT({
        userId: "1",
        email: mockUser.email,
        role: "USER",
      })
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("1h")
        .sign(new TextEncoder().encode(config.jwtSecret));
      expect(
        await signedInAs(legacy, {
          ...mockUser,
          passwordHash: null as unknown as string,
        }),
      ).toBe(true);
      expect(await signedInAs(legacy, mockUser)).toBe(false);
    });

    test("left out, the hash is read from the account, so a Google sign-in follows its password", async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        ...mockUser,
        passwordHash: "$2b$10$current",
      });
      const token = await mintWith();
      expect(
        await signedInAs(token, {
          ...mockUser,
          passwordHash: "$2b$10$current",
        }),
      ).toBe(true);
    });
  });
});
