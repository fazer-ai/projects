import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import { createHuman } from "./helpers/principals";

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.4). The catalog says every table
// whose rows belong to an organization has row-level security enabled and forced, with a policy that
// reads the transaction's organization; and every table without `org_id` is one section 3.1 calls
// global. A table added later that forgets its policy, or a global table nobody classified, fails
// here by name.
const GLOBAL_TABLES = [
  "_prisma_migrations",
  // NOTE: fazer-ai/projects#654. The instance operator's destinations of reported problems and the record
  // of each delivery: no organization of their own, and no policy either (OPERATOR_ONLY_TABLES below).
  "bug_report_deliveries",
  "bug_report_destinations",
  "community_grants",
  // NOTE: fazer-ai/projects#1235. A person's own forge accounts: a credential, like a passkey.
  "forge_connections",
  "mcp_oauth_clients",
  "notification_preferences",
  // NOTE: fazer-ai/projects#1546. A sign-in through the OpenID provider: how a person signs in, and the
  // provider's sessions and logouts, none of it any organization's.
  "oidc_auth_requests",
  "oidc_identities",
  "oidc_logouts",
  "oidc_pending_sign_ins",
  "oidc_sessions",
  "organizations",
  "passkeys",
  // NOTE: fazer-ai/projects#1188. The wrong passwords counted per account or per typed address: how a
  // person signs in, not any organization's.
  "password_failures",
  "password_reset_codes",
  "project_access_migration_report",
  // NOTE: fazer-ai/projects#705. A push subscription is a person's browser, like their notification
  // preferences: no organization (docs/organizations.md).
  "push_subscriptions",
  // NOTE: fazer-ai/projects#1033. The command a person's terminal reopens a session with: theirs, not an
  // organization's.
  "resume_command_templates",
  "signup_codes",
  // NOTE: fazer-ai/projects#1548, the sessions a sign-out ended: how a person signs in.
  "ended_sessions",
  "two_factor_challenges",
  "two_factor_recovery_codes",
  "users",
  "webauthn_challenges",
  "webauthn_consumed_challenges",
];

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). A table that names an organization
// and that the app role must not reach at all, the internal reason of a suspension included: forced
// row-level security with no policy, so only the system client reads or writes it.
// NOTE: in the catalog's order, by name.
const OPERATOR_ONLY_TABLES = [
  "bug_report_deliveries",
  "bug_report_destinations",
  "operator_audit",
];

