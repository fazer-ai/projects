import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { treaty } from "@elysiajs/eden";
import { Elysia } from "elysia";
import config from "@/config";
import {
  mockCount,
  mockCreate,
  mockFindFirst,
  mockFindUnique,
  mockUpdate,
  mockUpdateMany,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";
import { stubModule } from "@/tests/utils/stub-module";

await setupPrismaMock();

const mockJwtVerify = mock(() => Promise.resolve({ payload: {} as unknown }));

// NOTE: The rest of jose stays real: the POST /auth/google tests below go through the controller,
// whose session cookie is signed with SignJWT.
await stubModule("jose", {
  createRemoteJWKSet: () => null,
  jwtVerify: mockJwtVerify,
});

const { default: logger } = await import("@/api/lib/logger");
const {
  verifyGoogleIdToken,
  upsertGoogleUser,
  GoogleEmailNotVerifiedError,
  GoogleEmailNotAllowedError,
  GoogleIdMismatchError,
  GoogleRegistrationDisabledError,
  GoogleSetupTokenInvalidError,
} = await import("@/api/features/auth/google.service");

// NOTE: Use the real setup state machine, driven through its exported helpers.
const { completeSetup, initSetupState, isSetupRequired } = await import(
  "@/api/features/auth/setup.service"
);

const { authController } = await import("@/api/features/auth/auth.controller");

const originalSignupEnabled = config.signupEnabled;

describe("google.service", () => {
  beforeEach(() => {
    resetPrismaMocks();
    mockJwtVerify.mockReset();
    // NOTE: Default to "setup done, signup open" so the existing creation tests
    // pass the registration gate; specific tests override these.
    completeSetup();
    config.signupEnabled = true;
  });

  afterEach(() => {
    config.signupEnabled = originalSignupEnabled;
  });

  describe("verifyGoogleIdToken", () => {
    test("returns normalized profile from valid JWT payload", async () => {
      mockJwtVerify.mockResolvedValueOnce({
        payload: {
          sub: "google-sub-123",
          email: "user@example.com",
          email_verified: true,
          name: "Jane Doe",
        },
      });

      const profile = await verifyGoogleIdToken("header.payload.sig");

      expect(profile).toEqual({
        sub: "google-sub-123",
        email: "user@example.com",
        emailVerified: true,
        name: "Jane Doe",
        picture: null,
      });
    });

    // NOTE: fazer-ai/projects#208. The claim lands in an `<img src>` every colleague's browser
    // loads, so only an https URL is kept; anything else reads as "no picture".
    test("keeps an https picture claim on Google's picture hosts and nulls anything else", async () => {
      const long = (length: number) => {
        const prefix = "https://lh3.googleusercontent.com/a-/";
        return `${prefix}${"a".repeat(length - prefix.length)}`;
      };
      const picture = "https://lh3.googleusercontent.com/a/ACg8oc=s96-c";
      const other = "https://lh5.googleusercontent.com/a/ACg8oc=s96-c";
      const cases: Array<[unknown, string | null]> = [
        [picture, picture],
        [other, other],
        // NOTE: a host the CSP would block stores null, so the avatar is initials, not blocked.
        ["https://example.com/a.png", null],
        ["https://lh3.googleusercontent.com.evil.test/a.png", null],
        [undefined, null],
        [42, null],
        ["", null],
        ["not a url", null],
        ["http://lh3.googleusercontent.com/a/x", null],
        ["data:image/png;base64,AAAA", null],
        ["javascript:alert(1)", null],
        // NOTE: fazer-ai/projects#239. A custom photo's URL runs to about 1,900 characters and
        // Google's may grow past the old 2,048 cap, so up to 8,192 is kept and longer is refused.
        [long(2100), long(2100)],
        [long(8192), long(8192)],
        [long(8193), null],
      ];
      for (const [claim, expected] of cases) {
        mockJwtVerify.mockResolvedValueOnce({
          payload: {
            sub: "sub",
            email: "user@example.com",
            email_verified: true,
            ...(claim === undefined ? {} : { picture: claim }),
          },
        });
        const profile = await verifyGoogleIdToken("credential");
        expect(profile.picture).toBe(expected);
      }
    });

    test("emailVerified is false when claim is missing", async () => {
      mockJwtVerify.mockResolvedValueOnce({
        payload: {
          sub: "sub",
          email: "user@example.com",
        },
      });

      const profile = await verifyGoogleIdToken("credential");
      expect(profile.emailVerified).toBe(false);
    });

    test("throws when sub is missing", async () => {
      mockJwtVerify.mockResolvedValueOnce({
        payload: { email: "user@example.com", email_verified: true },
      });

      await expect(verifyGoogleIdToken("credential")).rejects.toThrow(
        /missing required claims/,
      );
    });

    test("propagates errors from jwtVerify", async () => {
      mockJwtVerify.mockRejectedValueOnce(new Error("signature failed"));

      await expect(verifyGoogleIdToken("bad")).rejects.toThrow(
        /signature failed/,
      );
    });
  });

  describe("upsertGoogleUser", () => {
    const baseProfile = {
      sub: "google-sub-123",
      email: "user@example.com",
      emailVerified: true,
      name: "Jane Doe",
    };

    test("returns existing user when googleId matches", async () => {
      const existing = { ...mockUser, googleId: "google-sub-123" };
      mockFindUnique.mockResolvedValueOnce(existing);

      const result = await upsertGoogleUser(baseProfile);

      // NOTE: `deactivatedAt` is read to refuse a deactivated account and dropped from the result.
      const { deactivatedAt: _ignored, ...expected } = existing;
      expect(result).toEqual(expected);
      expect(mockFindFirst).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    test("links googleId to existing user when email matches and is verified", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce({ ...mockUser });
      mockUpdateMany.mockResolvedValueOnce({ count: 1 });
      mockFindUnique.mockResolvedValueOnce({
        ...mockUser,
        googleId: "google-sub-123",
      });

      const result = await upsertGoogleUser(baseProfile);

      expect(mockUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: mockUser.id, googleId: null },
          data: { googleId: "google-sub-123" },
        }),
      );
      expect(result.id).toBe(mockUser.id);
    });

    // NOTE: `bun set-admin <email>` pre-creates the row with no credential at all (fazer-ai/projects#75):
    // the operator named this address, and Google's verified email is the only proof of it there is
    // now that no password exists, so the first Google sign-in claims the row like any other.
    test("links a set-admin ADMIN that has never signed in, keeping its id and role", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce({
        ...mockUser,
        id: BigInt(42),
        role: "ADMIN",
        passwordHash: null,
        lastLoginAt: null,
      });
      mockUpdateMany.mockResolvedValueOnce({ count: 1 });
      mockFindUnique.mockResolvedValueOnce({
        ...mockUser,
        id: BigInt(42),
        role: "ADMIN",
        googleId: "google-sub-123",
      });

      const result = await upsertGoogleUser(baseProfile);

      expect(mockUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: BigInt(42), googleId: null },
          data: { googleId: "google-sub-123" },
        }),
      );
      expect(result.id).toBe(BigInt(42));
      expect(result.role).toBe("ADMIN");
      expect(mockCreate).not.toHaveBeenCalled();
    });

    // NOTE: the production admin was created by the password /setup before sign-in became Google only.
    // Same address, same row: the leftover hash neither blocks the link nor gets a new account made.
    test("links an ADMIN created by the old password setup, keeping its id and role", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce({
        ...mockUser,
        id: BigInt(7),
        role: "ADMIN",
        passwordHash: "$2b$10$legacyhash",
        lastLoginAt: new Date("2026-01-01"),
      });
      mockUpdateMany.mockResolvedValueOnce({ count: 1 });
      mockFindUnique.mockResolvedValueOnce({
        ...mockUser,
        id: BigInt(7),
        role: "ADMIN",
        googleId: "google-sub-123",
      });

      const result = await upsertGoogleUser(baseProfile);

      expect(result.id).toBe(BigInt(7));
      expect(result.role).toBe("ADMIN");
      expect(mockCreate).not.toHaveBeenCalled();
    });

    test("rejects when linking races and a parallel sign-in already wrote a different googleId", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce({ ...mockUser });
      mockUpdateMany.mockResolvedValueOnce({ count: 0 });
      mockFindUnique.mockResolvedValueOnce({
        ...mockUser,
        googleId: "different-google-sub",
      });

      await expect(upsertGoogleUser(baseProfile)).rejects.toBeInstanceOf(
        GoogleIdMismatchError,
      );
    });

    test("returns the existing user when linking races against an idempotent retry of the same googleId", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce({ ...mockUser });
      mockUpdateMany.mockResolvedValueOnce({ count: 0 });
      mockFindUnique.mockResolvedValueOnce({
        ...mockUser,
        googleId: "google-sub-123",
      });

      const result = await upsertGoogleUser(baseProfile);

      expect(result.id).toBe(mockUser.id);
    });

    test("rejects unverified emails before any link/create branch", async () => {
      mockFindUnique.mockResolvedValueOnce(null);

      await expect(
        upsertGoogleUser({ ...baseProfile, emailVerified: false }),
      ).rejects.toBeInstanceOf(GoogleEmailNotVerifiedError);

      // NOTE: must short-circuit before email lookup, allowlist, or create.
      expect(mockFindFirst).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });

    test("rejects linking when existing account has a different googleId", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce({
        ...mockUser,
        googleId: "different-google-sub",
      });

      await expect(upsertGoogleUser(baseProfile)).rejects.toBeInstanceOf(
        GoogleIdMismatchError,
      );

      // NOTE: refused before any write is attempted, not merely rescued by the conditional update.
      expect(mockUpdateMany).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });

    test("creates new user when no existing account matches", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce(null);
      mockCreate.mockResolvedValueOnce({
        ...mockUser,
        email: "user@example.com",
        googleId: "google-sub-123",
        name: "Jane Doe",
      });

      const result = await upsertGoogleUser(baseProfile);

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            email: "user@example.com",
            handle: "user",
            googleId: "google-sub-123",
            name: "Jane Doe",
            role: "USER",
          },
        }),
      );
      expect(result.email).toBe("user@example.com");
    });

    test("blocks new-account creation when public signup is disabled", async () => {
      config.signupEnabled = false;
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce(null);

      await expect(upsertGoogleUser(baseProfile)).rejects.toBeInstanceOf(
        GoogleRegistrationDisabledError,
      );

      expect(mockCreate).not.toHaveBeenCalled();
    });

    test("first-run bootstrap: rejects Google without a valid setup token", async () => {
      const cfg = (await import("@/config")).default;
      const originalTok = cfg.setupTokenRequired;
      cfg.setupTokenRequired = true;
      await initSetupState(); // no users → setup required, token generated
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce(null);
      try {
        await expect(upsertGoogleUser(baseProfile)).rejects.toBeInstanceOf(
          GoogleSetupTokenInvalidError,
        );
        expect(mockCreate).not.toHaveBeenCalled();
      } finally {
        cfg.setupTokenRequired = originalTok;
        completeSetup();
      }
    });

    test("first-run bootstrap: creates the first ADMIN via Google (token not required)", async () => {
      const cfg = (await import("@/config")).default;
      const originalTok = cfg.setupTokenRequired;
      cfg.setupTokenRequired = false; // verifySetupToken passes without a token
      await initSetupState(); // no users → setup required
      mockFindUnique.mockResolvedValueOnce(null); // getUserByGoogleId → none
      mockFindFirst.mockResolvedValueOnce(null); // getUserByEmail → none
      mockCount.mockResolvedValueOnce(0); // advisory-lock re-check: no users
      mockCreate.mockResolvedValueOnce({ ...mockUser, role: "ADMIN" });
      try {
        const user = await upsertGoogleUser(baseProfile);
        expect(user.role).toBe("ADMIN");
        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              googleId: baseProfile.sub,
              role: "ADMIN",
              lastLoginAt: expect.any(Date),
            }),
          }),
        );
      } finally {
        cfg.setupTokenRequired = originalTok;
        completeSetup();
      }
    });

    test("first-run bootstrap: losing the advisory-lock race marks setup complete locally", async () => {
      const cfg = (await import("@/config")).default;
      const originalTok = cfg.setupTokenRequired;
      cfg.setupTokenRequired = false;
      await initSetupState(); // no users → setup required
      mockFindUnique.mockResolvedValueOnce(null); // getUserByGoogleId → none
      mockFindFirst.mockResolvedValueOnce(null); // getUserByEmail → none
      // refreshSetupState still sees an empty table (default null), so this
      // replica commits to the bootstrap and only finds out under the lock.
      mockCount.mockResolvedValueOnce(1); // another replica got there first
      mockFindUnique.mockResolvedValueOnce(null); // re-resolve by googleId → none
      mockCreate.mockResolvedValueOnce({ ...mockUser, role: "USER" });
      try {
        const user = await upsertGoogleUser(baseProfile);
        expect(user.role).toBe("USER");
        // The thrown SetupAlreadyCompleteError is proof setup is done: leaving
        // the local flag stale would bounce every visitor to /setup and refuse
        // password signup on this replica until it restarts.
        expect(isSetupRequired()).toBe(false);
      } finally {
        cfg.setupTokenRequired = originalTok;
        completeSetup();
      }
    });

    test("first-run bootstrap: losing the race to a row on the same email links instead of colliding", async () => {
      const cfg = (await import("@/config")).default;
      const originalTok = cfg.setupTokenRequired;
      cfg.setupTokenRequired = false;
      await initSetupState(); // no users → setup required
      // NOTE: The winner of the race is a row with the same address and no
      // googleId (a `bun set-admin` run meanwhile). Re-resolving by googleId
      // alone misses it and the fall-through insert would hit the unique email
      // index.
      const existingAdmin = {
        ...mockUser,
        role: "ADMIN" as const,
        googleId: null,
        lastLoginAt: null,
      };
      mockFindUnique.mockResolvedValueOnce(null); // getUserByGoogleId → none
      mockFindFirst.mockResolvedValueOnce(null); // getUserByEmail → none yet
      mockFindFirst.mockResolvedValueOnce(null); // refreshSetupState → still empty
      mockCount.mockResolvedValueOnce(1); // under the lock: the other row got there first
      mockFindUnique.mockResolvedValueOnce(null); // re-resolve by googleId → none
      mockFindFirst.mockResolvedValueOnce(existingAdmin); // re-resolve by email → hit
      mockUpdateMany.mockResolvedValueOnce({ count: 1 });
      mockFindUnique.mockResolvedValueOnce({
        ...existingAdmin,
        googleId: baseProfile.sub,
      });
      try {
        const user = await upsertGoogleUser(baseProfile);
        expect(user.googleId).toBe(baseProfile.sub);
        expect(user.role).toBe("ADMIN");
        expect(mockCreate).not.toHaveBeenCalled();
      } finally {
        cfg.setupTokenRequired = originalTok;
        completeSetup();
      }
    });

    test("first-run bootstrap: setup closing during the refresh still links an existing account", async () => {
      const cfg = (await import("@/config")).default;
      const originalTok = cfg.setupTokenRequired;
      const originalSignup = cfg.signupEnabled;
      cfg.setupTokenRequired = false;
      // NOTE: The default. With signup closed, failing to re-resolve turns a
      // valid login into a 403 rather than a duplicate-key 5xx, which is the
      // quieter half of the same bug.
      cfg.signupEnabled = false;
      await initSetupState(); // no users → setup required on this replica
      const existingAdmin = {
        ...mockUser,
        role: "ADMIN" as const,
        googleId: null,
        lastLoginAt: new Date(),
      };
      mockFindUnique.mockResolvedValueOnce(null); // getUserByGoogleId → none
      mockFindFirst.mockResolvedValueOnce(null); // getUserByEmail → none yet
      // Another row commits between that lookup and the refresh, so the
      // refresh closes setup and the bootstrap branch never runs at all.
      mockFindFirst.mockResolvedValueOnce(mockUser); // refreshSetupState → populated
      mockFindUnique.mockResolvedValueOnce(null); // re-resolve by googleId → none
      mockFindFirst.mockResolvedValueOnce(existingAdmin); // re-resolve by email → hit
      mockUpdateMany.mockResolvedValueOnce({ count: 1 });
      mockFindUnique.mockResolvedValueOnce({
        ...existingAdmin,
        googleId: baseProfile.sub,
      });
      try {
        const user = await upsertGoogleUser(baseProfile);
        expect(user.googleId).toBe(baseProfile.sub);
        expect(mockCreate).not.toHaveBeenCalled();
      } finally {
        cfg.setupTokenRequired = originalTok;
        cfg.signupEnabled = originalSignup;
        completeSetup();
      }
    });

    test("first-run bootstrap: a replica whose setup flag is stale falls through to the normal signup path", async () => {
      const cfg = (await import("@/config")).default;
      const originalTok = cfg.setupTokenRequired;
      // NOTE: Reproduces the multi-replica case. This replica booted against an
      // empty table, so it still believes setup is pending and holds its own
      // token; meanwhile another replica (or `bun set-admin`) created the first
      // user. Without the refreshSetupState() re-check in upsertGoogleUser, a
      // legitimate sign-up landing here is refused with "invalid setup token"
      // until the process restarts.
      cfg.setupTokenRequired = true;
      await initSetupState(); // no users yet → setup required on this replica
      mockFindUnique.mockResolvedValueOnce(null); // getUserByGoogleId → none
      mockFindFirst.mockResolvedValueOnce(null); // getUserByEmail → none
      mockFindFirst.mockResolvedValueOnce(mockUser); // refresh: DB now has users
      mockCreate.mockResolvedValueOnce({ ...mockUser, role: "USER" });
      try {
        const user = await upsertGoogleUser(baseProfile);
        expect(user.role).toBe("USER");
        // The bootstrap branch never ran: no advisory-lock re-check happened.
        expect(mockCount).not.toHaveBeenCalled();
      } finally {
        cfg.setupTokenRequired = originalTok;
        completeSetup();
      }
    });

    test("creates new Google user with ADMIN role when domain matches", async () => {
      const config = (await import("@/config")).default;
      const original = config.adminSignupDomains;
      config.adminSignupDomains = ["mycompany.example"];
      try {
        mockFindUnique.mockResolvedValueOnce(null);
        mockFindFirst.mockResolvedValueOnce(null);
        mockCreate.mockResolvedValueOnce(mockUser);

        await upsertGoogleUser({
          sub: "google-sub-456",
          email: "founder@mycompany.example",
          emailVerified: true,
          name: "Founder",
        });

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ role: "ADMIN" }),
          }),
        );
      } finally {
        config.adminSignupDomains = original;
      }
    });

    test("rejects when neither list admits the address", async () => {
      const config = (await import("@/config")).default;
      const original = [...config.allowedSignupDomains];
      const originalEmails = [...config.allowedSignupEmails];
      config.allowedSignupDomains = ["allowed.com"];
      config.allowedSignupEmails = ["someone@elsewhere.example"];
      try {
        mockFindUnique.mockResolvedValueOnce(null);
        mockFindFirst.mockResolvedValueOnce(null);

        await expect(upsertGoogleUser(baseProfile)).rejects.toBeInstanceOf(
          GoogleEmailNotAllowedError,
        );

        expect(mockCreate).not.toHaveBeenCalled();
      } finally {
        config.allowedSignupDomains = original;
        config.allowedSignupEmails = originalEmails;
      }
    });

    // The address is on a domain the allowlist refuses, and gets in anyway
    // because it is listed by name. This is the whole point of the union.
    test("creates the account when the address is listed but its domain is not", async () => {
      const config = (await import("@/config")).default;
      const original = [...config.allowedSignupDomains];
      const originalEmails = [...config.allowedSignupEmails];
      config.allowedSignupDomains = ["allowed.com"];
      config.allowedSignupEmails = [baseProfile.email.toLowerCase()];
      try {
        mockFindUnique.mockResolvedValueOnce(null);
        mockFindFirst.mockResolvedValueOnce(null);
        mockCreate.mockResolvedValueOnce(mockUser);

        await upsertGoogleUser(baseProfile);

        // NOTE: the person, then their default agent in the same transaction (fazer-ai/projects#80).
        expect(mockCreate).toHaveBeenCalledTimes(2);
        expect(
          (mockCreate.mock.calls[1]?.[0] as { data: Record<string, unknown> })
            ?.data,
        ).toMatchObject({
          kind: "AGENT",
          ownerId: mockUser.id,
          isDefaultAgent: true,
        });
      } finally {
        config.allowedSignupDomains = original;
        config.allowedSignupEmails = originalEmails;
      }
    });

    test("promotes to ADMIN by address, with no admin domain configured", async () => {
      const config = (await import("@/config")).default;
      const original = [...config.adminSignupDomains];
      const originalEmails = [...config.adminSignupEmails];
      config.adminSignupDomains = [];
      config.adminSignupEmails = [baseProfile.email.toLowerCase()];
      try {
        mockFindUnique.mockResolvedValueOnce(null);
        mockFindFirst.mockResolvedValueOnce(null);
        mockCreate.mockResolvedValueOnce(mockUser);

        await upsertGoogleUser({ ...baseProfile, emailVerified: true });

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ role: "ADMIN" }),
          }),
        );
      } finally {
        config.adminSignupDomains = original;
        config.adminSignupEmails = originalEmails;
      }
    });

    test("returns existing user when create races and a concurrent insert wins", async () => {
      const created = {
        ...mockUser,
        email: "user@example.com",
        googleId: "google-sub-123",
      };
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce(null);
      mockCreate.mockRejectedValueOnce(
        Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
      );
      mockFindUnique.mockResolvedValueOnce(created);

      const result = await upsertGoogleUser(baseProfile);

      expect(result).toEqual(created);
      expect(mockFindUnique).toHaveBeenCalledTimes(2);
    });

    test("rethrows create error when no concurrent row exists", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce(null);
      mockCreate.mockRejectedValueOnce(new Error("db down"));
      mockFindUnique.mockResolvedValueOnce(null);

      await expect(upsertGoogleUser(baseProfile)).rejects.toThrow(/db down/);
    });

    test("lowercases email on create", async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      mockFindFirst.mockResolvedValueOnce(null);
      mockCreate.mockResolvedValueOnce(mockUser);

      await upsertGoogleUser({ ...baseProfile, email: "  USER@Example.COM  " });

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: "user@example.com" }),
        }),
      );
    });
  });
});

