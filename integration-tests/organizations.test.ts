import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createInitialAdminFromGoogle } from "@/api/features/auth/auth.service";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import {
  completeSignup,
  requestSignupCode,
} from "@/api/features/auth/signup.service";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import {
  changeMemberRole,
  DEFAULT_ORGANIZATION_ID,
  LastOwnerError,
  removeMember,
} from "@/shared/organizations";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";

// NOTE: fazer-ai/projects#644, slice S1 of the organizations (docs/organizations.md, sections 2, 8.1
// and 11 steps 1 and 2): organization 1 and its members, the membership every account-creation path
// writes in the transaction that creates the person, and the rule that an organization with members
// keeps an active owner, held by the service under the organization's row lock and backed by a
// deferred trigger.
const ORG = DEFAULT_ORGANIZATION_ID;

// NOTE: a Prisma query is a lazy thenable, not a Promise, and `expect(...).rejects` wants a Promise.
const run = <T>(query: PromiseLike<T>) => Promise.resolve(query);

async function membership(userId: bigint) {
  return prisma.organizationMember.findUnique({
    where: { orgId_userId: { orgId: ORG, userId } },
    select: { role: true },
  });
}

async function person(
  handle: string,
  options: { role?: "USER" | "ADMIN"; deactivated?: boolean } = {},
) {
  return prisma.user.create({
    data: {
      handle,
      email: `${handle}@example.com`,
      role: options.role ?? "USER",
      deactivatedAt: options.deactivated ? new Date() : null,
    },
    select: { id: true },
  });
}

async function member(
  handle: string,
  role: "owner" | "admin" | "member",
  options: { deactivated?: boolean } = {},
) {
  const { id } = await person(handle, options);
  await prisma.organizationMember.create({
    data: { orgId: ORG, userId: id, role },
  });
  return id;
}

async function owners() {
  return (
    await prisma.organizationMember.findMany({
      where: { orgId: ORG, role: "owner" },
      select: { userId: true },
      orderBy: { userId: "asc" },
    })
  ).map((row) => row.userId);
}

function lastCode(): string {
  const match = (mailOutbox.at(-1)?.text ?? "").match(/^(\d{6})$/m);
  if (!match?.[1]) throw new Error("no code in the last message");
  return match[1];
}

