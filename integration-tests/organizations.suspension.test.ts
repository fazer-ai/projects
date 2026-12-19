import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { completeSetup } from "@/api/features/auth/setup.service";
import { resetAccessDedupeForTests } from "@/api/features/core/access-records/access-records";
import { issueAccessToken } from "@/api/features/mcp/oauth/tokens";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
import { callTool, mcpRequest, rpc, toolData, toolError } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). The instance operator suspends an
// organization: every door into it answers 403 `organization_suspended` (a session, a key on REST and
// on MCP, an OAuth token on both, the socket), its members keep their other organizations, nothing is
// deleted, and reactivating gives every credential back as it was. Who suspended, when and why is
// the operator's record, never shown to the organization.

const app = (await import("@/app")).default;
const { setPublisher } = await import(
  "@/api/features/realtime/realtime.service"
);
const { BunWebSocket, BunResponse, BunFetch } = globalThis as unknown as {
  BunWebSocket: new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => WebSocket;
  BunResponse: typeof Response;
  BunFetch: typeof fetch;
};
const happyResponse = globalThis.Response;
let server: {
  port: number;
  publish(topic: string, data: string): unknown;
  stop(force: boolean): void;
} | null = null;

const SUSPENDED = 4423;
const REASON = "spam em massa pelo convite, marcador-interno-7f3a";

type Person = Awaited<ReturnType<typeof createHuman>>;

const cookieOf = (person: Person) =>
  sessionCookieFor({ ...person, googleId: null });

const inOrg = (cookie: string, slug: string) =>
  withCookie(cookie, {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });

async function world() {
  const B = 2n;
  await openOrganization(B, "outra");
  const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
  await prisma.organizationMember.create({
    data: { orgId: B, userId: ana.id, role: "owner" },
  });
  const operator = await createHuman({
    email: "op@example.com",
    handle: "op",
    role: "ADMIN",
  });
  const asAna = await cookieOf(ana);
  const asOperator = withCookie(await cookieOf(operator));
  // NOTE: a key of Ana's default agent in the organization that will be suspended.
  const agent = await defaultAgentOf(ana.id);
  const minted = await json(
    `/api/v1/agents/${agent.id}/api-keys`,
    "POST",
    { name: "chave", scopes: ["read", "write"] },
    inOrg(asAna, "outra"),
  );
  expect(minted.status).toBe(201);
  const { token: key } = (await minted.json()) as { token: string };
  const client = await prisma.mcpOAuthClient.create({
    data: {
      clientId: "suspension-client",
      name: "Suspension",
      redirectUris: ["http://localhost/cb"],
    },
  });
  const mint = async (resource: "REST" | "MCP") =>
    (
      await issueAccessToken(prisma, {
        clientId: client.clientId,
        agentId: agent.id,
        orgId: B,
        scopes: ["read", "write"],
        resource,
        notAfter: new Date(Date.now() + 3_600_000),
      })
    ).token;
  return {
    B,
    ana,
    operator,
    asAna,
    asOperator,
    key,
    restToken: await mint("REST"),
    mcpToken: await mint("MCP"),
  };
}

const suspend = (
  asOperator: Record<string, string>,
  id: bigint,
  reason = REASON,
) =>
  json(
    `/api/admin/organizations/${id}/suspension`,
    "POST",
    { reason },
    asOperator,
  );

const reactivate = (asOperator: Record<string, string>, id: bigint) =>
  api(`/api/admin/organizations/${id}/suspension`, {
    method: "DELETE",
    headers: asOperator,
  });

async function expectSuspended(res: Response, orgId = 2n) {
  expect(res.status).toBe(403);
  expect(res.headers.get("x-organization-error")).toBe(
    "organization_suspended",
  );
  // NOTE: the refusal names the organization, so a page acts only on its own (Codex r1 on #895).
  expect(res.headers.get("x-organization-error-id")).toBe(orgId.toString());
  const body = (await res.json()) as { code: string; error: string };
  expect(body.code).toBe("organization_suspended");
  // NOTE: the internal reason never reaches the organization.
  expect(JSON.stringify(body)).not.toContain("marcador-interno");
}

// NOTE: the close code, and how many messages the socket heard before it: a refused socket hears none
// (no presence snapshot, nothing of the organization) and is closed by the server. An admitted one is
// closed by the test only once the presence snapshot arrives, the proof that the server joined it to
// the organization (Codex r25 on #895). The timeout only bounds a failure.
function socketOutcome(cookie: string, org: string) {
  const ws = new BunWebSocket(
    `ws://localhost:${server?.port}/api/realtime/echo?org=${org}&org_id=`,
    { headers: { Cookie: cookie } },
  );
  let heard = 0;
  ws.addEventListener("message", (event) => {
    heard += 1;
    const data = JSON.parse(String((event as MessageEvent).data)) as {
      type?: string;
    };
    if (data.type === "tick") ws.close(1000, "test");
  });
  return new Promise<{ code: number; heard: number }>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("WebSocket did not close within 5s")),
      5_000,
    );
    ws.addEventListener("close", (event) => {
      clearTimeout(timeout);
      resolve({ code: (event as CloseEvent).code, heard });
    });
  });
}

const socketCode = async (cookie: string, org: string) =>
  (await socketOutcome(cookie, org)).code;