// NOTE: The setup token is held privately by setup.service and only ever leaves it through the boot
// log line the operator copies it from, so the tests read it from that same line instead of
// switching SETUP_TOKEN_REQUIRED off (which is what every older bootstrap test here does, and which
// leaves the token check itself untested).
async function openSetupWithToken(): Promise<string> {
  const info = spyOn(logger, "info");
  try {
    await initSetupState();
    const line = info.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes("/setup?token="));
    const token = line?.match(/token=([A-Za-z0-9_-]+)/)?.[1];
    if (!token) throw new Error("initSetupState did not log a setup token");
    return token;
  } finally {
    info.mockRestore();
  }
}

describe("first-run setup via Google with SETUP_TOKEN_REQUIRED on", () => {
  const originalTokenRequired = config.setupTokenRequired;
  const profile = {
    sub: "google-operator",
    email: "operator@example.com",
    emailVerified: true,
    name: "Operator",
  };

  beforeEach(() => {
    resetPrismaMocks();
    mockJwtVerify.mockReset();
    config.setupTokenRequired = true;
    config.signupEnabled = false;
  });

  afterEach(() => {
    config.setupTokenRequired = originalTokenRequired;
    config.signupEnabled = originalSignupEnabled;
    completeSetup();
  });

  const signedToken = () =>
    mockJwtVerify.mockResolvedValueOnce({
      payload: {
        sub: profile.sub,
        email: profile.email,
        email_verified: true,
        name: profile.name,
      },
    });

  test("service: the token from the boot log creates the first ADMIN", async () => {
    const token = await openSetupWithToken();
    mockCount.mockResolvedValueOnce(0);
    mockCreate.mockResolvedValueOnce({
      ...mockUser,
      email: profile.email,
      role: "ADMIN",
    });

    const user = await upsertGoogleUser(profile, { setupToken: token });

    expect(user.role).toBe("ADMIN");
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          googleId: profile.sub,
          email: profile.email,
          role: "ADMIN",
        }),
      }),
    );
    expect(isSetupRequired()).toBe(false);
  });

  test("service: a wrong token is refused and creates nothing", async () => {
    const token = await openSetupWithToken();

    await expect(
      upsertGoogleUser(profile, { setupToken: `${token}x` }),
    ).rejects.toBeInstanceOf(GoogleSetupTokenInvalidError);
    await expect(
      upsertGoogleUser(profile, { setupToken: "not-the-token" }),
    ).rejects.toBeInstanceOf(GoogleSetupTokenInvalidError);

    expect(mockCreate).not.toHaveBeenCalled();
    expect(isSetupRequired()).toBe(true);
  });

  test("POST /auth/google with the token from the boot log creates the first ADMIN", async () => {
    const token = await openSetupWithToken();
    signedToken();
    mockCount.mockResolvedValueOnce(0);
    mockCreate.mockResolvedValueOnce({
      ...mockUser,
      email: profile.email,
      role: "ADMIN",
    });

    const api = treaty(new Elysia().use(authController));
    const response = await api.auth.google.post({
      credential: "google-id-token",
      setupToken: token,
    });

    expect(response.status).toBe(200);
    expect(response.data?.user?.role).toBe("ADMIN");
    // NOTE: the first admin is born with a default agent too, in the setup transaction.
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(
      (mockCreate.mock.calls[1]?.[0] as { data: Record<string, unknown> })
        ?.data,
    ).toMatchObject({ kind: "AGENT", isDefaultAgent: true });
    expect(isSetupRequired()).toBe(false);
  });

  test("POST /auth/google with a wrong token is refused and creates nothing", async () => {
    const token = await openSetupWithToken();
    signedToken();

    const api = treaty(new Elysia().use(authController));
    const response = await api.auth.google.post({
      credential: "google-id-token",
      setupToken: `${token}x`,
    });

    expect(response.status).toBe(401);
    expect(response.data?.user).toBeUndefined();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(isSetupRequired()).toBe(true);
  });
});