describeIntegration("row-level security in the catalog", () => {
  test("every table with an org_id is bound by a policy on the transaction's organization, and every other is a global one", async () => {
    const tables = await prisma.$queryRaw<
      Array<{
        name: string;
        hasOrg: boolean;
        enabled: boolean;
        forced: boolean;
        readsOrg: boolean;
      }>
    >`
      SELECT c.relname AS name,
             EXISTS (SELECT 1 FROM information_schema.columns col
                     WHERE col.table_schema = 'public' AND col.table_name = c.relname
                       AND col.column_name = 'org_id') AS "hasOrg",
             c.relrowsecurity AS enabled,
             c.relforcerowsecurity AS forced,
             EXISTS (SELECT 1 FROM pg_policies p
                     WHERE p.schemaname = 'public' AND p.tablename = c.relname
                       AND (coalesce(p.qual, '') || coalesce(p.with_check, '')) LIKE '%app_org_id()%') AS "readsOrg"
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      ORDER BY c.relname
    `;
    const unbound = tables
      .filter(
        (t) =>
          t.hasOrg &&
          !OPERATOR_ONLY_TABLES.includes(t.name) &&
          !(t.enabled && t.forced && t.readsOrg),
      )
      .map((t) => t.name);
    expect(unbound).toEqual([]);
    const policies = await prisma.$queryRaw<Array<{ name: string }>>`
      SELECT tablename AS name FROM pg_policies WHERE schemaname = 'public'
    `;
    expect(
      tables
        .filter((t) => OPERATOR_ONLY_TABLES.includes(t.name))
        .map((t) => ({
          name: t.name,
          enabled: t.enabled,
          forced: t.forced,
          policies: policies.filter((p) => p.name === t.name).length,
        })),
    ).toEqual(
      OPERATOR_ONLY_TABLES.map((name) => ({
        name,
        enabled: true,
        forced: true,
        policies: 0,
      })),
    );
    const unclassified = tables
      .filter((t) => !t.hasOrg && !GLOBAL_TABLES.includes(t.name))
      .map((t) => t.name);
    expect(unclassified).toEqual([]);
    // NOTE: the tenant table has no org_id, and is bound by its own policies (section 7.2).
    const tenant = tables.find((t) => t.name === "organizations");
    expect(tenant).toMatchObject({
      enabled: true,
      forced: true,
      readsOrg: true,
    });
    expect(tables.filter((t) => t.hasOrg).length).toBeGreaterThan(25);
  });

  test("the app's connection is neither a superuser nor BYPASSRLS, and the system client's bypasses", async () => {
    const { SQL } = await import("bun");
    const app = new SQL(process.env.DATABASE_URL as string);
    try {
      const [own] = await app`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
      `;
      expect(own).toEqual({ rolsuper: false, rolbypassrls: false });
    } finally {
      await app.end();
    }
    const [system] = await prisma.$queryRaw<Array<{ bypasses: boolean }>>`
      SELECT (rolsuper OR rolbypassrls) AS bypasses FROM pg_roles WHERE rolname = current_user
    `;
    expect(system?.bypasses).toBe(true);
  });

  // NOTE: with the policies in every subquery, the feed's query is estimated past `jit_above_cost` and
  // compiling it cost 0.7 to 9 s a read (#747). The app's unit of work turns JIT off with the
  // organization, in a lone statement and in an interactive transaction alike.
  test("the app's unit of work runs with JIT off, a lone statement and an interactive transaction alike", async () => {
    const { default: app } = await import("@/api/lib/prisma");
    const { runInOrganization } = await import("@/api/lib/org-context");
    const read = () =>
      app.$queryRaw<
        Array<{ jit: string }>
      >`SELECT current_setting('jit') AS jit`;
    const lone = await runInOrganization(1n, null, read);
    expect(lone[0]?.jit).toBe("off");
    const inTransaction = await runInOrganization(1n, null, () =>
      app.$transaction(
        (tx) =>
          tx.$queryRaw<
            Array<{ jit: string }>
          >`SELECT current_setting('jit') AS jit`,
      ),
    );
    expect(inTransaction[0]?.jit).toBe("off");
  });

  // NOTE: section 7.2. In organization 1, a person reads the memberships of organization 1 and their
  // own in any other (what the switcher lists), and the organizations they are in; they write a
  // membership of no other organization, their own included.
  test("a person reads their own memberships and organizations in every organization, and writes memberships only in the current one", async () => {
    await dropOtherOrganizations();
    try {
      await openOrganization(2n, "org-b");
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const beto = await createHuman({
        email: "beto@example.com",
        handle: "beto",
      });
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: ana.id, role: "member" },
      });
      await prisma.organizationMember.deleteMany({
        where: { userId: beto.id },
      });
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: beto.id, role: "owner" },
      });
      const { SQL } = await import("bun");
      const app = new SQL({ url: process.env.DATABASE_URL as string, max: 1 });
      try {
        const seen = await app.begin(async (tx) => {
          await tx`SELECT set_config('app.org_id', '1', true), set_config('app.user_id', ${ana.id.toString()}, true)`;
          const members = await tx`
            SELECT org_id::text AS org, user_id::text AS "user" FROM organization_members
            WHERE user_id IN (${ana.id}, ${beto.id}) ORDER BY org_id, user_id
          `;
          const organizations =
            await tx`SELECT id::text AS id FROM organizations ORDER BY id`;
          let wroteOther = "written";
          await tx`SAVEPOINT probe`;
          try {
            await tx`UPDATE organization_members SET role = 'admin' WHERE org_id = 2 AND user_id = ${ana.id}`;
            const [row] =
              await tx`SELECT role::text AS role FROM organization_members WHERE org_id = 2 AND user_id = ${ana.id}`;
            wroteOther = row?.role === "admin" ? "written" : "untouched";
          } catch {
            wroteOther = "refused";
          }
          await tx`ROLLBACK TO SAVEPOINT probe`;
          return {
            members: members.map(
              (m: { org: string; user: string }) =>
                `${m.org}:${m.user === ana.id.toString() ? "ana" : "beto"}`,
            ),
            organizations: organizations.map((o: { id: string }) => o.id),
            wroteOther,
          };
        });
        expect(seen).toEqual({
          members: ["1:ana", "2:ana"],
          organizations: ["1", "2"],
          wroteOther: "untouched",
        });
      } finally {
        await app.end();
      }
    } finally {
      await dropOtherOrganizations();
    }
  });
});
