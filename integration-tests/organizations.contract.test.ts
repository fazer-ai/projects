import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { ensurePersonalInbox } from "@/api/features/tasks/projects/projects.service";
import { runInOrganization } from "@/api/lib/org-context";
import {
  appPrisma,
  describeIntegration,
  prisma,
} from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import { createHuman } from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: fazer-ai/projects#725, the contract step of the organizations (docs/organizations.md, sections
// 3.3 and 5). What the release before S2c to S8 needed during its rolling update is gone. A row that
// names no organization is refused instead of landing in organization 1. A person's Pessoal is one
// per organization, so a second organization gets its own. And `users.role` is the instance's
// operator only, never a role in organization 1. A project or a status that names no workflow is
// `organizations.unique.test.ts`'s, beside the composite key.

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    const code = String(error).match(/Code: `(\d{5})`/)?.[1];
    return code ?? String(error);
  }
  return "stored";
}

describeIntegration("the contract step of the organizations", () => {
  beforeAll(() => snapshotSeedStatuses());
  beforeEach(() => resetTaskFixtures());
  afterEach(async () => {
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test("a row that names no organization is refused, in a transaction with none and as the owner", async () => {
    // NOTE: as the owner role, which row-level security does not stop: only the column's default can.
    expect(
      await outcome(() =>
        prisma.$executeRawUnsafe(
          `INSERT INTO labels (title, updated_at) VALUES ('sem organização', now())`,
        ),
      ),
    ).toBe("23502");
    // NOTE: and with the transaction's organization the default still fills it.
    const other = await openOrganization();
    const stored = await runInOrganization(
      other.id,
      null,
      () =>
        appPrisma.$queryRaw<Array<{ org_id: bigint }>>`
        INSERT INTO labels (title, updated_at) VALUES ('da outra', now()) RETURNING org_id`,
    );
    expect(stored[0]?.org_id).toBe(other.id);
  });

  // NOTE: the insert above reaches one table; this reads every org_id default, so a table left on the
  // fallback, or one that gains it again, is named here.
  test("no org_id default falls back to organization 1", async () => {
    const defaults = await prisma.$queryRaw<
      Array<{ table: string; expr: string }>
    >`
      SELECT c.relname AS "table", pg_get_expr(d.adbin, d.adrelid) AS expr
      FROM pg_attrdef d
      JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
      JOIN pg_class c ON c.oid = d.adrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND a.attname = 'org_id'
      ORDER BY 1`;
    // NOTE: 42 since `webhooks` and `webhook_deliveries` (fazer-ai/projects#684).
    expect(defaults.length).toBe(42);
    expect(defaults.filter(({ expr }) => expr !== "app_org_id()")).toEqual([]);
  });

  test("someone with a Pessoal in organization 1 gets one in a second organization", async () => {
    const other = await openOrganization();
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const first = await runInOrganization(1n, ana.id, () =>
      ensurePersonalInbox(ana.id, 1n),
    );
    const second = await runInOrganization(other.id, ana.id, () =>
      ensurePersonalInbox(ana.id, other.id),
    );
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(
      await prisma.project.count({
        where: { ownerId: ana.id, kind: "PERSONAL" },
      }),
    ).toBe(2);
    // NOTE: still one per person in each organization.
    const again = await runInOrganization(other.id, ana.id, () =>
      ensurePersonalInbox(ana.id, other.id),
    );
    expect(again).toBe(second);
  });

  test("changing users.role in the database moves no role in organization 1", async () => {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      orgRole: "member",
    });
    await prisma.$executeRaw`UPDATE users SET role = 'ADMIN' WHERE id = ${ana.id}`;
    const member = await prisma.organizationMember.findUniqueOrThrow({
      where: { orgId_userId: { orgId: 1n, userId: ana.id } },
      select: { role: true },
    });
    expect(member.role).toBe("member");
    const triggers = await prisma.$queryRaw<Array<{ name: string }>>`
      SELECT t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'users_role_org_sync' AND c.relnamespace = current_schema()::regnamespace`;
    expect(triggers).toEqual([]);
  });
});
