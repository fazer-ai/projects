import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { treaty } from "@elysiajs/eden";
import { Elysia } from "elysia";
import config from "@/config";
import { EDITION } from "@/shared/edition";
import {
  mockCount,
  mockCreate,
  mockFindFirst,
  mockFindUnique,
  mockQueryRaw,
  mockUpdate,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

// NOTE: Drive the real setup state machine via its exported helpers instead of
// stubbing it.
const { authController } = await import("@/api/features/auth/auth.controller");
const { completeSetup, initSetupState } = await import(
  "@/api/features/auth/setup.service"
);

const { authPlugin, LEGACY_COOKIE_NAME } = await import("@/api/lib/auth");

// NOTE: Ported from bunfire#251. The session cookie travels on Bun's native Request: happy-dom's
// drops `Cookie` as a forbidden header (see docs/testing.md), and treaty builds on the global one.
async function mintSessionToken(user: typeof mockUser): Promise<string> {
  const minter = new Elysia()
    .use(authPlugin)
    .post("/mint", ({ setAuthCookie }) =>
      setAuthCookie(user, user.passwordHash ?? null),
    );
  const res = await minter.handle(
    new BunRequest("http://localhost/mint", { method: "POST" }),
  );
  return res.text();
}

async function authedJson(
  method: string,
  path: string,
  body: unknown,
  user: typeof mockUser,
) {
  const token = await mintSessionToken(user);
  const app = new Elysia().use(authController);
  const res = await app.handle(
    new BunRequest(`http://localhost${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        Cookie: `${LEGACY_COOKIE_NAME}=${token}`,
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, data: await res.json() };
}

const createTestClient = () => {
  const app = new Elysia().use(authController);
  return treaty(app);
};

describe("authController", () => {
  // NOTE: `config` is a process-global singleton imported across test files in
  // a single Bun process, so any mutation that escapes this file would leak to
  // others (order-dependent contamination). Snapshot once and restore on exit.
  const originalSignupEnabled = config.signupEnabled;
  const originalSetupTokenRequired = config.setupTokenRequired;

  beforeAll(() => {
    config.signupEnabled = true;
    config.setupTokenRequired = false;
  });

  afterAll(() => {
    config.signupEnabled = originalSignupEnabled;
    config.setupTokenRequired = originalSetupTokenRequired;
  });

  beforeEach(() => {
    resetPrismaMocks();
    // NOTE: Default to "setup done, signup open, no token needed" so the
    // existing happy-path tests pass the gates; tests override as needed.
    config.signupEnabled = true;
    config.setupTokenRequired = false;
    completeSetup();
  });

  // NOTE: fazer-ai/projects#632. The password login is back; the signup and the reset that mail a
  // code are driven against a real database in integration-tests/password-sign-in.test.ts. What is
  // pinned here is the login's one answer for every refusal, and that there is still no password
  // setup route.
  describe("password sign-in", () => {
    const post = (path: string, body: unknown) =>
      new Elysia().use(authController).handle(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    const hash = () =>
      Bun.password.hash("password123", { algorithm: "bcrypt", cost: 4 });

    test("POST /auth/login with the right password signs the person in", async () => {
      mockFindFirst.mockResolvedValue({
        ...mockUser,
        kind: "HUMAN",
        deactivatedAt: null,
        passwordHash: await hash(),
      });

      const response = await post("/auth/login", {
        email: mockUser.email,
        password: "password123",
      });

      // NOTE: no assertion on the cookie itself: happy-dom strips `Set-Cookie` from responses in
      // this suite (docs/testing.md). The verifier reads it over real HTTP.
      expect(response.status).toBe(200);
      expect((await response.json()).user.email).toBe(mockUser.email);
    });

    test("every refusal of POST /auth/login is the same 401", async () => {
      const passwordHash = await hash();
      const cases: Array<[string, typeof mockUser | null, string]> = [
        ["no account", null, "password123"],
        [
          "wrong password",
          { ...mockUser, kind: "HUMAN", deactivatedAt: null, passwordHash },
          "password124",
        ],
        [
          "no password",
          {
            ...mockUser,
            kind: "HUMAN",
            deactivatedAt: null,
            passwordHash: null,
          },
          "password123",
        ],
        [
          "deactivated",
          {
            ...mockUser,
            kind: "HUMAN",
            deactivatedAt: new Date(),
            passwordHash,
          },
          "password123",
        ],
        [
          "an agent",
          { ...mockUser, kind: "AGENT", deactivatedAt: null, passwordHash },
          "password123",
        ],
      ];
      const answers = new Set<string>();
      for (const [label, row, password] of cases) {
        mockFindFirst.mockResolvedValueOnce(row);
        const response = await post("/auth/login", {
          email: mockUser.email,
          password,
        });
        expect(`${label}: ${response.status}`).toBe(`${label}: 401`);
        answers.add(await response.text());
      }
      expect(answers.size).toBe(1);
    });

    // NOTE: Codex r3 on #642. Another site can make the browser POST a form here with no preflight;
    // a session issued for it would sign the visitor into an account that site chose (login CSRF).
    // The password routes take JSON only, which another origin cannot send without CORS.
    test("the password routes refuse a body that is not JSON, and issue no session", async () => {
      mockFindFirst.mockResolvedValue({
        ...mockUser,
        kind: "HUMAN",
        deactivatedAt: null,
        passwordHash: await hash(),
      });
      const app = new Elysia().use(authController);
      const bodies: Array<[string, string]> = [
        [
          "application/x-www-form-urlencoded",
          `email=${encodeURIComponent(mockUser.email ?? "")}&password=password123`,
        ],
        [
          "text/plain",
          JSON.stringify({ email: mockUser.email, password: "password123" }),
        ],
      ];
      for (const [type, body] of bodies) {
        const response = await app.handle(
          new Request("http://localhost/auth/login", {
            method: "POST",
            headers: { "content-type": type },
            body,
          }),
        );
        // NOTE: a urlencoded body parses into the route's fields and is refused for its type; a
        // text/plain one stays a string and fails the schema first. Neither signs anyone in.
        expect(`${type}: ${response.status}`).toBe(
          `${type}: ${type === "text/plain" ? 422 : 415}`,
        );
      }
      for (const path of ["/auth/signup/start", "/auth/password/forgot"]) {
        const response = await app.handle(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `email=${encodeURIComponent("x@example.com")}`,
          }),
        );
        expect(`${path}: ${response.status}`).toBe(`${path}: 415`);
      }
    });

    // NOTE: an unknown address costs a bcrypt compare like a known one, or the time of the answer
    // says which addresses have accounts.
    test("POST /auth/login for an address with no password still runs a password compare", async () => {
      const verify = spyOn(Bun.password, "verify");
      try {
        mockFindFirst.mockResolvedValueOnce(null);
        const response = await post("/auth/login", {
          email: "nobody@example.com",
          password: "password123",
        });
        expect(response.status).toBe(401);
        expect(verify).toHaveBeenCalledTimes(1);
      } finally {
        verify.mockRestore();
      }
    });

    test("POST /auth/signup/start is a 403 while signup is closed", async () => {
      config.signupEnabled = false;
      const response = await post("/auth/signup/start", {
        email: "new@example.com",
      });
      expect(response.status).toBe(403);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    // NOTE: fazer-ai/projects#1021. The password bootstrap is gated by the setup token like Google's.
    test("POST /auth/setup with a wrong setup token creates no admin and sets no cookie", async () => {
      const original = config.setupTokenRequired;
      config.setupTokenRequired = true;
      try {
        mockCount.mockResolvedValue(0);
        await initSetupState();

        const response = await post("/auth/setup", {
          email: "admin@example.com",
          password: "password123",
          setupToken: "not-the-token",
        });

        expect(response.status).toBe(401);
        // NOTE: fazer-ai/projects#1110. The code is what puts the refusal at the token field.
        expect(await response.json()).toEqual({
          code: "invalid_setup_token",
          error: "Invalid or missing setup token",
        });
        expect(response.headers.get("set-cookie")).toBeNull();
        expect(mockCreate).not.toHaveBeenCalled();
      } finally {
        config.setupTokenRequired = original;
      }
    });
  });

  describe("GET /auth/me", () => {
    test("returns null user and providers when not authenticated", async () => {
      const api = createTestClient();
      const response = await api.auth.me.get();

      expect(response.status).toBe(200);
      expect(response.data?.user).toBeNull();
      expect(response.data).toHaveProperty("providers");
    });

    // NOTE: Codex r14 on #642. A `bun set-admin` run while the server waits for setup ends the setup
    // window on the next /auth/me, not on the next restart.
    test("a person created behind the server's back ends the setup window on the next read", async () => {
      mockFindFirst.mockResolvedValue(null as never);
      await initSetupState();
      const api = createTestClient();
      expect((await api.auth.me.get()).data?.setupRequired).toBe(true);

      mockFindFirst.mockResolvedValue({ id: 7n } as never);
      expect((await api.auth.me.get()).data?.setupRequired).toBe(false);
    });

    test("exposes setup and signup flags", async () => {
      config.setupTokenRequired = true;
      config.signupEnabled = false;
      await initSetupState();

      const api = createTestClient();
      const response = await api.auth.me.get();

      expect(response.status).toBe(200);
      expect(response.data).toMatchObject({
        setupRequired: true,
        setupTokenRequired: true,
        signupEnabled: false,
        passwordLoginEnabled: true,
        passwordSignupEnabled: false,
      });
    });

    test("returns default flag values when setup is complete and signup is open", async () => {
      // NOTE: beforeEach already left us in this state (signupEnabled=true,
      // setupTokenRequired=false, completeSetup()); the assertion guards
      // against a future regression that ties the flags to the request user
      // or otherwise breaks the boot-state plumbing.
      const api = createTestClient();
      const response = await api.auth.me.get();

      expect(response.status).toBe(200);
      expect(response.data).toMatchObject({
        setupRequired: false,
        setupTokenRequired: false,
        signupEnabled: true,
      });
    });

    // NOTE: fazer-ai/projects#632. What Settings → Security shows: a password set or not, Google
    // linked or not, read from the row.
    test("signInMethods says whether the signed-in person has a password, a Google identity and two-step verification", async () => {
      const on = new Date("2026-11-01T00:00:00Z");
      const cases: Array<[string | null, string | null, Date | null, object]> =
        [
          [
            "$2b$04$somehash",
            null,
            null,
            { password: true, google: false, twoFactor: false },
          ],
          [
            null,
            "google-sub",
            null,
            { password: false, google: true, twoFactor: false },
          ],
          [
            "$2b$04$somehash",
            null,
            on,
            { password: true, google: false, twoFactor: true },
          ],
        ];
      for (const [passwordHash, googleId, totpEnabledAt, expected] of cases) {
        const user = { ...mockUser, passwordHash, googleId, totpEnabledAt };
        mockFindUnique.mockImplementation(() => Promise.resolve(user));
        const { data } = await authedJson("GET", "/auth/me", undefined, user);
        expect(data.signInMethods).toEqual({
          ...expected,
        });
      }
    });

    test("exposes the server's configured publicUrl, not the request's own origin", async () => {
      // NOTE: this is the field the MCP-command UI (SettingsAgentsPage)
      // reads through AuthContext to build `claude mcp add`
      // commands: it must be the server's own canonical address, never
      // whatever host the request happened to arrive on.
      const originalPublicUrl = config.publicUrl;
      config.publicUrl = "https://canonical.example.com";
      try {
        const api = createTestClient();
        const response = await api.auth.me.get();

        expect(response.status).toBe(200);
        expect(response.data).toMatchObject({
          publicUrl: "https://canonical.example.com",
        });
      } finally {
        config.publicUrl = originalPublicUrl;
      }
    });

    // NOTE: fazer-ai/projects#861. The sign-up, login, /setup and About screens read the links here,
    // before anyone is signed in, and draw nothing for a link that is not set.
    test("carries the terms and privacy links, signed in or not, null when unset", async () => {
      const original = { ...config.legal };
      try {
        config.legal.termsUrl = "https://fazer.ai/termos-projects";
        config.legal.privacyUrl = "https://fazer.ai/privacidade";
        const api = createTestClient();
        const set = await api.auth.me.get();
        expect(set.data).toMatchObject({
          user: null,
          legal: {
            termsUrl: "https://fazer.ai/termos-projects",
            privacyUrl: "https://fazer.ai/privacidade",
          },
        });

        config.legal.termsUrl = null;
        config.legal.privacyUrl = null;
        const unset = await api.auth.me.get();
        expect(unset.data).toMatchObject({
          legal: { termsUrl: null, privacyUrl: null },
        });
      } finally {
        Object.assign(config.legal, original);
      }
    });

    test("says which edition the instance runs, signed in or not", async () => {
      const api = createTestClient();
      const response = await api.auth.me.get();
      expect(response.data).toMatchObject({ user: null, edition: EDITION });
    });
  });

  describe("POST /auth/logout", () => {
    test("logs out successfully", async () => {
      const api = createTestClient();
      const response = await api.auth.logout.post();

      expect(response.status).toBe(200);
      expect(response.data).toHaveProperty("success", true);
    });
  });

  describe("PATCH /auth/me", () => {
    // NOTE: Not the default mock id (1): the write must target the session's own row, and id 1 is
    // what a hardcoded id would also hit.
    const sessionUser = { ...mockUser, id: BigInt(7), name: "Marina" };

    const primeSessionRow = () => {
      mockFindUnique.mockResolvedValue(sessionUser);
      // NOTE: the `SELECT ... FOR UPDATE` preimage `updateOwnProfile` reads under the row lock.
      mockQueryRaw.mockResolvedValueOnce([
        sessionUser as unknown as Record<string, number>,
      ]);
    };

    test("rejects an anonymous request", async () => {
      const api = createTestClient();
      const response = await api.auth.me.patch({ name: "Marina" });

      expect(response.status).toBe(401);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    test("updates the name, trimmed", async () => {
      primeSessionRow();
      mockUpdate.mockResolvedValueOnce({
        ...sessionUser,
        name: "Marina Souza",
      });

      const res = await authedJson(
        "PATCH",
        "/auth/me",
        { name: "  Marina Souza  " },
        sessionUser,
      );

      expect(res.status).toBe(200);
      expect(res.data.user).toMatchObject({ id: "7", name: "Marina Souza" });
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: BigInt(7) },
          data: { name: "Marina Souza" },
        }),
      );
    });

    test("a blank name clears it", async () => {
      primeSessionRow();
      mockUpdate.mockResolvedValueOnce({ ...sessionUser, name: null });

      const res = await authedJson(
        "PATCH",
        "/auth/me",
        { name: "   " },
        sessionUser,
      );

      expect(res.status).toBe(200);
      expect(res.data.user.name).toBeNull();
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: BigInt(7) },
          data: { name: null },
        }),
      );
    });
  });
});

// fazer-ai/projects#63: without GOOGLE_CLIENT_ID the `/google` route must not exist, so a client gets
// Elysia's 404 before any handler runs. It answered 500 instead ("Google OAuth is not configured"):
// the route was registered either way. `config` is resolved at module scope and this process pins a
// client id (tests/setup.ts), so each case boots the controller in a fresh process.
describe("POST /auth/google follows GOOGLE_CLIENT_ID (#63)", () => {
  const signIn = async (googleClientId: string) => {
    const proc = Bun.spawn(
      [
        "bun",
        "--eval",
        `const { Elysia } = await import("elysia");
const { authController } = await import("./src/api/features/auth/auth.controller.ts");
const response = await new Elysia().use(authController).handle(
  new Request("http://localhost/auth/google", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential: "not-a-google-token" }),
  }),
);
console.log(response.status);
process.exit(0);`,
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "development",
          LOG_LEVEL: "silent",
          GOOGLE_CLIENT_ID: googleClientId,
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
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    return Number(stdout.trim().split("\n").at(-1));
  };

  test("without a client id the route is not registered: 404", async () => {
    expect(await signIn("")).toBe(404);
  });

  test("with a client id the route is registered and refuses a token Google did not sign: 401", async () => {
    expect(await signIn("fictitious-client.apps.googleusercontent.com")).toBe(
      401,
    );
  });
});
