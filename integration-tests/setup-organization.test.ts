import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import {
  completeSetup,
  initSetupState,
  isSetupRequired,
} from "@/api/features/auth/setup.service";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { dropOtherOrganizations } from "./helpers/organizations";

// NOTE: fazer-ai/projects#851. The first-run setup asks for the organization's name, optional: in
// `single` organization 1, born "Organização" at `org`, takes it and the address derived from it (the
// old one left behind with no alias, fazer-ai/projects#872), and left empty stays as it is; in `multi`
// the operator's own organization is named by it, with no suggestion to follow, and left empty is
// born like a sign-up's.
const original = {
  organizationsMode: config.organizationsMode,
  setupTokenRequired: config.setupTokenRequired,
};

const operator = {
  sub: "g-operator",
  email: "operator@example.com",
  emailVerified: true,
  name: "Operator",
};

// NOTE: the rest of the suite reads organization 1 by its migration's name and slug.
async function restoreDefaultOrganization() {
  await prisma.organizationSlug.deleteMany({ where: { orgId: 1n } });
  await prisma.organization.update({
    where: { id: 1n },
    data: { name: "Organização", slug: "org", deletedAt: null },
  });
}

describeIntegration("first-run setup names the organization", () => {
  beforeEach(async () => {
    config.setupTokenRequired = false;
    await dropOtherOrganizations();
    await restoreDefaultOrganization();
    await initSetupState();
  });
  afterEach(async () => {
    Object.assign(config, original);
    await dropOtherOrganizations();
    await restoreDefaultOrganization();
  });
  afterAll(() => {
    Object.assign(config, original);
    completeSetup();
  });

  test("in single, an empty name leaves organization 1 as it is", async () => {
    config.organizationsMode = "single";
    const admin = await upsertGoogleUser(operator, {
      organization: { name: "  " },
    });
    expect(admin.role).toBe("ADMIN");
    expect(isSetupRequired()).toBe(false);
    expect(
      await prisma.organization.findUniqueOrThrow({
        where: { id: 1n },
        select: { name: true, slug: true },
      }),
    ).toEqual({ name: "Organização", slug: "org" });
  });

  test("in single, organization 1 takes the name and the address derived from it", async () => {
    config.organizationsMode = "single";
    const admin = await upsertGoogleUser(operator, {
      organization: { name: "Acme Ltda" },
    });
    expect(admin.role).toBe("ADMIN");
    expect(
      await prisma.organization.findUniqueOrThrow({
        where: { id: 1n },
        select: { name: true, slug: true },
      }),
    ).toEqual({ name: "Acme Ltda", slug: "acme-ltda" });
    expect(
      await prisma.organizationMember.findMany({
        where: { userId: admin.id },
        select: { orgId: true, role: true },
      }),
    ).toEqual([{ orgId: 1n, role: "owner" }]);
    expect(
      await prisma.organizationSlug.findMany({
        where: { orgId: 1n },
        select: { slug: true },
      }),
    ).toEqual([]);
  });

  test("in multi, the operator's own organization is named by it", async () => {
    config.organizationsMode = "multi";
    const admin = await upsertGoogleUser(operator, {
      organization: { name: "Acme Ltda", slug: "acme" },
    });
    const rows = await prisma.organizationMember.findMany({
      where: { userId: admin.id },
      select: {
        role: true,
        organization: { select: { name: true, slug: true } },
      },
    });
    expect(rows).toEqual([
      { role: "owner", organization: { name: "Acme Ltda", slug: "acme" } },
    ]);
    expect(
      (await prisma.organization.findUniqueOrThrow({ where: { slug: "acme" } }))
        .namingOfferPending,
    ).toBe(false);
    expect(
      await prisma.organization.findUniqueOrThrow({
        where: { id: 1n },
        select: { name: true, slug: true },
      }),
    ).toEqual({ name: "Organização", slug: "org" });
  });
});
