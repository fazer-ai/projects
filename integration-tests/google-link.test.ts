import { afterAll, beforeAll, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { authController } from "@/api/features/auth/auth.controller";
import {
  GoogleEmailNotAllowedError,
  upsertGoogleUser,
} from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";

// NOTE: `bun set-admin` pre-creates a human as a bare row (email and handle, no password, no Google
// identity), and the first Google sign-in claims it by verified email. The unit suite proves the linking branch against a mocked Prisma; only the
// database can prove that such a row may exist at all and that the claim keeps its id.
describeIntegration(
  "a pre-created human is claimed by the first Google sign-in",
  () => {
    const original = {
      signupEnabled: config.signupEnabled,
      allowedSignupDomains: config.allowedSignupDomains,
      allowedSignupEmails: config.allowedSignupEmails,
    };

    beforeAll(() => {
      config.signupEnabled = false;
      config.allowedSignupDomains = ["example.com"];
      config.allowedSignupEmails = [];
    });

    afterAll(() => {
      config.signupEnabled = original.signupEnabled;
      config.allowedSignupDomains = original.allowedSignupDomains;
      config.allowedSignupEmails = original.allowedSignupEmails;
    });

    async function seedAdminAndPrecreated() {
      await prisma.user.create({
        data: {
          email: "admin@example.com",
          handle: "admin",
          googleId: "google-admin",
          role: "ADMIN",
          lastLoginAt: new Date(),
        },
      });
      const precreated = await prisma.user.create({
        data: { email: "ana@example.com", handle: "ana", name: "Ana" },
      });
      completeSetup();
      return precreated;
    }

    test("a human may exist with neither a password nor a Google identity", async () => {
      const precreated = await seedAdminAndPrecreated();

      expect(precreated.kind).toBe("HUMAN");
      expect(precreated.passwordHash).toBeNull();
      expect(precreated.googleId).toBeNull();
    });

    test("the first Google sign-in links the row by email and keeps its tasks and authorship", async () => {
      const precreated = await seedAdminAndPrecreated();
      const project = await prisma.project.create({
        data: {
          orgId: 1n,
          workflowId: await defaultWorkflowId(1n, prisma),
          title: "Imported",
        },
      });
      // NOTE: The statuses are seeded by the migrations and survive the per-test TRUNCATE, so
      // borrow one rather than adding a row that would leak into tasks.test.ts.
      const status = await prisma.taskStatus.findFirstOrThrow({
        orderBy: { sortOrder: "asc" },
      });
      const task = await prisma.task.create({
        data: {
          orgId: 1n,
          projectId: project.id,
          statusId: status.id,
          title: "Imported task",
          timezone: "America/Sao_Paulo",
          createdById: precreated.id,
          createdVia: "IMPORT",
          assignees: { create: { userId: precreated.id } },
        },
      });

      const signedIn = await upsertGoogleUser({
        sub: "google-ana",
        email: "Ana@example.com",
        emailVerified: true,
        name: "Ana Google",
      });

      expect(signedIn.id).toBe(precreated.id);
      expect(signedIn.role).toBe("USER");
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: precreated.id },
      });
      expect(stored.googleId).toBe("google-ana");
      expect(stored.passwordHash).toBeNull();
      expect(await prisma.user.count()).toBe(2);

      const storedTask = await prisma.task.findUniqueOrThrow({
        where: { id: task.id },
        include: { assignees: true },
      });
      expect(storedTask.createdById).toBe(precreated.id);
      expect(storedTask.assignees.map((a) => a.userId)).toEqual([
        precreated.id,
      ]);

      const again = await upsertGoogleUser({
        sub: "google-ana",
        email: "ana@example.com",
        emailVerified: true,
        name: "Ana Google",
      });
      expect(again.id).toBe(precreated.id);
    });

    test("a Google account outside the allowed domains gets no account", async () => {
      await seedAdminAndPrecreated();
      config.signupEnabled = true;
      try {
        const refused = await upsertGoogleUser({
          sub: "google-stranger",
          email: "stranger@gmail.example",
          emailVerified: true,
          name: null,
        }).then(
          () => null,
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(GoogleEmailNotAllowedError);
        expect(
          await prisma.user.count({
            where: { email: "stranger@gmail.example" },
          }),
        ).toBe(0);
      } finally {
        config.signupEnabled = false;
      }
    });

    // NOTE: fazer-ai/projects#632. Password sign-in is back, and a pre-created row has no password:
    // it cannot be entered by one, and a failed attempt does not stamp it as signed in. The row the
    // first Google sign-in would claim stays claimable.
    test("a pre-created row cannot be entered with a password, and the attempt leaves it unclaimed", async () => {
      await seedAdminAndPrecreated();
      const app = new Elysia().use(authController);
      const login = await app.handle(
        new Request("http://localhost/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "ana@example.com",
            password: "password123",
          }),
        }),
      );
      expect(login.status).toBe(401);
      const stored = await prisma.user.findFirstOrThrow({
        where: { email: "ana@example.com" },
      });
      expect(stored.lastLoginAt).toBeNull();
      expect(stored.passwordHash).toBeNull();
    });
  },
);