describeIntegration("suspending an organization (#887)", () => {
  beforeAll(() => snapshotSeedStatuses());
  beforeEach(async () => {
    await dropOtherOrganizations();
  });
  afterEach(async () => {
    await prisma.mcpOAuthClient.deleteMany({
      where: { clientId: "suspension-client" },
    });
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test("every door into a suspended organization answers 403 organization_suspended, and reactivating opens them all again", async () => {
    const w = await world();
    const tasksBefore = await prisma.task.count({ where: { orgId: w.B } });
    const keysBefore = await prisma.apiKey.count({
      where: { orgId: w.B, revokedAt: null },
    });

    expect((await suspend(w.asOperator, w.B)).status).toBe(200);

    await expectSuspended(
      await api("/api/v1/organization", { headers: inOrg(w.asAna, "outra") }),
    );
    // NOTE: a write is refused before it writes.
    await expectSuspended(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "durante a suspensão" },
        inOrg(w.asAna, "outra"),
      ),
    );
    await expectSuspended(
      await api("/api/v1/me", { headers: withBearer(w.key) }),
    );
    // NOTE: fazer-ai/projects#677. Asking for an export and downloading one are doors too: the
    // refusal comes before the route reads the export, so no file of the organization leaves it.
    await expectSuspended(
      await json(
        "/api/v1/exports",
        "POST",
        { scope: "personal" },
        inOrg(w.asAna, "outra"),
      ),
    );
    await expectSuspended(
      await json(
        "/api/v1/exports",
        "POST",
        { scope: "personal" },
        withBearer(w.key),
      ),
    );
    await expectSuspended(
      await api("/api/v1/exports/1/download", {
        headers: inOrg(w.asAna, "outra"),
      }),
    );
    await expectSuspended(
      await api("/api/v1/exports/1/download", { headers: withBearer(w.key) }),
    );
    await expectSuspended(
      await api("/api/v1/me", { headers: withBearer(w.restToken) }),
    );
    await expectSuspended(
      await mcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        withBearer(w.key),
      ),
    );
    await expectSuspended(
      await mcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        withBearer(w.mcpToken),
      ),
    );

    // NOTE: the person keeps the organizations that are not suspended.
    const home = await api("/api/v1/organization", {
      headers: inOrg(w.asAna, "org"),
    });
    expect(home.status).toBe(200);
    const me = (await (
      await api("/api/auth/me", { headers: inOrg(w.asAna, "outra") })
    ).json()) as {
      organizationSuspended: boolean;
      organizations: Array<{ slug: string; suspended: boolean }>;
    };
    expect(me.organizationSuspended).toBe(true);
    expect(me.organizations.map((o) => [o.slug, o.suspended]).sort()).toEqual([
      ["org", false],
      ["outra", true],
    ]);
    expect(JSON.stringify(me)).not.toContain("marcador-interno");

    expect((await reactivate(w.asOperator, w.B)).status).toBe(200);

    expect(
      (await api("/api/v1/organization", { headers: inOrg(w.asAna, "outra") }))
        .status,
    ).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(w.key) })).status,
    ).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(w.restToken) })).status,
    ).toBe(200);
    expect((await rpc(w.key, "tools/list")).status).toBe(200);
    expect((await rpc(w.mcpToken, "tools/list")).status).toBe(200);
    // NOTE: nothing was deleted or revoked on the way.
    expect(await prisma.task.count({ where: { orgId: w.B } })).toBe(
      tasksBefore,
    );
    expect(
      await prisma.apiKey.count({ where: { orgId: w.B, revokedAt: null } }),
    ).toBe(keysBefore);
  });

  test("no OAuth grant opens into a suspended organization: the consent screen answers 403", async () => {
    const w = await world();
    // NOTE: an unknown request is the consent's 404 for an active organization, so the 403 is the
    // suspension and nothing else.
    const consent = () =>
      api("/api/mcp/oauth/consent/req-desconhecido?org=outra", {
        headers: withCookie(w.asAna),
      });
    expect((await consent()).status).toBe(404);
    expect((await suspend(w.asOperator, w.B)).status).toBe(200);
    await expectSuspended(await consent());
    expect((await reactivate(w.asOperator, w.B)).status).toBe(200);
    expect((await consent()).status).toBe(404);
  });

  test("the operator lists and finds organizations, suspends with a reason, and the record says who, when and why", async () => {
    const w = await world();
    const listed = await api("/api/admin/organizations?search=outr", {
      headers: w.asOperator,
    });
    expect(listed.status).toBe(200);
    const page = (await listed.json()) as {
      organizations: Array<{ id: string; slug: string; suspension: unknown }>;
      total: number;
    };
    expect(page.organizations.map((o) => o.slug)).toEqual(["outra"]);
    expect(page.organizations[0]?.suspension).toBeNull();

    const blank = await suspend(w.asOperator, w.B, "   ");
    expect(blank.status).toBe(422);
    expect(((await blank.json()) as { code: string }).code).toBe(
      "reason_required",
    );
    expect(
      (
        await json(
          `/api/admin/organizations/${w.B}/suspension`,
          "POST",
          {},
          w.asOperator,
        )
      ).status,
    ).toBe(422);
    expect((await suspend(w.asOperator, w.B)).status).toBe(200);
    // NOTE: suspending twice, or reactivating an active one, is a conflict that changes nothing.
    const twice = await suspend(w.asOperator, w.B, "outro motivo");
    expect(twice.status).toBe(409);
    expect(((await twice.json()) as { code: string }).code).toBe(
      "already_suspended",
    );

    const after = (await (
      await api("/api/admin/organizations?search=outra", {
        headers: w.asOperator,
      })
    ).json()) as {
      organizations: Array<{
        suspension: {
          at: string;
          reason: string;
          by: { id: string; email: string | null } | null;
        } | null;
      }>;
    };
    const suspension = after.organizations[0]?.suspension;
    expect(suspension?.reason).toBe(REASON);
    expect(suspension?.by?.id).toBe(w.operator.id.toString());
    expect(Number.isNaN(Date.parse(suspension?.at ?? ""))).toBe(false);
    // NOTE: Codex r29 on #895. The audit row is dated with the suspension's own instant, taken after
    // the lock, not the transaction's start.
    const [suspendedRow] = await prisma.operatorAudit.findMany({
      where: { orgId: w.B, action: "organization.suspended" },
    });
    const current = await prisma.organization.findUnique({
      where: { id: w.B },
      select: { suspendedAt: true },
    });
    expect(suspendedRow?.createdAt.getTime()).toBe(
      current?.suspendedAt?.getTime(),
    );

    expect((await reactivate(w.asOperator, w.B)).status).toBe(200);
    const active = await reactivate(w.asOperator, w.B);
    expect(active.status).toBe(409);
    expect(((await active.json()) as { code: string }).code).toBe(
      "not_suspended",
    );

    const audit = await prisma.operatorAudit.findMany({
      where: { orgId: w.B },
      orderBy: { id: "asc" },
    });
    expect(
      audit.map((row) => [row.action, row.operatorId, row.reason, row.payload]),
    ).toEqual([
      ["organization.suspended", w.operator.id, REASON, { via: "WEB" }],
      ["organization.reactivated", w.operator.id, null, { via: "WEB" }],
    ]);
  });

  test("only the instance operator's session suspends, never organization 1, and an unknown organization is a 404", async () => {
    const w = await world();
    // NOTE: the owner of the organization is not the instance operator.
    expect((await suspend(withCookie(w.asAna), w.B)).status).toBe(403);
    expect((await suspend(withBearer(w.key), w.B)).status).toBe(403);
    const first = await suspend(w.asOperator, 1n);
    expect(first.status).toBe(409);
    expect(((await first.json()) as { code: string }).code).toBe(
      "default_organization",
    );
    const unknown = await suspend(w.asOperator, 9999n);
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { code: string }).code).toBe(
      "organization_not_found",
    );
    expect((await reactivate(w.asOperator, 9999n)).status).toBe(404);
    // NOTE: a page or a page size that is not a whole number from 1 is refused before it reaches the
    // offset (Codex r1 on #895: 1.01 and Infinity were a 500).
    for (const query of [
      "page=1.01",
      "page=Infinity",
      "page=0",
      "pageSize=1.5",
      "pageSize=0",
    ])
      expect(
        (
          await api(`/api/admin/organizations?${query}`, {
            headers: w.asOperator,
          })
        ).status,
      ).toBe(422);
    // NOTE: fazer-ai/projects#957 (docs/pagination.md). A page past the end answers the last page, and
    // a page size past the ceiling is refused naming it.
    const past = await api("/api/admin/organizations?page=100001", {
      headers: w.asOperator,
    });
    expect(past.status).toBe(200);
    expect(((await past.json()) as { page: number }).page).toBe(1);
    const tooBig = await api("/api/admin/organizations?pageSize=101", {
      headers: w.asOperator,
    });
    expect(tooBig.status).toBe(422);
    expect(await tooBig.json()).toMatchObject({
      code: "page_size_too_large",
      max: 100,
    });
    expect(await prisma.operatorAudit.count()).toBe(0);
    const outra = await prisma.organization.findUniqueOrThrow({
      where: { id: w.B },
    });
    expect(outra.suspendedAt).toBeNull();
  });

  test("the operator's agent suspends and reactivates through MCP with an admin key, and nobody else's sees the tools", async () => {
    const w = await world();
    const opAgent = await defaultAgentOf(w.operator.id);
    const adminKey = await json(
      `/api/v1/agents/${opAgent.id}/api-keys`,
      "POST",
      {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        instanceOperator: true,
      },
      w.asOperator,
    );
    expect(adminKey.status).toBe(201);
    const { token: opToken } = (await adminKey.json()) as { token: string };

    const listed = (await rpc(opToken, "tools/list")).body as {
      result: { tools: Array<{ name: string }> };
    };
    const names = listed.result.tools.map((t) => t.name);
    expect(names).toContain("operator_organization_suspend");
    expect(names).toContain("operator_organization_reactivate");
    expect(names).toContain("operator_organizations_list");
    // NOTE: an owner's key, even with every scope it may hold (`admin` in her own organization), does not
    // see them, and calling one is forbidden: the owner of an organization is not the instance operator.
    const anaAdmin = await json(
      `/api/v1/agents/${(await defaultAgentOf(w.ana.id)).id}/api-keys`,
      "POST",
      {
        name: "dona",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      inOrg(w.asAna, "outra"),
    );
    expect(anaAdmin.status).toBe(201);
    const { token: anaToken } = (await anaAdmin.json()) as { token: string };
    const anaList = (await rpc(anaToken, "tools/list")).body as {
      result: { tools: Array<{ name: string }> };
    };
    expect(
      anaList.result.tools.some((t) => t.name.startsWith("operator_")),
    ).toBe(false);
    expect(
      (
        await toolError(anaToken, "operator_organization_suspend", {
          organizationId: w.B.toString(),
          reason: REASON,
        })
      ).code,
    ).toBe("forbidden");
    expect(
      anaList.result.tools.some((t) => t.name === "admin_agents_list"),
    ).toBe(true);

    expect(
      (
        await toolError(opToken, "operator_organization_suspend", {
          organizationId: w.B.toString(),
          reason: " ",
          confirm: true,
        })
      ).code,
    ).toBe("invalid_arguments");
    const found = await toolData<{
      organizations: Array<{ id: string; suspension: unknown }>;
    }>(opToken, "operator_organizations_list", { search: "outra" });
    expect(found.organizations.map((o) => o.id)).toEqual([w.B.toString()]);
    // NOTE: Codex r3 on #895. The members' unsent offline changes do not come back, so the suspension
    // runs only with `confirm: true`, and without it nothing changes.
    expect(
      (
        await toolError(opToken, "operator_organization_suspend", {
          organizationId: w.B.toString(),
          reason: REASON,
        })
      ).code,
    ).toBe("confirmation_required");
    expect(
      (await prisma.organization.findUniqueOrThrow({ where: { id: w.B } }))
        .suspendedAt,
    ).toBeNull();
    // NOTE: Codex r8 on #895. The id forms every other tool takes: a number, and "#2".
    await toolData(opToken, "operator_organization_suspend", {
      organizationId: Number(w.B),
      reason: REASON,
      confirm: true,
    });
    await expectSuspended(
      await api("/api/v1/me", { headers: withBearer(w.key) }),
    );
    await toolData(opToken, "operator_organization_reactivate", {
      organizationId: `#${w.B}`,
    });
    // NOTE: Codex r23 on #895. A refusal says why, as REST does, with its stable code.
    const defaultRefused = await toolError(
      opToken,
      "operator_organization_suspend",
      {
        organizationId: "1",
        reason: REASON,
        confirm: true,
      },
    );
    expect(defaultRefused.code).toBe("conflict");
    expect(defaultRefused.message).toContain("cannot be suspended");
    // NOTE: the key counts only while its agent's owner is the instance operator: demoted, its
    // operator's tools are gone on the next call.
    await prisma.user.update({
      where: { id: w.operator.id },
      data: { role: "USER" },
    });
    const demoted = (await rpc(opToken, "tools/list")).body as {
      result: { tools: Array<{ name: string }> };
    };
    expect(
      demoted.result.tools.some((t) => t.name.startsWith("operator_")),
    ).toBe(false);
    await prisma.user.update({
      where: { id: w.operator.id },
      data: { role: "ADMIN" },
    });
    expect(
      (await api("/api/v1/me", { headers: withBearer(w.key) })).status,
    ).toBe(200);
    const audit = await prisma.operatorAudit.findMany({
      where: { orgId: w.B },
      orderBy: { id: "asc" },
    });
    expect(audit.map((row) => row.action)).toEqual([
      "organization.suspended",
      "organization.reactivated",
    ]);
    // NOTE: Codex r3 on #895. The record says what acted for the operator: MCP, the agent and the key.
    const keyId = (
      await prisma.apiKey.findFirstOrThrow({
        where: { userId: opAgent.id, instanceOperator: true },
      })
    ).id.toString();
    expect(audit.map((row) => row.payload)).toEqual([
      { via: "MCP", agentId: opAgent.id.toString(), keyId },
      { via: "MCP", agentId: opAgent.id.toString(), keyId },
    ]);
    expect(callTool).toBeDefined();
  });

  // NOTE: Codex r2 on #895. The operator's tools are reached only by a key minted for them: an admin key
  // the operator minted for an organization's integration keeps that organization's reach alone, and
  // only the operator mints one, with admin.
  test("only a key the instance operator minted for the operator's tools reaches them", async () => {
    const w = await world();
    const opAgent = await defaultAgentOf(w.operator.id);
    const mint = (body: Record<string, unknown>, headers = w.asOperator) =>
      json(`/api/v1/agents/${opAgent.id}/api-keys`, "POST", body, headers);
    const plain = await mint({
      name: "integracao",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(plain.status).toBe(201);
    const { token } = (await plain.json()) as { token: string };
    const listed = (await rpc(token, "tools/list")).body as {
      result: { tools: Array<{ name: string }> };
    };
    expect(
      listed.result.tools.some((t) => t.name === "admin_agents_list"),
    ).toBe(true);
    expect(
      listed.result.tools.some((t) => t.name.startsWith("operator_")),
    ).toBe(false);
    expect(
      (
        await toolError(token, "operator_organization_suspend", {
          organizationId: w.B.toString(),
          reason: REASON,
        })
      ).code,
    ).toBe("forbidden");
    // NOTE: without admin, refused, and nobody but the operator mints one.
    expect(
      (
        await mint({
          name: "sem-admin",
          scopes: ["read", "write"],
          instanceOperator: true,
        })
      ).status,
    ).toBe(422);
    const anaAgent = await defaultAgentOf(w.ana.id);
    expect(
      (
        await json(
          `/api/v1/agents/${anaAgent.id}/api-keys`,
          "POST",
          {
            name: "dona",
            scopes: ["read", "write", "admin"],
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            instanceOperator: true,
          },
          inOrg(w.asAna, "outra"),
        )
      ).status,
    ).toBe(403);
    expect(
      await prisma.apiKey.count({ where: { instanceOperator: true } }),
    ).toBe(0);
  });

  test("a retried MCP suspension with the same idempotency key replays its answer and suspends once", async () => {
    const w = await world();
    const opAgent = await defaultAgentOf(w.operator.id);
    const minted = await json(
      `/api/v1/agents/${opAgent.id}/api-keys`,
      "POST",
      {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        instanceOperator: true,
      },
      w.asOperator,
    );
    const { token } = (await minted.json()) as { token: string };
    const args = {
      organizationId: w.B.toString(),
      reason: REASON,
      confirm: true,
      idempotencyKey: "suspender-uma-vez",
    };
    const first = await callTool(token, "operator_organization_suspend", args);
    expect(first.isError).toBeUndefined();
    const again = await callTool(token, "operator_organization_suspend", args);
    expect(again.isError).toBeUndefined();
    expect(again._meta).toEqual({ idempotentReplayed: true });
    expect(again.structuredContent).toEqual(first.structuredContent);
    expect(
      await prisma.operatorAudit.count({
        where: { orgId: w.B, action: "organization.suspended" },
      }),
    ).toBe(1);
    // NOTE: the ledger's row and the suspension are one transaction of the system client.
    expect(
      await prisma.idempotencyKey.count({
        where: { key: "suspender-uma-vez" },
      }),
    ).toBe(1);
  });
  test("the list shows the latest suspension's reason after a second one", async () => {
    const w = await world();
    expect((await suspend(w.asOperator, w.B, "primeiro motivo")).status).toBe(
      200,
    );
    expect((await reactivate(w.asOperator, w.B)).status).toBe(200);
    expect((await suspend(w.asOperator, w.B, "segundo motivo")).status).toBe(
      200,
    );
    const page = (await (
      await api("/api/admin/organizations?search=outra", {
        headers: w.asOperator,
      })
    ).json()) as {
      organizations: Array<{ suspension: { reason: string } | null }>;
    };
    expect(page.organizations[0]?.suspension?.reason).toBe("segundo motivo");
  });

  test("an invite sent before the suspension adds nobody while it lasts, stays open, and works after the reactivation", async () => {
    const saved = {
      signupEnabled: config.signupEnabled,
      setupTokenRequired: config.setupTokenRequired,
    };
    config.signupEnabled = false;
    config.setupTokenRequired = false;
    completeSetup();
    clearMailOutbox();
    try {
      const w = await world();
      const sent = await json(
        "/api/v1/organization/invites",
        "POST",
        { email: "bia@example.com", role: "member" },
        inOrg(w.asAna, "outra"),
      );
      expect(sent.status).toBe(201);
      const token = (mailOutbox.at(-1)?.text ?? "").match(
        /\/convite\/([A-Za-z0-9_-]{43})/,
      )?.[1] as string;
      expect(token).toBeDefined();
      const bia = await createHuman({
        email: "bia@example.com",
        handle: "bia",
      });
      const asBia = await cookieOf(bia);
      const acceptAsBia = () =>
        api(`/api/auth/invites/${token}/accept`, {
          method: "POST",
          headers: withCookie(asBia),
        });

      expect((await suspend(w.asOperator, w.B)).status).toBe(200);
      // NOTE: Codex r5 on #895. Someone else signed in keeps the invite's own answer, not the
      // organization's suspension.
      const davi = await createHuman({
        email: "davi@example.com",
        handle: "davi",
      });
      const wrong = await api(`/api/auth/invites/${token}/accept`, {
        method: "POST",
        headers: withCookie(await cookieOf(davi)),
      });
      expect(wrong.status).toBe(403);
      expect(((await wrong.json()) as { code: string }).code).toBe(
        "invite_other_email",
      );
      await expectSuspended(await acceptAsBia());
      const invite = await prisma.organizationInvite.findFirstOrThrow({
        where: { orgId: w.B, email: "bia@example.com" },
      });
      expect(invite.acceptedAt).toBeNull();
      expect(
        await prisma.organizationMember.count({
          where: { orgId: w.B, userId: bia.id },
        }),
      ).toBe(0);
      // NOTE: the refusal rolled back the Pessoal the acceptance creates first.
      expect(
        await prisma.project.count({
          where: { orgId: w.B, ownerId: bia.id, kind: "PERSONAL" },
        }),
      ).toBe(0);
      // NOTE: with sign-up closed the invite still admits starting one (Codex r7 on #895: refusing here
      // would confirm the address before the mailbox is proved). The account is refused after the code,
      // as the open sign-up below shows.
      expect(
        (
          await json("/api/auth/signup/start", "POST", {
            email: "bia@example.com",
            inviteToken: token,
          })
        ).status,
      ).toBe(200);

      // NOTE: Codex r4 on #895. With sign-up open too, an account created through the invite is refused
      // before it exists, so nobody gets an organization of their own in its place.
      config.signupEnabled = true;
      const second = await json(
        "/api/v1/organization/invites",
        "POST",
        { email: "caio@example.com", role: "member" },
        inOrg(w.asAna, "outra"),
      );
      expect(second.status).toBe(403);
      await prisma.organization.update({
        where: { id: w.B },
        data: { suspendedAt: null },
      });
      expect(
        (
          await json(
            "/api/v1/organization/invites",
            "POST",
            { email: "caio@example.com", role: "member" },
            inOrg(w.asAna, "outra"),
          )
        ).status,
      ).toBe(201);
      const caioToken = (mailOutbox.at(-1)?.text ?? "").match(
        /\/convite\/([A-Za-z0-9_-]{43})/,
      )?.[1] as string;
      await prisma.organization.update({
        where: { id: w.B },
        data: { suspendedAt: new Date() },
      });
      expect(
        (
          await json("/api/auth/signup/start", "POST", {
            email: "caio@example.com",
            inviteToken: caioToken,
          })
        ).status,
      ).toBe(200);
      const mailed = await until("a sign-up code mailed to caio", () =>
        mailOutbox.findLast(
          (m) => m.to === "caio@example.com" && /^\d{6}$/m.test(m.text ?? ""),
        ),
      );
      const code = (mailed.text ?? "").match(/^(\d{6})$/m)?.[1];
      // NOTE: Codex r7 on #895. Without the mailed code the answer is the ordinary invalid code, so the
      // 403 never tells anyone that an address matches the invite.
      const wrongCode = code === "000000" ? "111111" : "000000";
      expect(
        (
          await json("/api/auth/signup", "POST", {
            email: "caio@example.com",
            code: wrongCode,
            password: "uma senha longa o bastante",
            inviteToken: caioToken,
          })
        ).status,
      ).toBe(400);
      await expectSuspended(
        await json("/api/auth/signup", "POST", {
          email: "caio@example.com",
          code,
          password: "uma senha longa o bastante",
          inviteToken: caioToken,
        }),
      );
      expect(
        await prisma.user.count({ where: { email: "caio@example.com" } }),
      ).toBe(0);
      config.signupEnabled = false;

      expect((await reactivate(w.asOperator, w.B)).status).toBe(200);
      expect((await acceptAsBia()).status).toBe(200);
    } finally {
      Object.assign(config, saved);
      clearMailOutbox();
    }
  });

  // NOTE: Codex r7 on #895. In `multi` the account lands in the invite's organization, and the
  // suspension is read in the transaction that creates it, after the mailed code: a wrong code is the
  // ordinary 400, the right one the 403 with no account and no organization of its own.
  test("in multi, a sign-up through a suspended organization's invite is refused only after the code", async () => {
    const saved = {
      signupEnabled: config.signupEnabled,
      setupTokenRequired: config.setupTokenRequired,
      organizationsMode: config.organizationsMode,
    };
    config.signupEnabled = true;
    config.setupTokenRequired = false;
    config.organizationsMode = "multi";
    completeSetup();
    clearMailOutbox();
    try {
      const w = await world();
      expect(
        (
          await json(
            "/api/v1/organization/invites",
            "POST",
            { email: "eli@example.com", role: "member" },
            inOrg(w.asAna, "outra"),
          )
        ).status,
      ).toBe(201);
      const token = (mailOutbox.at(-1)?.text ?? "").match(
        /\/convite\/([A-Za-z0-9_-]{43})/,
      )?.[1] as string;
      expect((await suspend(w.asOperator, w.B)).status).toBe(200);
      expect(
        (
          await json("/api/auth/signup/start", "POST", {
            email: "eli@example.com",
            inviteToken: token,
          })
        ).status,
      ).toBe(200);
      const mailed = await until("a sign-up code mailed to eli", () =>
        mailOutbox.findLast(
          (m) => m.to === "eli@example.com" && /^\d{6}$/m.test(m.text ?? ""),
        ),
      );
      const code = (mailed.text ?? "").match(/^(\d{6})$/m)?.[1];
      const signup = (with_: string | undefined) =>
        json("/api/auth/signup", "POST", {
          email: "eli@example.com",
          code: with_,
          password: "uma senha longa o bastante",
          inviteToken: token,
        });
      expect(
        (await signup(code === "000000" ? "111111" : "000000")).status,
      ).toBe(400);
      const organizationsBefore = await prisma.organization.count();
      await expectSuspended(await signup(code));
      expect(
        await prisma.user.count({ where: { email: "eli@example.com" } }),
      ).toBe(0);
      expect(await prisma.organization.count()).toBe(organizationsBefore);
      // NOTE: the code was not spent: after the reactivation the same code creates the account there.
      expect((await reactivate(w.asOperator, w.B)).status).toBe(200);
      expect((await signup(code)).status).toBe(200);
      const eli = await prisma.user.findFirstOrThrow({
        where: { email: "eli@example.com" },
        select: { lastOrgId: true },
      });
      expect(eli.lastOrgId).toBe(w.B);
    } finally {
      Object.assign(config, saved);
      clearMailOutbox();
    }
  });

  test("an OAuth connection starts in an active organization, and the picker refuses a suspended one without spending the request", async () => {
    const w = await world();
    await prisma.user.update({
      where: { id: w.ana.id },
      data: { lastOrgId: w.B },
    });
    const registered = await json("/api/mcp/oauth/register", "POST", {
      client_name: "Suspension picker",
      redirect_uris: ["http://127.0.0.1:7777/callback"],
    });
    const { client_id: clientId } = (await registered.json()) as {
      client_id: string;
    };
    try {
      expect((await suspend(w.asOperator, w.B)).status).toBe(200);
      const started = await api(
        `/api/mcp/oauth/authorize?${new URLSearchParams({
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:7777/callback",
          response_type: "code",
          code_challenge: "x".repeat(43),
          code_challenge_method: "S256",
          state: "st",
        })}`,
        { headers: withCookie(w.asAna) },
      );
      const location = new URL(
        started.headers.get("location") ?? "",
        "http://localhost",
      );
      expect(location.pathname).toBe("/oauth/consent");
      // NOTE: her last organization is suspended: the screen starts in organization 1.
      expect(location.searchParams.get("org")).toBe("org");
      const req = location.searchParams.get("req") as string;
      const details = (await (
        await api(`/api/mcp/oauth/consent/${req}?org=org`, {
          headers: withCookie(w.asAna),
        })
      ).json()) as { csrfToken: string };
      await expectSuspended(
        await json(
          `/api/mcp/oauth/consent/${req}/organization?org=org`,
          "POST",
          { csrfToken: details.csrfToken, organization: "outra" },
          withCookie(w.asAna),
        ),
      );
      // NOTE: the request is still there to answer.
      expect(
        (
          await api(`/api/mcp/oauth/consent/${req}?org=org`, {
            headers: withCookie(w.asAna),
          })
        ).status,
      ).toBe(200);
    } finally {
      await prisma.mcpOAuthClient.deleteMany({ where: { clientId } });
    }
  });

  // NOTE: Codex r6 on #895. A suspension that commits after the consent screen's early check, while
  // the decision waits on the organization's row, rolls the decision back: no code, no approval, and
  // the request stays unspent.
  test("an OAuth approval racing a suspension issues no code", async () => {
    const w = await world();
    await prisma.user.update({
      where: { id: w.ana.id },
      data: { lastOrgId: w.B },
    });
    const registered = await json("/api/mcp/oauth/register", "POST", {
      client_name: "Suspension race",
      redirect_uris: ["http://127.0.0.1:7777/callback"],
    });
    const { client_id: clientId } = (await registered.json()) as {
      client_id: string;
    };
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const started = await api(
        `/api/mcp/oauth/authorize?${new URLSearchParams({
          client_id: clientId,
          redirect_uri: "http://127.0.0.1:7777/callback",
          response_type: "code",
          code_challenge: "x".repeat(43),
          code_challenge_method: "S256",
          state: "st",
        })}`,
        { headers: withCookie(w.asAna) },
      );
      const location = new URL(
        started.headers.get("location") ?? "",
        "http://localhost",
      );
      expect(location.searchParams.get("org")).toBe("outra");
      const req = location.searchParams.get("req") as string;
      const details = (await (
        await api(`/api/mcp/oauth/consent/${req}?org=outra`, {
          headers: withCookie(w.asAna),
        })
      ).json()) as { csrfToken: string; preselectedAgentId: string };
      // NOTE: the suspension takes the row and waits, uncommitted, until the decision is queued on it.
      let rowHeld: () => void = () => {};
      const holding = new Promise<void>((resolve) => {
        rowHeld = resolve;
      });
      const suspension = prisma.$transaction(
        async (tx) => {
          // NOTE: as `suspendOrganizationIn` takes it: the row `FOR UPDATE`, then the write.
          await tx.$queryRaw`SELECT "id" FROM "organizations" WHERE "id" = ${w.B} FOR UPDATE`;
          rowHeld();
          await tx.$executeRaw`UPDATE "organizations" SET "suspended_at" = now() WHERE "id" = ${w.B}`;
          await held;
        },
        { timeout: 20_000 },
      );
      // NOTE: Codex r24 on #895. The decision starts only once the row is held.
      await holding;
      const decision = json(
        `/api/mcp/oauth/consent/${req}?org=outra`,
        "POST",
        {
          decision: "approve",
          csrfToken: details.csrfToken,
          agentId: details.preselectedAgentId,
        },
        withCookie(w.asAna),
      );
      await until(
        "the decision waiting on the organization's row",
        async () => {
          const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS "n" FROM pg_stat_activity
          WHERE "datname" = current_database() AND "wait_event_type" = 'Lock' AND "query" ILIKE '%suspended_at%KEY SHARE%'`;
          return Number(row?.n ?? 0) > 0 ? true : undefined;
        },
      );
      release();
      await suspension;
      await expectSuspended(await decision);
      expect(
        await prisma.mcpOAuthAuthorizationCode.count({ where: { clientId } }),
      ).toBe(0);
      expect(
        await prisma.mcpOAuthClientApproval.count({ where: { clientId } }),
      ).toBe(0);
      expect((await reactivate(w.asOperator, w.B)).status).toBe(200);
      expect(
        (
          await api(`/api/mcp/oauth/consent/${req}?org=outra`, {
            headers: withCookie(w.asAna),
          })
        ).status,
      ).toBe(200);
    } finally {
      release();
      await prisma.mcpOAuthClient.deleteMany({ where: { clientId } });
    }
  });

  test("the realtime HTTP endpoint answers the suspension's 403", async () => {
    const w = await world();
    // NOTE: Codex r5 on #895. Named the way every HTTP request of the page names it, by header.
    const notify = (slug: string) =>
      api("/api/realtime/notify-me", {
        method: "POST",
        headers: inOrg(w.asAna, slug),
      });
    expect((await notify("outra")).status).toBe(200);
    expect((await suspend(w.asOperator, w.B)).status).toBe(200);
    await expectSuspended(await notify("outra"));
    // NOTE: her other organization still pings.
    expect((await notify("org")).status).toBe(200);
  });

  test("an OAuth grant of the operator's agent, even with admin, never reaches the operator's tools", async () => {
    const w = await world();
    const opAgent = await defaultAgentOf(w.operator.id);
    const client = await prisma.mcpOAuthClient.findUniqueOrThrow({
      where: { clientId: "suspension-client" },
    });
    const { token } = await issueAccessToken(prisma, {
      clientId: client.clientId,
      agentId: opAgent.id,
      orgId: 1n,
      scopes: ["read", "write", "admin"],
      resource: "MCP",
      notAfter: new Date(Date.now() + 3_600_000),
    });
    const listed = (await rpc(token, "tools/list")).body as {
      result: { tools: Array<{ name: string }> };
    };
    // NOTE: the grant holds admin in organization 1, so the cut is the operator's, not the scope's.
    expect(
      listed.result.tools.some((t) => t.name === "admin_agents_list"),
    ).toBe(true);
    expect(
      listed.result.tools.some((t) => t.name.startsWith("operator_")),
    ).toBe(false);
    expect(
      (
        await toolError(token, "operator_organization_suspend", {
          organizationId: w.B.toString(),
          reason: REASON,
        })
      ).code,
    ).toBe("forbidden");
    expect(
      (await prisma.organization.findUniqueOrThrow({ where: { id: w.B } }))
        .suspendedAt,
    ).toBeNull();
  });
});

// NOTE: the socket, on a real listening server in the pattern of the *.realtime tests, whose
// `Response` swap stays inside this block.
describeIntegration("a suspended organization's socket (#887)", () => {
  beforeAll(() => snapshotSeedStatuses());
  beforeAll(() => {
    (globalThis as { Response: typeof Response }).Response = BunResponse;
    const listening = app.listen(0) as unknown as { server: typeof server };
    server = listening.server;
    const bound = server;
    if (!bound?.port) throw new Error("Failed to start test server");
    setPublisher((topic, data) => bound.publish(topic, data));
  });
  afterAll(() => {
    setPublisher(() => undefined);
    server?.stop(true);
    (globalThis as { Response: typeof Response }).Response = happyResponse;
  });
  beforeEach(async () => {
    await dropOtherOrganizations();
  });
  afterEach(async () => {
    await prisma.mcpOAuthClient.deleteMany({
      where: { clientId: "suspension-client" },
    });
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test("a member's socket in a suspended organization closes with the suspension code, in the other organization it opens, and reactivating opens it again", async () => {
    const w = await world();
    expect((await suspend(w.asOperator, w.B)).status).toBe(200);
    // NOTE: refused at the upgrade's reading, before it attaches: it hears nothing of the organization.
    expect(await socketOutcome(w.asAna, "outra")).toEqual({
      code: SUSPENDED,
      heard: 0,
    });
    expect(await socketCode(w.asAna, "org")).toBe(1000);
    expect((await reactivate(w.asOperator, w.B)).status).toBe(200);
    expect(await socketCode(w.asAna, "outra")).toBe(1000);
  });

  test("a socket open in the organization when it is suspended closes with the suspension code", async () => {
    const w = await world();
    const ws = new BunWebSocket(
      `ws://localhost:${server?.port}/api/realtime/echo?org=outra&org_id=`,
      { headers: { Cookie: w.asAna } },
    );
    const closed = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("WebSocket did not close within 5s")),
        5_000,
      );
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve((event as CloseEvent).code);
      });
    });
    // NOTE: Codex r27 on #895. Admitted first (its presence snapshot), so the close is the suspension's,
    // not the open's own read.
    await new Promise<void>((resolve) =>
      ws.addEventListener("message", (event) => {
        const data = JSON.parse(String((event as MessageEvent).data)) as {
          type?: string;
        };
        if (data.type === "tick") resolve();
      }),
    );
    expect((await suspend(w.asOperator, w.B)).status).toBe(200);
    expect(await closed).toBe(SUSPENDED);
  });

  // NOTE: Codex r1 on #895. The suspension closes the sockets of the process that served it; one held
  // by another replica is closed on its next message. The suspension is written straight, as another
  // replica's would be seen from here, so no close runs in this process.
  test("a socket the suspension did not close is closed on its next message, which reaches nobody", async () => {
    const w = await world();
    const ws = new BunWebSocket(
      `ws://localhost:${server?.port}/api/realtime/echo?org=outra&org_id=`,
      { headers: { Cookie: w.asAna } },
    );
    const chats: string[] = [];
    // NOTE: Codex r14 on #895. The presence snapshot comes only after the open's own suspension read,
    // so waiting for it makes the close below the message's check, not that read's.
    let ready: () => void = () => {};
    const snapshot = new Promise<void>((resolve) => {
      ready = resolve;
    });
    ws.addEventListener("message", (event) => {
      const data = JSON.parse(String((event as MessageEvent).data)) as {
        type: string;
      };
      if (data.type === "message") chats.push(String(event.data));
      if (data.type === "tick") ready();
    });
    const closed = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("WebSocket did not close within 5s")),
        5_000,
      );
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve((event as CloseEvent).code);
      });
    });
    await snapshot;
    await prisma.organization.update({
      where: { id: w.B },
      data: { suspendedAt: new Date() },
    });
    ws.send(JSON.stringify({ type: "message", payload: "durante" }));
    expect(await closed).toBe(SUSPENDED);
    expect(chats).toEqual([]);
  });

  // NOTE: Codex r2 on #895. A socket that only listens never sends a message to be checked: the
  // process's sweep reads the suspensions of the organizations its sockets listen in and closes them.
  test("the sweep closes a listening socket in an organization another replica suspended", async () => {
    const { sweepSuspendedSockets, stopSuspensionSweepForTests } = await import(
      "@/api/features/realtime/realtime.controller"
    );
    const w = await world();
    const ws = new BunWebSocket(
      `ws://localhost:${server?.port}/api/realtime/echo?org=outra&org_id=`,
      { headers: { Cookie: w.asAna } },
    );
    const closed = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("WebSocket did not close within 5s")),
        5_000,
      );
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve((event as CloseEvent).code);
      });
    });
    // NOTE: Codex r15 on #895. Ready once the presence snapshot arrives, after the open's own read.
    await new Promise<void>((resolve) =>
      ws.addEventListener("message", (event) => {
        const data = JSON.parse(String((event as MessageEvent).data)) as {
          type: string;
        };
        if (data.type === "tick") resolve();
      }),
    );
    // NOTE: Codex r24 on #895. The periodic sweep the open started is stopped, so only this one closes.
    stopSuspensionSweepForTests();
    // NOTE: fazer-ai/projects#1303. Stopping the timer leaves a tick already in flight running: it would
    // read after the write below and close the socket before the sweep this test runs by hand.
    await backgroundSettled();
    // NOTE: nothing suspended yet: the sweep closes nothing.
    expect(await sweepSuspendedSockets()).toBe(0);
    await prisma.organization.update({
      where: { id: w.B },
      data: { suspendedAt: new Date() },
    });
    expect(await sweepSuspendedSockets()).toBe(1);
    expect(await closed).toBe(SUSPENDED);
  });

  // NOTE: fazer-ai/projects#1053 (Codex r3 on #1077). The same sweep closes a socket whose session no longer
  // holds: a password another replica changed (a reset, a mailbox's proof dropping an invite's password)
  // closes that replica's sockets only, so every process reads its people's passwords again.
  test("the sweep closes a socket whose session another replica's password change revoked", async () => {
    const { sweepRevokedSessionSockets, stopSuspensionSweepForTests } =
      await import("@/api/features/realtime/realtime.controller");
    const { WS_CLOSE } = await import("@/api/lib/realtime");
    const w = await world();
    const ws = new BunWebSocket(
      `ws://localhost:${server?.port}/api/realtime/echo?org=outra&org_id=`,
      { headers: { Cookie: w.asAna } },
    );
    const closed = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("WebSocket did not close within 5s")),
        5_000,
      );
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve((event as CloseEvent).code);
      });
    });
    await new Promise<void>((resolve) =>
      ws.addEventListener("message", (event) => {
        const data = JSON.parse(String((event as MessageEvent).data)) as {
          type: string;
        };
        if (data.type === "tick") resolve();
      }),
    );
    stopSuspensionSweepForTests();
    // NOTE: fazer-ai/projects#1303. Stopping the timer leaves a tick already in flight running: it would
    // read after the write below and close the socket before the sweep this test runs by hand.
    await backgroundSettled();
    expect(await sweepRevokedSessionSockets()).toBe(0);
    await prisma.user.update({
      where: { id: w.ana.id },
      data: { passwordHash: "set-on-another-replica" },
    });
    expect(await sweepRevokedSessionSockets()).toBe(1);
    expect(await closed).toBe(WS_CLOSE.SESSION_EXPIRED);
  });

  // NOTE: Codex r6 on #895. A key already over the person's request budget is refused for the
  // suspension, not with a 429 and a retry time.
  test("an over-budget key of a suspended organization gets the suspension's 403", async () => {
    const original = config.limits.agentRequestsPerMinPerPerson;
    const clear = () => prisma.$executeRaw`DELETE FROM request_windows`;
    config.limits.agentRequestsPerMinPerPerson = 1;
    try {
      await clear();
      const w = await world();
      const read = () => api("/api/v1/me", { headers: withBearer(w.key) });
      expect((await read()).status).toBe(200);
      expect((await read()).status).toBe(429);
      expect((await suspend(w.asOperator, w.B)).status).toBe(200);
      // NOTE: status and body only. With a budget configured the 403 of a key leaves without its
      // `X-Organization-Error` headers, on main too (fazer-ai/projects#915).
      const refused = await read();
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe(
        "organization_suspended",
      );
    } finally {
      config.limits.agentRequestsPerMinPerPerson = original;
      await clear();
    }
  });

  test("a key refused for the suspension still leaves its access record", async () => {
    const w = await world();
    resetAccessDedupeForTests();
    expect((await suspend(w.asOperator, w.B)).status).toBe(200);
    const refused = await BunFetch(
      `http://127.0.0.1:${server?.port}/api/v1/me`,
      {
        headers: {
          Authorization: `Bearer ${w.key}`,
          "x-forwarded-for": "203.0.113.87",
        },
      },
    );
    expect(refused.status).toBe(403);
    const viaMcp = await BunFetch(`http://127.0.0.1:${server?.port}/api/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${w.mcpToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-forwarded-for": "203.0.113.88",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(viaMcp.status).toBe(403);
    await backgroundSettled();
    const rows = await prisma.$queryRaw<Array<{ ip: string; org_id: bigint }>>`
      SELECT host(ip) AS ip, org_id FROM access_records
      WHERE host(ip) IN ('203.0.113.87', '203.0.113.88') ORDER BY host(ip)`;
    expect(rows.map((row) => [row.ip, row.org_id])).toEqual([
      ["203.0.113.87", w.B],
      ["203.0.113.88", w.B],
    ]);
  });
});

// NOTE: the operator's record is out of the app role's reach: a member's request, which runs as the
// app role, can never read the internal reason, whatever code a later change adds.
describeIntegration("operator_audit under row-level security (#887)", () => {
  afterEach(async () => {
    await prisma.operatorAudit.deleteMany({});
  });

  test("the app role sees, writes, changes and deletes no row", async () => {
    await prisma.operatorAudit.create({
      data: {
        operatorId: 1n,
        orgId: 1n,
        action: "organization.suspended",
        reason: "marcador-interno",
      },
    });
    const { SQL } = await import("bun");
    const app = new SQL(process.env.DATABASE_URL as string);
    try {
      await app`SELECT set_config('app.org_id', '1', false)`;
      expect(await app`SELECT reason FROM operator_audit`).toEqual([]);
      expect((await app`UPDATE operator_audit SET reason = 'x'`).count).toBe(0);
      expect((await app`DELETE FROM operator_audit`).count).toBe(0);
      let refused = false;
      try {
        await app`INSERT INTO operator_audit (operator_id, org_id, action) VALUES (1, 1, 'organization.suspended')`;
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
    } finally {
      await app.close();
    }
    expect(await prisma.operatorAudit.count()).toBe(1);
  });
});