describeIntegration("organization 1 and its members", () => {
  const original = {
    setupTokenRequired: config.setupTokenRequired,
    signupEnabled: config.signupEnabled,
    adminSignupEmails: config.adminSignupEmails,
  };

  beforeEach(() => {
    config.setupTokenRequired = false;
    config.signupEnabled = true;
    config.adminSignupEmails = [];
    clearMailOutbox();
  });

  afterAll(() => {
    Object.assign(config, original);
    clearMailOutbox();
    completeSetup();
  });

  test("the migrations leave organization 1, slug org, for every person to join", async () => {
    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: ORG },
    });
    expect(org).toMatchObject({ slug: "org", name: "Organização" });
  });

  describe("every path that creates a person makes them a member", () => {
    test("first-run setup by Google: the setup admin owns the organization", async () => {
      const admin = await createInitialAdminFromGoogle({
        googleId: "google-setup",
        email: "setup@example.com",
        name: "Setup",
      });
      expect(await membership(admin.id)).toEqual({ role: "owner" });
      // NOTE: the default agent is not a member: agents never are (section 9).
      const agent = await prisma.user.findFirstOrThrow({
        where: { ownerId: admin.id },
      });
      expect(await membership(agent.id)).toBeNull();
    });

    test("a Google sign-up joins as a member, and an ADMIN_SIGNUP_* address as an admin", async () => {
      await member("dona", "owner");
      completeSetup();
      const plain = await upsertGoogleUser({
        sub: "google-plain",
        email: "plain@example.com",
        emailVerified: true,
        name: "Plain",
      });
      expect(await membership(plain.id)).toEqual({ role: "member" });

      config.adminSignupEmails = ["boss@example.com"];
      const boss = await upsertGoogleUser({
        sub: "google-boss",
        email: "boss@example.com",
        emailVerified: true,
        name: "Boss",
      });
      expect(boss.role).toBe("ADMIN");
      expect(await membership(boss.id)).toEqual({ role: "admin" });
    });

    test("a password sign-up joins as a member", async () => {
      await member("dona", "owner");
      completeSetup();
      await requestSignupCode("nova@example.com");
      expect(
        (await completeSignup("nova@example.com", lastCode(), "pw-123456789"))
          .ok,
      ).toBe(true);
      const created = await prisma.user.findFirstOrThrow({
        where: { email: "nova@example.com" },
      });
      expect(await membership(created.id)).toEqual({ role: "member" });
    });

    // NOTE: section 11 step 2: on a fresh install organization 1 has no members, and whichever path
    // creates the first person makes them its owner.
    test("the first sign-up of an organization with no members owns it", async () => {
      completeSetup();
      await requestSignupCode("primeira@example.com");
      await completeSignup("primeira@example.com", lastCode(), "pw-123456789");
      const created = await prisma.user.findFirstOrThrow({
        where: { email: "primeira@example.com" },
      });
      expect(await membership(created.id)).toEqual({ role: "owner" });
    });

    test("a failed membership takes the person and the agent with it", async () => {
      completeSetup();
      // NOTE: an agent row in the way of the membership's trigger is not a shape any path makes, so
      // the failure is forced by renaming organization 1 out of the lock's reach for the call.
      await prisma.$executeRaw`UPDATE "organizations" SET "id" = 99 WHERE "id" = 1`;
      try {
        await expect(
          upsertGoogleUser({
            sub: "google-orphan",
            email: "orphan@example.com",
            emailVerified: true,
            name: "Orphan",
          }),
        ).rejects.toThrow();
      } finally {
        await prisma.$executeRaw`UPDATE "organizations" SET "id" = 1 WHERE "id" = 99`;
      }
      expect(
        await prisma.user.count({
          where: {
            OR: [
              { email: "orphan@example.com" },
              { owner: { email: "orphan@example.com" } },
            ],
          },
        }),
      ).toBe(0);
    });
  });

  describe("an organization with members keeps an active owner", () => {
    // NOTE: the acceptance of the issue. Two transactions demote the two owners at once; the second
    // waits on the organization's row, counts the owner the first left, and is refused by the
    // service (LastOwnerError), not by the trigger at commit.
    test("demoting the two owners at the same time leaves one of them owner", async () => {
      const ana = await member("ana", "owner");
      const bia = await member("bia", "owner");

      let releaseFirst: () => void = () => {};
      const firstHolds = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstLocked: () => void = () => {};
      const firstHasLock = new Promise<void>((resolve) => {
        firstLocked = resolve;
      });

      const first = prisma.$transaction(
        async (tx) => {
          await changeMemberRole(tx, ORG, ana, "member");
          firstLocked();
          await firstHolds;
        },
        { timeout: 15_000 },
      );
      await firstHasLock;
      const second = prisma.$transaction(
        (tx) => changeMemberRole(tx, ORG, bia, "member"),
        { timeout: 15_000, maxWait: 15_000 },
      );
      // NOTE: the second is waiting on the lock now; let the first commit.
      await Bun.sleep(50);
      releaseFirst();

      const [a, b] = await Promise.allSettled([first, second]);
      expect(a.status).toBe("fulfilled");
      expect(b.status).toBe("rejected");
      expect((b as PromiseRejectedResult).reason).toBeInstanceOf(
        LastOwnerError,
      );
      expect(await owners()).toEqual([bia]);
    });

    test("started together, one demotion goes through and the other is refused", async () => {
      const ana = await member("ana", "owner");
      const bia = await member("bia", "owner");
      const results = await Promise.allSettled([
        prisma.$transaction((tx) => changeMemberRole(tx, ORG, ana, "admin")),
        prisma.$transaction((tx) => changeMemberRole(tx, ORG, bia, "admin")),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(await owners()).toHaveLength(1);
    });

    test("the last active owner can be neither demoted nor removed, and a second owner frees both", async () => {
      const ana = await member("ana", "owner");
      await member("caio", "member");
      await expect(
        prisma.$transaction((tx) => changeMemberRole(tx, ORG, ana, "admin")),
      ).rejects.toBeInstanceOf(LastOwnerError);
      await expect(
        prisma.$transaction((tx) => removeMember(tx, ORG, ana)),
      ).rejects.toBeInstanceOf(LastOwnerError);

      const bia = await member("bia", "owner");
      await prisma.$transaction((tx) => removeMember(tx, ORG, ana));
      expect(await owners()).toEqual([bia]);
    });

    // NOTE: a deactivated owner is not an active one: the rule counts only active owners, so another
    // active owner is needed to demote an active one, and a deactivated owner can be demoted freely.
    test("a deactivated owner does not count, and can be demoted", async () => {
      const ana = await member("ana", "owner");
      const velho = await member("velho", "owner", { deactivated: true });
      await expect(
        prisma.$transaction((tx) => changeMemberRole(tx, ORG, ana, "admin")),
      ).rejects.toBeInstanceOf(LastOwnerError);
      await prisma.$transaction((tx) =>
        changeMemberRole(tx, ORG, velho, "member"),
      );
      expect(await owners()).toEqual([ana]);
    });
  });

  describe("an organization whose owners are all deactivated", () => {
    // NOTE: the state `bun set-admin` is the way out of (section 11 step 2). Demoting the deactivated
    // owner loses no active one, so the service lets it through, as the trigger does.
    test("its deactivated owner can be demoted, and nothing else is refused for it", async () => {
      const velho = await member("velho", "owner", { deactivated: true });
      const caio = await member("caio", "member");
      await prisma.$transaction((tx) =>
        changeMemberRole(tx, ORG, velho, "member"),
      );
      await prisma.$transaction((tx) =>
        changeMemberRole(tx, ORG, caio, "admin"),
      );
      expect(await owners()).toEqual([]);
    });
  });

  describe("the deferred trigger is the backstop for a write that skips the service", () => {
    test("demoting or removing the only active owner fails at commit", async () => {
      const ana = await member("ana", "owner");
      await member("caio", "member");
      await expect(
        run(
          prisma.$executeRaw`UPDATE "organization_members" SET "role" = 'member' WHERE "user_id" = ${ana}`,
        ),
      ).rejects.toThrow(/no active owner/);
      await expect(
        run(
          prisma.$executeRaw`DELETE FROM "organization_members" WHERE "user_id" = ${ana}`,
        ),
      ).rejects.toThrow(/no active owner/);
      expect(await owners()).toEqual([ana]);
    });

    test("a transfer inside one transaction is judged at commit and goes through", async () => {
      const ana = await member("ana", "owner");
      const caio = await member("caio", "member");
      await prisma.$transaction([
        prisma.$executeRaw`UPDATE "organization_members" SET "role" = 'member' WHERE "user_id" = ${ana}`,
        prisma.$executeRaw`UPDATE "organization_members" SET "role" = 'owner' WHERE "user_id" = ${caio}`,
      ]);
      expect(await owners()).toEqual([caio]);
    });

    test("removing the last member leaves an organization with no members, the one shape without an owner", async () => {
      const ana = await member("ana", "owner");
      await prisma.$executeRaw`DELETE FROM "organization_members" WHERE "user_id" = ${ana}`;
      expect(await prisma.organizationMember.count()).toBe(0);
    });

    test("an agent is never a member, and a role outside the enum or a second row is refused", async () => {
      const ana = await member("ana", "owner");
      const agent = await prisma.user.create({
        data: { kind: "AGENT", handle: "ana-bot", ownerId: ana },
        select: { id: true },
      });
      await expect(
        run(
          prisma.organizationMember.create({
            data: { orgId: ORG, userId: agent.id, role: "member" },
          }),
        ),
      ).rejects.toThrow(/only a person/);
      await expect(
        run(
          prisma.$executeRaw`INSERT INTO "organization_members" ("org_id", "user_id", "role") VALUES (1, ${ana}, 'guest')`,
        ),
      ).rejects.toThrow();
      await expect(
        run(
          prisma.organizationMember.create({
            data: { orgId: ORG, userId: ana, role: "admin" },
          }),
        ),
      ).rejects.toThrow();
    });
  });
});
