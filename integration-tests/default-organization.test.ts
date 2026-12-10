import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { getInstanceLimits } from "@/api/features/admin/admin.service";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { settleDefaultOrganization } from "@/api/lib/default-organization";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { dropOtherOrganizations } from "./helpers/organizations";
import { createHuman } from "./helpers/principals";
import { resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#823 (C15 part B). On a fresh database in `multi`, organization 1 has no
// member and leaves every listing at boot. one with members, or any in `single`, stays alive.

const original = {
  organizationsMode: config.organizationsMode,
  signupEnabled: config.signupEnabled,
};

async function organizationOne() {
  return prisma.organization.findUniqueOrThrow({
    where: { id: 1n },
    select: { deletedAt: true, slug: true },
  });
}

async function revive() {
  await prisma.organization.update({
    where: { id: 1n },
    data: { deletedAt: null },
  });
}

describeIntegration("organization 1 at boot", () => {
  beforeEach(async () => {
    await dropOtherOrganizations();
    await revive();
    config.signupEnabled = true;
  });
  afterEach(async () => {
    Object.assign(config, original);
    await dropOtherOrganizations();
    await revive();
    await resetTaskFixtures();
  });
  afterAll(async () => {
    Object.assign(config, original);
    await revive();
  });

  test("in multi, an organization 1 nobody is in is marked deleted once", async () => {
    config.organizationsMode = "multi";
    const ana = await createGoogleUser({
      googleId: "google-ana",
      email: "ana@example.com",
      name: "Ana",
    });
    expect(await settleDefaultOrganization("multi")).toBe("retired");
    const retired = await organizationOne();
    expect(retired.deletedAt).not.toBeNull();
    // NOTE: a second boot, or a second replica, changes nothing, the stamp included.
    expect(await settleDefaultOrganization("multi")).toBe("unchanged");
    expect((await organizationOne()).deletedAt).toEqual(retired.deletedAt);

    // NOTE: fazer-ai/projects#818. The operator's Limits card lists no organization any more, so
    // there is no listing to leave it out of; its total still counts what the bucket holds.
    const limits = await getInstanceLimits();
    expect("organizations" in limits).toBe(false);
    expect(typeof limits.storage.storedBytes).toBe("number");
    const own = await prisma.organizationMember.findFirstOrThrow({
      where: { userId: ana.id },
      select: { orgId: true },
    });
    expect(
      (
        await prisma.organization.findUniqueOrThrow({
          where: { id: own.orgId },
        })
      ).deletedAt,
    ).toBeNull();
  });

  test("in multi, an organization 1 that has a member is left alive", async () => {
    config.organizationsMode = "single";
    await createHuman({ email: "beto@example.com", handle: "beto" });
    expect(
      await prisma.organizationMember.count({ where: { orgId: 1n } }),
    ).toBeGreaterThan(0);
    config.organizationsMode = "multi";
    expect(await settleDefaultOrganization("multi")).toBe("unchanged");
    expect((await organizationOne()).deletedAt).toBeNull();
  });

  test("in single, an empty organization 1 stays alive and a deleted one is brought back", async () => {
    config.organizationsMode = "single";
    expect(await settleDefaultOrganization("single")).toBe("unchanged");
    expect((await organizationOne()).deletedAt).toBeNull();

    expect(await settleDefaultOrganization("multi")).toBe("retired");
    expect(await settleDefaultOrganization("single")).toBe("restored");
    expect((await organizationOne()).deletedAt).toBeNull();
  });

  test("a retired organization 1 keeps its slug: a sign-up whose handle is that slug gets another", async () => {
    config.organizationsMode = "multi";
    expect(await settleDefaultOrganization("multi")).toBe("retired");
    const { slug } = await organizationOne();
    const person = await createGoogleUser({
      googleId: `google-${slug}`,
      email: `${slug}@example.com`,
      name: null,
    });
    const own = await prisma.organizationMember.findFirstOrThrow({
      where: { userId: person.id },
      select: { organization: { select: { id: true, slug: true } } },
    });
    expect(own.organization.id).not.toBe(1n);
    expect(own.organization.slug).not.toBe(slug);
  });
});
