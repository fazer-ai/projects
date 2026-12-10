import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import config from "@/config";
import {
  mockCount,
  mockCreate,
  mockFindFirst,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const {
  getUserByEmail,
  createInitialAdminFromGoogle,
  SetupAlreadyCompleteError,
  isEmailAllowedToSignup,
  getSignupRoleForEmail,
} = await import("@/api/features/auth/auth.service");

describe("auth.service", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  describe("getUserByEmail", () => {
    test("returns user when found", async () => {
      mockFindFirst.mockResolvedValueOnce(mockUser);

      const result = await getUserByEmail("test@example.com");

      expect(result).toEqual(mockUser);
      expect(mockFindFirst).toHaveBeenCalledTimes(1);
    });

    test("returns null when user not found", async () => {
      mockFindFirst.mockResolvedValueOnce(null);

      const result = await getUserByEmail("nonexistent@example.com");

      expect(result).toBeNull();
    });

    // NOTE: The needle is normalized and compared with plain equality, NOT with
    // `mode: "insensitive"`. That spelling compiles to ILIKE with no escaping, so
    // `a_b@x.example` resolved the stored `a-b@x.example` (measured on Prisma 7.10 + PostgreSQL 18) and
    // the Google path would have linked an identity to the wrong row. What makes the plain
    // equality complete is the `users_email_lowercase_check` constraint, covered in
    // `integration-tests/schema.test.ts`.
    test("normalizes the address and compares it literally", async () => {
      mockFindFirst.mockResolvedValueOnce(mockUser);

      await getUserByEmail("  TEST@EXAMPLE.COM  ");

      expect(mockFindFirst).toHaveBeenCalledWith({
        where: { email: "test@example.com" },
        select: {
          id: true,
          handle: true,
          kind: true,
          email: true,
          name: true,
          role: true,
          timezone: true,
          ownerId: true,
          googleId: true,
          googlePictureUrl: true,
          photoId: true,
          deactivatedAt: true,
          passwordHash: true,
          emailVerifiedAt: true,
          pendingPasswordHash: true,
          passwordUnproven: true,
        },
      });
    });
  });

  describe("createInitialAdminFromGoogle", () => {
    test("creates the first account as ADMIN with googleId and no password", async () => {
      mockCount.mockResolvedValueOnce(0);
      mockCreate.mockResolvedValueOnce({ ...mockUser, role: "ADMIN" });

      const result = await createInitialAdminFromGoogle({
        googleId: "google-sub-1",
        email: "  Boss@Example.COM  ",
        name: "Boss",
      });

      expect(result.role).toBe("ADMIN");
      expect(mockCount).toHaveBeenCalledWith({ where: { kind: "HUMAN" } });
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            email: "boss@example.com",
            handle: "boss",
            googleId: "google-sub-1",
            passwordHash: null,
            name: "Boss",
            role: "ADMIN",
            lastLoginAt: expect.any(Date),
          },
        }),
      );
    });

    test("bypasses ALLOWED_SIGNUP_DOMAINS for the bootstrap admin", async () => {
      const original = [...config.allowedSignupDomains];
      config.allowedSignupDomains = ["allowed.com"];
      try {
        mockCount.mockResolvedValueOnce(0);
        mockCreate.mockResolvedValueOnce({ ...mockUser, role: "ADMIN" });

        const result = await createInitialAdminFromGoogle({
          googleId: "google-sub-3",
          email: "founder@other.example",
          name: null,
        });

        expect(result.role).toBe("ADMIN");
        expect(mockCreate).toHaveBeenCalled();
      } finally {
        config.allowedSignupDomains = original;
      }
    });

    test("throws SetupAlreadyCompleteError when a user already exists", async () => {
      mockCount.mockResolvedValueOnce(1);

      await expect(
        createInitialAdminFromGoogle({
          googleId: "google-sub-2",
          email: "late@example.com",
          name: null,
        }),
      ).rejects.toBeInstanceOf(SetupAlreadyCompleteError);

      expect(mockCreate).not.toHaveBeenCalled();
    });
  });

  describe("getSignupRoleForEmail", () => {
    const originalAdmin = [...config.adminSignupDomains];
    const originalAdminEmails = [...config.adminSignupEmails];

    beforeEach(() => {
      config.adminSignupDomains = [...originalAdmin];
      config.adminSignupEmails = [...originalAdminEmails];
    });

    afterEach(() => {
      config.adminSignupDomains = [...originalAdmin];
      config.adminSignupEmails = [...originalAdminEmails];
    });

    test("returns USER when adminSignupDomains is empty", () => {
      config.adminSignupDomains = [];
      expect(getSignupRoleForEmail("anyone@anywhere.example", true)).toBe(
        "USER",
      );
    });

    test("returns ADMIN when domain matches and email is verified", () => {
      config.adminSignupDomains = ["mycompany.example"];
      expect(getSignupRoleForEmail("founder@mycompany.example", true)).toBe(
        "ADMIN",
      );
    });

    test("never returns ADMIN when email is not verified", () => {
      config.adminSignupDomains = ["mycompany.example"];
      expect(getSignupRoleForEmail("founder@mycompany.example", false)).toBe(
        "USER",
      );
    });

    test("returns USER when domain does not match", () => {
      config.adminSignupDomains = ["mycompany.example"];
      expect(getSignupRoleForEmail("user@other.example", true)).toBe("USER");
    });

    test("matches case-insensitively", () => {
      config.adminSignupDomains = ["mycompany.example"];
      expect(getSignupRoleForEmail("Founder@MyCompany.EXAMPLE", true)).toBe(
        "ADMIN",
      );
    });

    test("promotes a listed address with no admin domain at all", () => {
      config.adminSignupDomains = [];
      config.adminSignupEmails = ["ana@gmail.example"];
      expect(getSignupRoleForEmail("ana@gmail.example", true)).toBe("ADMIN");
      expect(getSignupRoleForEmail("someone-else@gmail.example", true)).toBe(
        "USER",
      );
    });

    // The verified-channel gate is the whole reason a password signup cannot
    // self-promote, and it has to hold for the per-email list too.
    test("never promotes a listed address when the email is not verified", () => {
      config.adminSignupDomains = [];
      config.adminSignupEmails = ["ana@gmail.example"];
      expect(getSignupRoleForEmail("ana@gmail.example", false)).toBe("USER");
    });
  });

  describe("isEmailAllowedToSignup", () => {
    const originalDomains = [...config.allowedSignupDomains];
    const originalEmails = [...config.allowedSignupEmails];

    beforeEach(() => {
      config.allowedSignupDomains = [...originalDomains];
      config.allowedSignupEmails = [...originalEmails];
    });

    afterEach(() => {
      config.allowedSignupDomains = [...originalDomains];
      config.allowedSignupEmails = [...originalEmails];
    });

    test("allows any address when BOTH lists are empty", () => {
      config.allowedSignupDomains = [];
      config.allowedSignupEmails = [];
      expect(isEmailAllowedToSignup("user@anything.example")).toBe(true);
      expect(isEmailAllowedToSignup("user@example.example")).toBe(true);
    });

    test("allows only listed domains when only the domain list is set", () => {
      config.allowedSignupDomains = ["example.com", "acme.example"];
      config.allowedSignupEmails = [];
      expect(isEmailAllowedToSignup("user@example.com")).toBe(true);
      expect(isEmailAllowedToSignup("user@acme.example")).toBe(true);
      expect(isEmailAllowedToSignup("user@other.example")).toBe(false);
    });

    // The case the per-email list exists for: admit exactly two addresses on an
    // open provider without opening the provider.
    test("an email list alone admits only those addresses", () => {
      config.allowedSignupDomains = [];
      config.allowedSignupEmails = ["ana@gmail.example"];
      expect(isEmailAllowedToSignup("ana@gmail.example")).toBe(true);
      expect(isEmailAllowedToSignup("someone-else@gmail.example")).toBe(false);
    });

    // UNION, not intersection: an address off the allowed domain still gets in
    // when it is listed, and the domain keeps working for everyone else.
    test("the two lists are unioned, not intersected", () => {
      config.allowedSignupDomains = ["example.com"];
      config.allowedSignupEmails = ["ana@gmail.example"];
      expect(isEmailAllowedToSignup("bruno@example.com")).toBe(true);
      expect(isEmailAllowedToSignup("ana@gmail.example")).toBe(true);
      expect(isEmailAllowedToSignup("carlos@gmail.example")).toBe(false);
    });

    test("matches case-insensitively and trims input", () => {
      config.allowedSignupDomains = ["example.com"];
      config.allowedSignupEmails = ["Ana@Gmail.example".toLowerCase()];
      expect(isEmailAllowedToSignup("  User@EXAMPLE.COM  ")).toBe(true);
      expect(isEmailAllowedToSignup("  ANA@gmail.example ")).toBe(true);
    });

    test("rejects malformed emails when a list is set", () => {
      config.allowedSignupDomains = ["example.com"];
      config.allowedSignupEmails = [];
      expect(isEmailAllowedToSignup("not-an-email")).toBe(false);
    });
  });
});
