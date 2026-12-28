import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { issueAccessToken } from "@/api/features/mcp/oauth/tokens";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  agentWithKey,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#646, slice S3b (docs/organizations.md sections 2.3 and 6). `admin` splits
// in two. The organization's (its oversight of agents and keys, the statuses, every private project
// of the organization) is held by its owners and admins, by their role in it, on a session, a key
// and an OAuth grant alike. The instance's (the Admin page, the MCP clients, the job queue) is the
// operator's: a browser session of a `users.role = ADMIN`, never a key, and it grants nothing inside
// an organization. olga owns organization 1 and is no operator; oscar is the operator and only a
// member. Each reaches its own half and nothing of the other.

// NOTE: fazer-ai/projects#654. A test that turns the bug reports on hands them back as they were.
const BUG_REPORTS_DEFAULT = config.bugReports.enabled;

const OPERATOR_PREFIXES = [
  "/admin/",
  "/mcp/admin/",
  "/v1/admin/jobs",
  "/updates",
];

describeIntegration(
  "the organization's admin and the instance operator",
  () => {
    beforeAll(() => snapshotSeedStatuses());
    beforeEach(() => resetTaskFixtures());
    afterEach(async () => {
      config.bugReports.enabled = BUG_REPORTS_DEFAULT;
      await prisma.bugReportDestination.deleteMany({});
      await resetTaskFixtures();
      await dropOtherOrganizations();
    });

    async function world() {
      const olga = await createHuman({
        email: "olga@example.com",
        handle: "olga",
        orgRole: "owner",
      });
      const oscar = await createHuman({
        email: "oscar@example.com",
        handle: "oscar",
        role: "ADMIN",
        orgRole: "member",
      });
      const mia = await createHuman({
        email: "mia@example.com",
        handle: "mia",
      });
      const asOlga = withCookie(await sessionCookieFor(olga));
      const asOscar = withCookie(await sessionCookieFor(oscar));
      const asMia = withCookie(await sessionCookieFor(mia));
      return { olga, oscar, mia, asOlga, asOscar, asMia };
    }

    const adminKeyBody = {
      name: "com-admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    };

    async function defaultAgentId(headers: Record<string, string>) {
      const list = await okJson<{
        data: Array<{ id: string; isDefault: boolean }>;
      }>(await api("/api/v1/agents", { headers }));
      return list.data.find((agent) => agent.isDefault)?.id as string;
    }

    test("the operator's routes are the operator's alone, and every one is listed", async () => {
      const { mia, asOlga, asOscar } = await world();
      const calls: Array<[string, string, unknown?]> = [
        ["GET", "/admin/stats"],
        ["GET", "/admin/limits"],
        ["GET", "/admin/users"],
        ["GET", "/admin/users/pending-count"],
        ["POST", "/admin/users/999999/verify", {}],
        ["DELETE", "/admin/users/999999/pending"],
        ["PATCH", `/admin/users/${mia.id}/role`, { role: "USER" }],
        // NOTE: fazer-ai/projects#859.
        ["PATCH", `/admin/users/${mia.id}/organization-limit`, { limit: 20 }],
        ["GET", "/admin/deletions"],
        [
          "POST",
          "/admin/deletions/organizations",
          { slug: "nao-existe", orgId: "1", reason: "teste" },
        ],
        ["GET", "/admin/deletions/organizations/nao-existe"],
        // NOTE: fazer-ai/projects#944.
        ["GET", "/admin/deletions/accounts"],
        [
          "POST",
          "/admin/deletions/accounts",
          { userId: "999999", handle: "nao-existe", reason: "teste" },
        ],
        ["DELETE", "/admin/deletions/999999"],
        // NOTE: fazer-ai/projects#887.
        ["GET", "/admin/organizations"],
        ["POST", "/admin/organizations/999999/suspension", { reason: "abuso" }],
        ["DELETE", "/admin/organizations/999999/suspension"],
        ["GET", "/mcp/admin/clients"],
        [
          "POST",
          "/mcp/admin/clients",
          { name: "Cliente", redirectUris: ["https://example.com/callback"] },
        ],
        ["PATCH", "/mcp/admin/clients/nao-existe", { name: "Outro" }],
        ["DELETE", "/mcp/admin/clients/nao-existe"],
        ["GET", "/mcp/admin/tokens"],
        ["DELETE", "/mcp/admin/tokens/999999"],
        ["GET", "/v1/admin/jobs"],
        ["POST", "/v1/admin/jobs/999999/retry", {}],
        ["GET", "/updates"],
        // NOTE: fazer-ai/projects#654, with the bug reports on for this test (off, every one is 404).
        ["GET", "/admin/bug-reports"],
        ["GET", "/admin/bug-reports/summary"],
        ["GET", "/admin/bug-reports/999999"],
        ["PATCH", "/admin/bug-reports/999999", { status: "triaged" }],
        [
          "POST",
          "/admin/bug-reports/999999/outcome",
          { status: "accepted", expectedStatus: "new" },
        ],
        ["GET", "/admin/bug-reports/999999/attachments/999999"],
        ["POST", "/admin/bug-reports/999999/messages", { body: "Oi" }],
        ["POST", "/admin/bug-reports/999999/read", {}],
        [
          "POST",
          "/admin/bug-reports/999999/issue",
          {
            destinationId: "999999",
            title: "Título",
            body: "Corpo",
            confirmReviewed: true,
            revision: "r",
          },
        ],
        ["GET", "/admin/bug-report-destinations"],
        [
          "POST",
          "/admin/bug-report-destinations",
          { kind: "email", name: "Equipe", addresses: ["time@example.com"] },
        ],
        ["PATCH", "/admin/bug-report-destinations/999999", { name: "Outro" }],
        ["DELETE", "/admin/bug-report-destinations/999999"],
        ["POST", "/admin/bug-report-destinations/999999/test", {}],
        ["GET", "/admin/bug-report-destinations/999999/secret"],
        ["GET", "/admin/bug-report-destinations/999999/tracker"],
      ];
      config.bugReports.enabled = true;
      // NOTE: a route added under the operator's prefixes is driven here or fails by name.
      const spec = (await Bun.file("openapi.json").json()) as {
        paths: Record<string, Record<string, unknown>>;
      };
      const listed = new Set(
        calls.map(
          ([method, path]) =>
            `${method} ${path.replace(/\/(\d+|nao-existe)(?=\/|$)/g, "/{x}")}`,
        ),
      );
      const missing: string[] = [];
      for (const [path, item] of Object.entries(spec.paths)) {
        if (!OPERATOR_PREFIXES.some((prefix) => path.startsWith(prefix)))
          continue;
        for (const method of Object.keys(item)) {
          const key = `${method.toUpperCase()} ${path.replace(/\{\w+\}/g, "{x}")}`;
          if (!listed.has(key)) missing.push(key);
        }
      }
      expect(missing).toEqual([]);

      const refused: string[] = [];
      const reached: string[] = [];
      for (const [method, path, body] of calls) {
        const asOwner = await json(`/api${path}`, method, body ?? {}, asOlga);
        if (asOwner.status !== 403)
          refused.push(`${method} ${path}: owner got ${asOwner.status}`);
        const asOperator = await json(
          `/api${path}`,
          method,
          body ?? {},
          asOscar,
        );
        if (asOperator.status === 401 || asOperator.status === 403) {
          reached.push(`${method} ${path}: operator got ${asOperator.status}`);
        }
      }
      expect(refused).toEqual([]);
      expect(reached).toEqual([]);

      // NOTE: the operator's own key, `admin` scope or not, is told these routes are the web app's.
      const oscarKey = await agentWithKey(asOscar, "oscar-robo");
      const byKey = await api("/api/v1/admin/jobs", {
        headers: oscarKey.headers,
      });
      expect(byKey.status).toBe(403);
      expect(((await byKey.json()) as { error: string }).error).toBe(
        "This is managed from the web app, not with an API key",
      );
    });

    // NOTE: fazer-ai/projects#648. The operator's routes and a person's own agents are the instance's,
    // not one organization's: under row-level security they reach the rows of every organization,
    // the operator's session being in organization 1 notwithstanding.
    test("the operator's tokens and jobs, and an agent's deactivation, reach every organization", async () => {
      const { asOscar, asMia } = await world();
      await openOrganization();
      const agentId = BigInt(await defaultAgentId(asMia));
      const client = await prisma.mcpOAuthClient.create({
        data: {
          clientId: `cliente-${crypto.randomUUID()}`,
          name: "Cliente",
          redirectUris: ["http://localhost/callback"],
        },
      });
      const grant = { clientId: client.clientId, agentId, orgId: 2n };
      await prisma.$transaction((tx) =>
        issueAccessToken(tx, {
          ...grant,
          scopes: ["read"],
          resource: "MCP",
          notAfter: new Date(Date.now() + 3_600_000),
        }),
      );
      const access = await prisma.mcpOAuthAccessToken.findFirstOrThrow({
        where: grant,
      });
      await prisma.mcpOAuthClientApproval.create({
        data: { ...grant, scopes: ["read"] },
      });
      const job = await prisma.job.create({
        data: {
          orgId: 2n,
          kind: "noop.org-2",
          dedupeKey: "dead",
          runAt: new Date(),
          payload: {},
          status: "DEAD",
          attempts: 5,
          maxAttempts: 5,
          lastError: "boom",
        },
      });
      try {
        const tokens = await okJson<{ tokens: Array<{ id: string }> }>(
          await api("/api/mcp/admin/tokens", { headers: asOscar }),
        );
        expect(tokens.tokens.map((t) => t.id)).toContain(access.id.toString());
        expect(
          (
            await json(
              `/api/v1/admin/jobs/${job.id}/retry`,
              "POST",
              {},
              asOscar,
            )
          ).status,
        ).toBe(200);
        expect(
          (await prisma.job.findUniqueOrThrow({ where: { id: job.id } }))
            .status,
        ).toBe("PENDING");
        const revoked = await json(
          `/api/mcp/admin/tokens/${access.id}`,
          "DELETE",
          {},
          asOscar,
        );
        expect(revoked.status).toBeLessThan(300);
        expect(
          (
            await prisma.mcpOAuthAccessToken.findUniqueOrThrow({
              where: { id: access.id },
            })
          ).revokedAt,
        ).not.toBeNull();

        // NOTE: Codex r16 on #747: mia lists and cuts her agent's connection in organization 2 from
        // her session in organization 1: the approval there is forgotten (its tokens were revoked above).
        const mine = await okJson<{
          connections: Array<{ clientId: string; agent: { id: string } }>;
        }>(await api("/api/mcp/me/connections", { headers: asMia }));
        expect(
          mine.connections.some(
            (c) =>
              c.clientId === client.clientId && c.agent.id === String(agentId),
          ),
        ).toBe(true);
        const cut = await json(
          `/api/mcp/me/connections/${agentId}/${client.clientId}`,
          "DELETE",
          {},
          asMia,
        );
        expect(cut.status).toBeLessThan(300);
        expect(
          await prisma.mcpOAuthClientApproval.count({ where: grant }),
        ).toBe(0);
        await prisma.mcpOAuthClientApproval.create({
          data: { ...grant, scopes: ["read"] },
        });

        // NOTE: mia's agent, deactivated from her session in organization 1, forgets its approval in 2.
        const patched = await json(
          `/api/v1/agents/${agentId}`,
          "PATCH",
          { deactivated: true },
          asMia,
        );
        expect(patched.status).toBe(200);
        expect(
          await prisma.mcpOAuthClientApproval.count({ where: grant }),
        ).toBe(0);
      } finally {
        await prisma.job.delete({ where: { id: job.id } });
        await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
      }
    });

    test("the organization's admin is its owner's, on a session and on a key, never the operator's", async () => {
      const { mia, asOlga, asOscar, asMia } = await world();
      const miaKey = await agentWithKey(asMia, "mia-robo");
      const keyRow = await prisma.apiKey.findFirstOrThrow({
        where: { userId: BigInt(miaKey.id) },
        select: { id: true },
      });

      // NOTE: the oversight of agents and keys.
      expect(
        (await api("/api/v1/admin/agents", { headers: asOscar })).status,
      ).toBe(403);
      const oversight = await okJson<{ data: Array<{ handle: string }> }>(
        await api("/api/v1/admin/agents", { headers: asOlga }),
      );
      expect(oversight.data.map((agent) => agent.handle)).toContain("mia-robo");
      expect(
        (
          await json(
            `/api/v1/admin/api-keys/${keyRow.id}`,
            "DELETE",
            {},
            asOscar,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await json(
            `/api/v1/admin/api-keys/${keyRow.id}`,
            "DELETE",
            {},
            asOlga,
          )
        ).status,
      ).toBe(200);

      // NOTE: the statuses, the one /v1 write that takes `admin`; the same list back changes nothing.
      const statuses = {
        statuses: (
          await okJson<{ data: unknown[] }>(
            await api("/api/v1/statuses", { headers: asOlga }),
          )
        ).data,
      };
      expect(
        (await json("/api/v1/statuses", "PUT", statuses, asOscar)).status,
      ).toBe(403);
      expect(
        (await json("/api/v1/statuses", "PUT", statuses, asOlga)).status,
      ).toBe(200);

      // NOTE: a key holds `admin` only for an owner or admin of its organization.
      const olgaAgent = await defaultAgentId(asOlga);
      const olgaKey = await json(
        `/api/v1/agents/${olgaAgent}/api-keys`,
        "POST",
        adminKeyBody,
        asOlga,
      );
      expect(olgaKey.status).toBe(201);
      const { token } = (await olgaKey.json()) as { token: string };
      const listedByKey = await callTool(token, "admin_agents_list");
      expect(listedByKey.isError).toBeUndefined();
      const oscarAgent = await defaultAgentId(asOscar);
      expect(
        (
          await json(
            `/api/v1/agents/${oscarAgent}/api-keys`,
            "POST",
            adminKeyBody,
            asOscar,
          )
        ).status,
      ).toBe(403);
      // NOTE: demoted in the organization, olga's key loses `admin` on its next call (with another
      // owner, since the database refuses to leave an organization with none).
      await createHuman({
        email: "otto@example.com",
        handle: "otto",
        orgRole: "owner",
      });
      await prisma.organizationMember.update({
        where: {
          orgId_userId: {
            orgId: 1n,
            userId: (
              await prisma.user.findUniqueOrThrow({ where: { handle: "olga" } })
            ).id,
          },
        },
        data: { role: "member" },
      });
      const after = await callTool(token, "admin_agents_list");
      expect(after.isError).toBe(true);
      expect(mia.role).toBe("USER");
    });

    test("an owner sees every private project of the organization, and the operator by role alone sees none", async () => {
      const { asOlga, asOscar, asMia } = await world();
      const hidden = await okJson<{ id: string }>(
        await json(
          "/api/v1/projects",
          "POST",
          { title: "Só da Mia", access: "PRIVATE" },
          asMia,
        ),
        201,
      );
      expect(
        (await api(`/api/v1/projects/${hidden.id}`, { headers: asOlga }))
          .status,
      ).toBe(200);
      expect(
        (await api(`/api/v1/projects/${hidden.id}`, { headers: asOscar }))
          .status,
      ).toBe(404);
    });

    test("an organization's admin oversees its own members' agents and keys, not another's", async () => {
      const { asOlga } = await world();
      await openOrganization(2n, "org-b");
      const bia = await createHuman({
        email: "bia@example.com",
        handle: "bia",
      });
      await prisma.organizationMember.deleteMany({ where: { userId: bia.id } });
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: bia.id, role: "owner" },
      });
      const biaAgent = await agentWithKey(
        withCookie(await sessionCookieFor(bia), {
          "X-Organization": "org-b",
          "X-Organization-Id": "org-b:",
        }),
        "bia-robo",
      );
      // NOTE: a key of organization 2 holding `admin`, the way one minted there will (S8).
      await prisma.apiKey.updateMany({
        where: { userId: BigInt(biaAgent.id) },
        data: {
          orgId: 2n,
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      const token = biaAgent.headers.Authorization?.replace(
        "Bearer ",
        "",
      ) as string;
      const listed = await callTool(token, "admin_agents_list");
      expect(listed.isError).toBeUndefined();
      const handles = (
        listed.structuredContent as { data: Array<{ handle: string }> }
      ).data.map((agent) => agent.handle);
      expect(handles).toContain("bia-robo");
      expect(handles).not.toContain("olga");

      const oversight = await okJson<{ data: Array<{ handle: string }> }>(
        await api("/api/v1/admin/agents", { headers: asOlga }),
      );
      expect(oversight.data.map((agent) => agent.handle)).not.toContain(
        "bia-robo",
      );
      const biaKey = await prisma.apiKey.findFirstOrThrow({
        where: { userId: BigInt(biaAgent.id) },
        select: { id: true },
      });
      expect(
        (
          await json(
            `/api/v1/admin/api-keys/${biaKey.id}`,
            "DELETE",
            {},
            asOlga,
          )
        ).status,
      ).toBe(404);
    });

    test("a person in two organizations holds admin by the key's organization, and each sees only its own keys", async () => {
      const { mia, asOlga, asMia } = await world();
      await openOrganization(2n, "org-b");
      // NOTE: mia is a member of organization 1 and the owner of organization 2. Her membership of 1
      // is the older row, so a lookup that ignores the key's organization reads `member` for both.
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: mia.id, role: "owner" },
      });
      const miaAgent = await agentWithKey(asMia, "mia-robo");
      const second = await json(
        `/api/v1/agents/${miaAgent.id}/api-keys`,
        "POST",
        { name: "da-org-b", scopes: ["read", "write"] },
        asMia,
      );
      expect(second.status).toBe(201);
      const { token } = (await second.json()) as { token: string };
      const orgBKey = await prisma.apiKey.findFirstOrThrow({
        where: { userId: BigInt(miaAgent.id), name: "da-org-b" },
        select: { id: true },
      });
      await prisma.apiKey.update({
        where: { id: orgBKey.id },
        data: {
          orgId: 2n,
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      expect(
        (await callTool(token, "admin_agents_list")).isError,
      ).toBeUndefined();
      // NOTE: her key of organization 1 with `admin` is still a member's: dropped.
      await prisma.apiKey.updateMany({
        where: { userId: BigInt(miaAgent.id), name: "agent-key" },
        data: {
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      const orgAToken = miaAgent.headers.Authorization?.replace(
        "Bearer ",
        "",
      ) as string;
      expect((await callTool(orgAToken, "admin_agents_list")).isError).toBe(
        true,
      );

      const oversight = await okJson<{
        data: Array<{ handle: string; apiKeys: Array<{ id: string }> }>;
      }>(await api("/api/v1/admin/agents", { headers: asOlga }));
      const robo = oversight.data.find((agent) => agent.handle === "mia-robo");
      expect(robo?.apiKeys.map((key) => key.id)).not.toContain(
        orgBKey.id.toString(),
      );
      expect(robo?.apiKeys).toHaveLength(1);
    });

    test("with one organization, the Admin page moves the role there too", async () => {
      const { olga, mia, asOscar } = await world();
      expect(
        (
          await json(
            `/api/admin/users/${mia.id}/role`,
            "PATCH",
            { role: "ADMIN" },
            asOscar,
          )
        ).status,
      ).toBe(200);
      const roleOf = async (userId: bigint) =>
        (
          await prisma.organizationMember.findUniqueOrThrow({
            where: { orgId_userId: { orgId: 1n, userId } },
          })
        ).role;
      expect(await roleOf(mia.id)).toBe("admin");
      expect(
        (
          await json(
            `/api/admin/users/${mia.id}/role`,
            "PATCH",
            { role: "USER" },
            asOscar,
          )
        ).status,
      ).toBe(200);
      expect(await roleOf(mia.id)).toBe("member");
      // NOTE: olga is the organization's only owner: demoting her would leave it with none.
      const refused = await json(
        `/api/admin/users/${olga.id}/role`,
        "PATCH",
        { role: "USER" },
        asOscar,
      );
      expect(refused.status).toBe(409);
      expect(await roleOf(olga.id)).toBe("owner");
    });
  },
);