// NOTE: fazer-ai/projects#208. The route end to end with a verified token carrying `picture`: the
// account is written with it and the response hands it back as the session user's `avatarUrl`.
describe("POST /auth/google and the picture claim", () => {
  const picture = "https://lh3.googleusercontent.com/a/ana=s96-c";

  beforeEach(() => {
    resetPrismaMocks();
    mockJwtVerify.mockReset();
    completeSetup();
  });

  test("a returning user's picture is written and answered as avatarUrl", async () => {
    mockJwtVerify.mockResolvedValueOnce({
      payload: {
        sub: "google-ana",
        email: "ana@example.com",
        email_verified: true,
        name: "Ana",
        picture,
      },
    });
    mockFindUnique.mockResolvedValueOnce({
      ...mockUser,
      googleId: "google-ana",
      googlePictureUrl: null,
      photoId: null,
    });

    const api = treaty(new Elysia().use(authController));
    const response = await api.auth.google.post({ credential: "id-token" });

    expect(response.status).toBe(200);
    expect(response.data?.user?.avatarUrl).toBe(picture);
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: mockUser.id },
        data: { googlePictureUrl: picture },
      }),
    );
  });

  test("an unchanged picture is not written again", async () => {
    mockJwtVerify.mockResolvedValueOnce({
      payload: {
        sub: "google-ana",
        email: "ana@example.com",
        email_verified: true,
        picture,
      },
    });
    mockFindUnique.mockResolvedValueOnce({
      ...mockUser,
      googleId: "google-ana",
      googlePictureUrl: picture,
      photoId: null,
    });

    const api = treaty(new Elysia().use(authController));
    const response = await api.auth.google.post({ credential: "id-token" });

    expect(response.data?.user?.avatarUrl).toBe(picture);
    expect(mockUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { googlePictureUrl: picture } }),
    );
  });
});
