import { beforeEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { upsertApproval } from "@/api/features/mcp/oauth/consent";
import {
  ADMIN_GRANT_TTL_MS,
  issueAccessToken,
  lockGrant,
  revokeAgentClientTokens,
  revokeAllAgentGrants,
} from "@/api/features/mcp/oauth/tokens";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { rpc, toolData, toolError } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  api,
  createAgentFor,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  setRole,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#190. The grant's guarantees all live in rows (single-use codes, rotation,
// revocation, the agent a grant names), so the mocked suite cannot see any of them. Driven through
// the real app, the way an MCP client and the person's browser reach it. Adapted from
// fazer-ai/bunfire's suite (2f191ae), with the person-to-agent step this app adds.

const REDIRECT = "http://127.0.0.1:7777/callback";
const ISSUER = config.publicUrl.replace(/\/$/, "");
const CHALLENGE = `Bearer realm="projects", resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/api/mcp"`;

async function person(handle: string, role: "USER" | "ADMIN" = "USER") {
  const human = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
    role,
  });
  return {
    human,
    cookie: await sessionCookieFor(human),
    agent: await defaultAgentOf(human.id),
  };
}

async function register(redirectUris = [REDIRECT]): Promise<string> {
  const res = await json("/api/mcp/oauth/register", "POST", {
    client_name: "Test",
    redirect_uris: redirectUris,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function authorize(
  cookie: string | null,
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    ...extra,
  });
  return api(`/api/mcp/oauth/authorize?${query}`, {
    headers: cookie ? withCookie(cookie) : {},
  });
}

function requestIdFrom(res: Response): string {
  const location = res.headers.get("location") ?? "";
  const req = new URL(location, "http://localhost").searchParams.get("req");
  if (!location.startsWith("/oauth/consent") || !req) {
    throw new Error(`expected the consent screen, got ${location}`);
  }
  return req;
}

interface ConsentDetails {
  clientName: string;
  unverified: boolean;
  resource: "MCP" | "REST";
  redirectHost: string;
  scopes: string[];
  accountEmail: string | null;
  agents: {
    id: string;
    handle: string;
    isDefault: boolean;
    connected: boolean;
  }[];
  preselectedAgentId: string | null;
  optInScopes: string[];
  operatorOption: boolean;
  csrfToken: string;
}

function readConsent(cookie: string, req: string) {
  return api(`/api/mcp/oauth/consent/${encodeURIComponent(req)}`, {
    headers: withCookie(cookie),
  });
}

async function consentDetails(cookie: string, req: string) {
  const res = await readConsent(cookie, req);
  expect(res.status).toBe(200);
  return (await res.json()) as ConsentDetails;
}

async function decide(
  cookie: string,
  req: string,
  decision: "approve" | "deny",
  options: {
    csrfToken?: string;
    agentId?: string | null;
    optInScopes?: string[];
    instanceOperator?: boolean;
  } = {},
) {
  const details =
    options.csrfToken !== undefined && options.agentId !== undefined
      ? null
      : await consentDetails(cookie, req);
  const csrfToken = options.csrfToken ?? details?.csrfToken ?? "";
  const agentId =
    options.agentId === undefined
      ? details?.preselectedAgentId
      : options.agentId;
  return json(
    `/api/mcp/oauth/consent/${encodeURIComponent(req)}`,
    "POST",
    {
      decision,
      csrfToken,
      ...(agentId ? { agentId } : {}),
      ...(options.optInScopes ? { optInScopes: options.optInScopes } : {}),
      ...(options.instanceOperator ? { instanceOperator: true } : {}),
    },
    withCookie(cookie),
  );
}

// NOTE: The whole browser half of a connection: authorize, consent (when asked), approve with the
// given agent or the preselected one. Returns the code the client's callback would receive.
async function approvedCode(
  cookie: string,
  clientId: string,
  challenge: string,
  options: {
    scope?: string;
    agentId?: bigint;
    prompt?: string;
    optIn?: string[];
    operator?: boolean;
    resource?: string;
  } = {},
): Promise<string> {
  const res = await authorize(cookie, clientId, challenge, {
    ...(options.scope ? { scope: options.scope } : {}),
    ...(options.prompt ? { prompt: options.prompt } : {}),
    ...(options.resource ? { resource: options.resource } : {}),
  });
  const location = res.headers.get("location") ?? "";
  let callback = location;
  if (!location.startsWith(REDIRECT)) {
    const decided = await decide(cookie, requestIdFrom(res), "approve", {
      ...(options.agentId ? { agentId: options.agentId.toString() } : {}),
      ...(options.optIn ? { optInScopes: options.optIn } : {}),
      ...(options.operator ? { instanceOperator: true } : {}),
    });
    expect(decided.status).toBe(200);
    callback = ((await decided.json()) as { redirect: string }).redirect;
  }
  const code = new URL(callback).searchParams.get("code");
  if (!code) throw new Error(`no code in ${callback}`);
  return code;
}

async function token(body: Record<string, string>) {
  const res = await api("/api/mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    body: (await res.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
      error?: string;
    },
  };
}

async function connect(
  cookie: string,
  clientId: string,
  options: {
    scope?: string;
    agentId?: bigint;
    prompt?: string;
    optIn?: string[];
    operator?: boolean;
    resource?: string;
  } = {},
) {
  const { verifier, challenge } = pkce();
  const code = await approvedCode(cookie, clientId, challenge, options);
  const res = await token({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    ...(options.resource ? { resource: options.resource } : {}),
  });
  expect(res.status).toBe(200);
  return res.body;
}

const refresh = (clientId: string, refreshToken: string) =>
  token({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
  });

async function toolNames(accessToken: string): Promise<string[]> {
  const { status, body } = await rpc(accessToken, "tools/list");
  expect(status).toBe(200);
  return (body.result as { tools: { name: string }[] }).tools
    .map((t) => t.name)
    .sort();
}

const listStatus = async (accessToken: string) =>
  (await rpc(accessToken, "tools/list")).status;

describeIntegration("MCP OAuth against a real database", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE mcp_oauth_clients RESTART IDENTITY CASCADE`;
    config.mcp.dcrEnabled = true;
  });

  test("a full connection acts as the agent chosen on the consent screen, with the approved scopes", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const { verifier, challenge } = pkce();

    const res = await authorize(ana.cookie, clientId, challenge);
    const req = requestIdFrom(res);
    const details = await consentDetails(ana.cookie, req);
    expect(details.unverified).toBe(true);
    expect(details.redirectHost).toBe("127.0.0.1:7777");
    expect(details.scopes).toEqual(["read", "write", "admin"]);
    expect(details.optInScopes).toEqual(["admin"]);
    expect(details.agents.map((a) => [a.id, a.isDefault])).toEqual([
      [ana.agent.id.toString(), true],
    ]);
    expect(details.preselectedAgentId).toBe(ana.agent.id.toString());

    const decided = await decide(ana.cookie, req, "approve", {
      optInScopes: ["admin"],
    });
    const callback = new URL(
      ((await decided.json()) as { redirect: string }).redirect,
    );
    expect(callback.searchParams.get("state")).toBe("st");
    expect(callback.searchParams.get("iss")).toBe(ISSUER);
    const exchanged = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code: callback.searchParams.get("code") ?? "",
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.cacheControl).toBe("no-store");
    expect(exchanged.body.scope).toBe("read write admin");
    expect(exchanged.body.access_token).toStartWith("fzpat_");
    expect(exchanged.body.refresh_token).toStartWith("fzprt_");

    const whoami = await toolData<{
      user: { id: string; kind: string; ownerId: string };
      via: string;
      scopes: string[];
    }>(exchanged.body.access_token, "whoami");
    expect(whoami.user.id).toBe(ana.agent.id.toString());
    expect(whoami.user.kind).toBe("AGENT");
    expect(whoami.user.ownerId).toBe(ana.human.id.toString());
    expect(whoami.via).toBe("MCP");
    expect(whoami.scopes).toEqual(["read", "write", "admin"]);
    expect(await toolNames(exchanged.body.access_token)).toContain(
      "admin_agents_list",
    );
  });

  // NOTE: fazer-ai/projects#192. Claude Code sends no `scope`, so an ADMIN's request asks for
  // admin too; the person has to tick it.
  test("an ADMIN who approves without ticking admin grants read and write only, for the full refresh lifetime", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);
    expect(tokens.scope).toBe("read write");
    expect(await toolNames(tokens.access_token)).not.toContain(
      "admin_agents_list",
    );
    const refreshRow = await prisma.mcpOAuthRefreshToken.findFirstOrThrow();
    expect(refreshRow.expiresAt.getTime()).toBeGreaterThan(
      Date.now() + ADMIN_GRANT_TTL_MS + 60_000,
    );
    const approval = await prisma.mcpOAuthClientApproval.findFirstOrThrow();
    expect(approval.scopes).toEqual(["read", "write"]);
  });

  test("the consent body can drop an opt-in scope, never add one the request did not carry", async () => {
    const bia = await person("bia");
    const clientId = await register();
    const forUser = await connect(bia.cookie, clientId, { optIn: ["admin"] });
    expect(forUser.scope).toBe("read write");

    const ana = await person("ana", "ADMIN");
    const narrow = await connect(ana.cookie, clientId, {
      scope: "read",
      optIn: ["admin", "write", "bogus"],
    });
    expect(narrow.scope).toBe("read");
  });

  test("a trusted client asking with no scope reuses the remembered answer on admin; asking for admin by name after declining it shows the screen again", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    await prisma.mcpOAuthClient.update({
      where: { clientId },
      data: { firstParty: true },
    });
    await connect(ana.cookie, clientId);

    const implicit = await authorize(ana.cookie, clientId, pkce().challenge);
    expect(implicit.headers.get("location")).toStartWith(REDIRECT);
    const silent = await prisma.mcpOAuthAuthorizationCode.findFirstOrThrow({
      orderBy: { id: "desc" },
    });
    expect(silent.scopes).toEqual(["read", "write"]);

    const explicit = await authorize(ana.cookie, clientId, pkce().challenge, {
      scope: "read write admin",
    });
    expect(explicit.headers.get("location")).toStartWith("/oauth/consent");
    await connect(ana.cookie, clientId, {
      scope: "read write admin",
      optIn: ["admin"],
    });

    const after = await authorize(ana.cookie, clientId, pkce().challenge);
    expect(after.headers.get("location")).toStartWith(REDIRECT);
    const widened = await prisma.mcpOAuthAuthorizationCode.findFirstOrThrow({
      orderBy: { id: "desc" },
    });
    expect(widened.scopes).toEqual(["read", "write", "admin"]);
  });

  test("a USER asking for admin gets what their role allows, and a read grant is refused on writes", async () => {
    const bia = await person("bia");
    const clientId = await register();

    const tokens = await connect(bia.cookie, clientId, {
      scope: "read admin",
    });
    expect(tokens.scope).toBe("read");
    expect(await toolNames(tokens.access_token)).not.toContain(
      "admin_agents_list",
    );
    const refused = await toolError(tokens.access_token, "project_create", {
      title: "Nope",
    });
    expect(refused.code).toBe("forbidden");
    expect(await prisma.project.count({ where: { title: "Nope" } })).toBe(0);
  });

  test("a write through OAuth is authored by the agent and names the client, not a key", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);

    const created = await toolData<{ created: { id: string } }>(
      tokens.access_token,
      "project_create",
      { title: "Via OAuth" },
    );
    const client = await prisma.mcpOAuthClient.findUniqueOrThrow({
      where: { clientId },
    });
    const activity = await prisma.activity.findFirstOrThrow({
      where: {
        entityId: BigInt(created.created.id),
        action: "project.created",
      },
    });
    expect(activity.actorId).toBe(ana.agent.id);
    expect(activity.actorVia).toBe("MCP");
    expect(activity.actorKeyId).toBeNull();
    expect(activity.actorOAuthClientId).toBe(client.id);
  });

  test("the consent can hand the grant to another of the person's agents, never to someone else's or a deactivated one", async () => {
    const ana = await person("ana");
    const bia = await person("bia");
    const helper = await createAgentFor(ana.human.id, { handle: "ana-ops" });
    const asleep = await createAgentFor(ana.human.id, { handle: "ana-old" });
    await prisma.user.update({
      where: { id: asleep.id },
      data: { deactivatedAt: new Date() },
    });
    const clientId = await register();

    const req = requestIdFrom(
      await authorize(ana.cookie, clientId, pkce().challenge),
    );
    const details = await consentDetails(ana.cookie, req);
    expect(details.agents.map((a) => a.handle)).toEqual([
      ana.agent.handle,
      "ana-ops",
    ]);
    for (const agentId of [bia.agent.id, asleep.id, null]) {
      const res = await decide(ana.cookie, req, "approve", {
        csrfToken: details.csrfToken,
        agentId: agentId?.toString() ?? null,
      });
      expect(`${agentId}: ${res.status}`).toBe(`${agentId}: 422`);
    }
    // NOTE: a refused choice consumes nothing: the same request still approves.
    const ok = await decide(ana.cookie, req, "approve", {
      csrfToken: details.csrfToken,
      agentId: helper.id.toString(),
    });
    expect(ok.status).toBe(200);
    const code = await prisma.mcpOAuthAuthorizationCode.findFirstOrThrow();
    expect(code.agentId).toBe(helper.id);
  });

  test("an anonymous /authorize goes to the sign-in screen, and a bad client is never redirected to", async () => {
    const clientId = await register();
    const { challenge } = pkce();

    const anon = await authorize(null, clientId, challenge);
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toStartWith(
      "/login?redirect=%2Fapi%2Fmcp%2Foauth%2Fauthorize%3F",
    );

    const ana = await person("ana");
    const unknown = await authorize(ana.cookie, "nope", challenge);
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get("location")).toBeNull();

    const unregistered = await authorize(ana.cookie, clientId, challenge, {
      redirect_uri: "https://evil.example/callback",
    });
    expect(unregistered.status).toBe(400);
    expect(unregistered.headers.get("location")).toBeNull();

    const noPkce = await api(
      `/api/mcp/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: "code" })}`,
      { headers: withCookie(ana.cookie) },
    );
    expect(noPkce.status).toBe(400);

    const otherResource = await authorize(ana.cookie, clientId, challenge, {
      resource: "https://elsewhere.example/mcp",
    });
    expect(otherResource.status).toBe(400);
  });

  test("a code is single-use, even when two exchanges race", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const code = await approvedCode(ana.cookie, clientId, challenge);
    const body = {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    };
    const results = await Promise.all([token(body), token(body)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect((await token(body)).body.error).toBe("invalid_grant");
    expect(await prisma.mcpOAuthAccessToken.count()).toBe(1);
  });

  test("a code only exchanges with its verifier, client and redirect_uri", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const otherClient = await register();

    const cases: [string, (b: Record<string, string>) => void][] = [
      ["wrong verifier", (b) => (b.code_verifier = pkce().verifier)],
      ["other client", (b) => (b.client_id = otherClient)],
      ["other redirect", (b) => (b.redirect_uri = `${REDIRECT}x`)],
    ];
    for (const [label, tamper] of cases) {
      const { verifier, challenge } = pkce();
      const body: Record<string, string> = {
        grant_type: "authorization_code",
        client_id: clientId,
        code: await approvedCode(ana.cookie, clientId, challenge),
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      };
      tamper(body);
      expect(`${label}: ${(await token(body)).body.error}`).toBe(
        `${label}: invalid_grant`,
      );
    }
  });

  test("a refresh token rotates, and a rotated one presented after its successor was used revokes the whole grant", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);

    const second = await refresh(clientId, first.refresh_token);
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.refresh_token);
    const third = await refresh(clientId, second.body.refresh_token);
    expect(third.status).toBe(200);
    expect(await listStatus(third.body.access_token)).toBe(200);

    // NOTE: `first` is two generations behind the live token now: the replay of RFC 9700.
    const replay = await refresh(clientId, first.refresh_token);
    expect(replay.body.error).toBe("invalid_grant");
    // NOTE: the replay cost the legitimate holder too: its newer refresh token and the access
    // token it already had are both dead.
    expect((await refresh(clientId, third.body.refresh_token)).body.error).toBe(
      "invalid_grant",
    );
    expect(await listStatus(third.body.access_token)).toBe(401);
  });

  // NOTE: fazer-ai/projects#1214. A client whose response was lost (a network change, a process
  // killed mid-refresh, a failed Keychain write) presents the token it still holds, at any later
  // time. Before, that revoked the grant and signed every session of the client out.
  test("a rotated refresh token presented again before its successor is used answers with that same successor, and nothing is revoked", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);

    const second = await refresh(clientId, first.refresh_token);
    expect(second.status).toBe(200);
    const again = await refresh(clientId, first.refresh_token);
    expect(again.status).toBe(200);
    expect(again.body.refresh_token).toBe(second.body.refresh_token);
    expect(again.body.scope).toBe(second.body.scope);
    expect(again.body.access_token).not.toBe(second.body.access_token);
    // NOTE: both access tokens work, and the chain has one live refresh token, the shared successor.
    expect(await listStatus(second.body.access_token)).toBe(200);
    expect(await listStatus(again.body.access_token)).toBe(200);
    expect(
      await prisma.mcpOAuthRefreshToken.count({
        where: { rotatedAt: null, revokedAt: null },
      }),
    ).toBe(1);

    // NOTE: the successor rotates normally afterwards, and only then is `first` a replay.
    const third = await refresh(clientId, again.body.refresh_token);
    expect(third.status).toBe(200);
    expect(await listStatus(third.body.access_token)).toBe(200);
  });

  test("two sessions refreshing the same token at once both get the same successor, and the grant stays", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);

    const [a, b] = await Promise.all([
      refresh(clientId, first.refresh_token),
      refresh(clientId, first.refresh_token),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.refresh_token).toBe(b.body.refresh_token);
    expect(await listStatus(a.body.access_token)).toBe(200);
    expect(await listStatus(b.body.access_token)).toBe(200);
    expect((await refresh(clientId, a.body.refresh_token)).status).toBe(200);
  });

  test("a token rotated before the successor link existed, presented again, still revokes", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);
    const second = await refresh(clientId, first.refresh_token);
    expect(second.status).toBe(200);
    await prisma.mcpOAuthRefreshToken.updateMany({ data: { parentId: null } });

    expect((await refresh(clientId, first.refresh_token)).body.error).toBe(
      "invalid_grant",
    );
    expect(await listStatus(second.body.access_token)).toBe(401);
  });

  test("an unused successor that is not the one derived from the token (the key changed) is refused without revoking", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);
    const second = await refresh(clientId, first.refresh_token);
    expect(second.status).toBe(200);
    await prisma.mcpOAuthRefreshToken.updateMany({
      where: { rotatedAt: null },
      data: { tokenHash: createHash("sha256").update("other").digest("hex") },
    });

    expect((await refresh(clientId, first.refresh_token)).body.error).toBe(
      "invalid_grant",
    );
    expect(await listStatus(second.body.access_token)).toBe(200);
  });

  test("a token behind a used successor that is not the one derived from it (the key changed) is refused without revoking", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);
    const second = await refresh(clientId, first.refresh_token);
    const third = await refresh(clientId, second.body.refresh_token as string);
    expect(third.status).toBe(200);
    // NOTE: The successor of the first token no longer matches its derivation, as on an instance
    // with another JWT_SECRET: what it holds is no proof of a replay.
    const firstRow = await prisma.mcpOAuthRefreshToken.findUniqueOrThrow({
      where: {
        tokenHash: createHash("sha256")
          .update(first.refresh_token)
          .digest("hex"),
      },
    });
    await prisma.mcpOAuthRefreshToken.update({
      where: { parentId: firstRow.id },
      data: { tokenHash: createHash("sha256").update("other").digest("hex") },
    });

    expect((await refresh(clientId, first.refresh_token)).body.error).toBe(
      "invalid_grant",
    );
    expect(
      await prisma.mcpOAuthRefreshToken.count({
        where: { revokedAt: { not: null } },
      }),
    ).toBe(0);
    expect(await listStatus(third.body.access_token)).toBe(200);
  });

  test("an access token lives one hour", async () => {
    const ana = await person("ana");
    const clientId = await register();
    await connect(ana.cookie, clientId);
    const access = await prisma.mcpOAuthAccessToken.findFirstOrThrow();
    const lifetime = access.expiresAt.getTime() - access.createdAt.getTime();
    expect(Math.abs(lifetime - 3_600_000)).toBeLessThan(60_000);
  });

  test("expires_in is the lifetime granted, not that lifetime minus the time the insert took", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);
    const renewed = await refresh(clientId, tokens.refresh_token);
    const again = await refresh(clientId, tokens.refresh_token);
    for (const res of [renewed, again]) {
      expect((res.body as unknown as { expires_in: number }).expires_in).toBe(
        3600,
      );
    }
  });

  test("an access token stops at its expiry, and the refresh token is what renews it", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);
    await prisma.mcpOAuthAccessToken.updateMany({
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await listStatus(tokens.access_token)).toBe(401);
    const renewed = await refresh(clientId, tokens.refresh_token);
    expect(renewed.status).toBe(200);
    expect(await listStatus(renewed.body.access_token)).toBe(200);
  });

  test("a token from a connection that already ended is refused without cutting the one approved since", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);
    const rotated = await refresh(clientId, first.refresh_token);
    expect(rotated.status).toBe(200);
    const off = await api(
      `/api/mcp/me/connections/${ana.agent.id}/${clientId}`,
      { method: "DELETE", headers: withCookie(ana.cookie) },
    );
    expect(off.status).toBe(200);

    const again = await connect(ana.cookie, clientId);
    for (const old of [first.refresh_token, rotated.body.refresh_token]) {
      expect((await refresh(clientId, old)).body.error).toBe("invalid_grant");
    }
    expect(await listStatus(again.access_token)).toBe(200);
    expect((await refresh(clientId, again.refresh_token)).status).toBe(200);
  });

  test("a demotion narrows the live token and the next refresh, and an admin grant never outlives seven days", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId, { optIn: ["admin"] });
    const issued = await prisma.mcpOAuthRefreshToken.findFirstOrThrow();
    const sevenDays = Date.now() + ADMIN_GRANT_TTL_MS;
    expect(Math.abs(issued.expiresAt.getTime() - sevenDays)).toBeLessThan(
      60_000,
    );

    // NOTE: rotating keeps the end of an admin grant where the first exchange put it.
    const rotated = await refresh(clientId, tokens.refresh_token);
    expect(rotated.body.scope).toBe("read write admin");
    const next = await prisma.mcpOAuthRefreshToken.findFirstOrThrow({
      where: { rotatedAt: null },
    });
    expect(next.expiresAt.getTime()).toBe(issued.expiresAt.getTime());

    await setRole(ana.human.id, "USER");
    expect(await toolNames(rotated.body.access_token)).not.toContain(
      "admin_agents_list",
    );
    // NOTE: fazer-ai/projects#1214. The first token again answers with the successor minted while
    // ana was an admin, narrowed to the role of now.
    const reissued = await refresh(clientId, tokens.refresh_token);
    expect(reissued.body.refresh_token).toBe(rotated.body.refresh_token);
    expect(reissued.body.scope).toBe("read write");
    expect(await toolNames(reissued.body.access_token)).not.toContain(
      "admin_agents_list",
    );
    const demoted = await refresh(clientId, rotated.body.refresh_token);
    expect(demoted.body.scope).toBe("read write");
  });

  test("an admin grant's access token ends with the grant, not up to an hour after it", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId, { optIn: ["admin"] });
    const deadline = new Date(Date.now() + 60_000);
    await prisma.mcpOAuthRefreshToken.updateMany({
      data: { expiresAt: deadline },
    });
    const rotated = await refresh(clientId, tokens.refresh_token);
    expect(rotated.status).toBe(200);
    expect(
      (rotated.body as unknown as { expires_in: number }).expires_in,
    ).toBeLessThanOrEqual(60);
    const access = await prisma.mcpOAuthAccessToken.findFirstOrThrow({
      orderBy: { id: "desc" },
    });
    expect(access.expiresAt.getTime()).toBeLessThanOrEqual(deadline.getTime());
    // NOTE: fazer-ai/projects#1214. The access token a reuse mints is bounded by the grant too.
    const reissued = await refresh(clientId, tokens.refresh_token);
    expect(reissued.body.refresh_token).toBe(rotated.body.refresh_token);
    expect(
      (reissued.body as unknown as { expires_in: number }).expires_in,
    ).toBeLessThanOrEqual(60);
  });

  test("the consent request belongs to who started it, needs its CSRF token, and answers once", async () => {
    const ana = await person("ana");
    const bia = await person("bia");
    const clientId = await register();
    const req = requestIdFrom(
      await authorize(ana.cookie, clientId, pkce().challenge),
    );

    expect((await readConsent(bia.cookie, req)).status).toBe(404);
    expect(
      (
        await decide(bia.cookie, req, "approve", {
          csrfToken: "forged",
          agentId: bia.agent.id.toString(),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await decide(ana.cookie, req, "approve", {
          csrfToken: "forged",
          agentId: ana.agent.id.toString(),
        })
      ).status,
    ).toBe(404);

    const details = await consentDetails(ana.cookie, req);
    const denied = await decide(ana.cookie, req, "deny", {
      csrfToken: details.csrfToken,
      agentId: null,
    });
    const redirect = new URL(
      ((await denied.json()) as { redirect: string }).redirect,
    );
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
    expect(redirect.searchParams.get("state")).toBe("st");
    expect(redirect.searchParams.get("iss")).toBe(ISSUER);
    // NOTE: answered once: the same token cannot turn the denial into a grant.
    expect(
      (
        await decide(ana.cookie, req, "approve", {
          csrfToken: details.csrfToken,
          agentId: ana.agent.id.toString(),
        })
      ).status,
    ).toBe(404);
    expect(await prisma.mcpOAuthClientApproval.count()).toBe(0);
    expect(await prisma.mcpOAuthAuthorizationCode.count()).toBe(0);
  });

  test("the consent CSRF token survives a second read of the same request (two tabs, a reload, a retry)", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const req = requestIdFrom(
      await authorize(ana.cookie, clientId, pkce().challenge),
    );
    const first = await consentDetails(ana.cookie, req);
    const second = await consentDetails(ana.cookie, req);
    expect(second.csrfToken).toBe(first.csrfToken);
    const approved = await decide(ana.cookie, req, "approve", {
      csrfToken: first.csrfToken,
      agentId: ana.agent.id.toString(),
    });
    expect(approved.status).toBe(200);
  });

  test("a self-registered client always shows the consent screen, with the connected agent preselected; a trusted one skips it only for one covering approval", async () => {
    const ana = await person("ana", "ADMIN");
    const helper = await createAgentFor(ana.human.id, { handle: "ana-ops" });
    const clientId = await register();
    await connect(ana.cookie, clientId, { scope: "read", agentId: helper.id });

    const again = await authorize(ana.cookie, clientId, pkce().challenge, {
      scope: "read",
    });
    const details = await consentDetails(ana.cookie, requestIdFrom(again));
    expect(details.preselectedAgentId).toBe(helper.id.toString());

    const trusted = await register();
    await prisma.mcpOAuthClient.update({
      where: { clientId: trusted },
      data: { firstParty: true },
    });
    // NOTE: trusted, but nobody chose an agent for it yet: the screen asks.
    const first = await authorize(ana.cookie, trusted, pkce().challenge);
    expect(first.headers.get("location")).toStartWith("/oauth/consent");
    await connect(ana.cookie, trusted, { scope: "read", agentId: helper.id });

    const skip = await authorize(ana.cookie, trusted, pkce().challenge, {
      scope: "read",
    });
    expect(skip.headers.get("location")).toStartWith(REDIRECT);
    const code = await prisma.mcpOAuthAuthorizationCode.findFirstOrThrow({
      orderBy: { id: "desc" },
    });
    expect(code.agentId).toBe(helper.id);

    const wider = await authorize(ana.cookie, trusted, pkce().challenge, {
      scope: "read admin",
    });
    expect(wider.headers.get("location")).toStartWith("/oauth/consent");
    const forced = await authorize(ana.cookie, trusted, pkce().challenge, {
      scope: "read",
      prompt: "consent",
    });
    expect(forced.headers.get("location")).toStartWith("/oauth/consent");

    // NOTE: a second agent approved for the trusted client makes the choice the person's again.
    await connect(ana.cookie, trusted, {
      scope: "read",
      prompt: "consent",
      agentId: ana.agent.id,
    });
    const two = await authorize(ana.cookie, trusted, pkce().challenge, {
      scope: "read",
    });
    expect(two.headers.get("location")).toStartWith("/oauth/consent");
  });

  test("with two of the person's agents connected to the same client, the screen asks which, the most recent preselected", async () => {
    const ana = await person("ana");
    const helper = await createAgentFor(ana.human.id, { handle: "ana-ops" });
    const clientId = await register();
    await connect(ana.cookie, clientId);
    await connect(ana.cookie, clientId, { agentId: helper.id });

    const res = await authorize(ana.cookie, clientId, pkce().challenge);
    const details = await consentDetails(ana.cookie, requestIdFrom(res));
    expect(details.preselectedAgentId).toBe(helper.id.toString());
    expect(details.agents.filter((a) => a.connected)).toHaveLength(2);
  });

  test("concurrent approvals of the same agent and client keep the union of their scopes", async () => {
    const ana = await person("ana");
    const clientId = await register();
    await Promise.all([
      prisma.$transaction((tx) =>
        upsertApproval(tx, ana.agent.id, clientId, ["read"], "MCP", 1n),
      ),
      prisma.$transaction((tx) =>
        upsertApproval(tx, ana.agent.id, clientId, ["write"], "MCP", 1n),
      ),
    ]);
    const row = await prisma.mcpOAuthClientApproval.findFirstOrThrow();
    expect(row.scopes).toEqual(["read", "write"]);
    expect(row.resource).toBe("MCP");
  });

  test("disconnecting cuts off that agent's tokens and approval, and nobody else's", async () => {
    const ana = await person("ana");
    const bia = await person("bia");
    const helper = await createAgentFor(ana.human.id, { handle: "ana-ops" });
    const clientId = await register();
    const anaTokens = await connect(ana.cookie, clientId);
    const helperTokens = await connect(ana.cookie, clientId, {
      agentId: helper.id,
    });
    const biaTokens = await connect(bia.cookie, clientId);
    // NOTE: a code the same agent holds for ANOTHER client, still unexchanged when the disconnect
    // lands, belongs to another pair and must still exchange.
    const otherClient = await register();
    const pending = pkce();
    const pendingCode = await approvedCode(
      ana.cookie,
      otherClient,
      pending.challenge,
    );

    // NOTE: Bia cannot cut Ana's agent off: someone else's agent is a 404.
    const foreign = await api(
      `/api/mcp/me/connections/${ana.agent.id}/${clientId}`,
      { method: "DELETE", headers: withCookie(bia.cookie) },
    );
    expect(foreign.status).toBe(404);
    expect(await listStatus(anaTokens.access_token)).toBe(200);

    const res = await api(
      `/api/mcp/me/connections/${ana.agent.id}/${clientId}`,
      { method: "DELETE", headers: withCookie(ana.cookie) },
    );
    expect(res.status).toBe(200);
    expect(await listStatus(anaTokens.access_token)).toBe(401);
    expect((await refresh(clientId, anaTokens.refresh_token)).body.error).toBe(
      "invalid_grant",
    );
    expect(await listStatus(helperTokens.access_token)).toBe(200);
    expect(await listStatus(biaTokens.access_token)).toBe(200);
    const other = await token({
      grant_type: "authorization_code",
      client_id: otherClient,
      code: pendingCode,
      redirect_uri: REDIRECT,
      code_verifier: pending.verifier,
    });
    expect(other.status).toBe(200);

    const list = (await (
      await api("/api/mcp/me/connections", { headers: withCookie(ana.cookie) })
    ).json()) as {
      connections: { clientId: string; agent: { id: string } }[];
    };
    expect(
      list.connections.map((c) => `${c.agent.id}:${c.clientId}`).sort(),
    ).toEqual(
      [`${helper.id}:${clientId}`, `${ana.agent.id}:${otherClient}`].sort(),
    );
  });

  test("an agent's key cannot see or cut the connections, and an OAuth token does not open the REST API", async () => {
    const ana = await person("ana");
    const key = await createKeyByCookie(ana.cookie, {
      name: "k",
      scopes: ["read", "write"],
    });
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);

    expect(
      (await api("/api/mcp/me/connections", { headers: withBearer(key.token) }))
        .status,
    ).toBe(403);
    expect(
      (
        await api("/api/mcp/me/connections", {
          headers: withBearer(tokens.access_token),
        })
      ).status,
    ).toBe(401);
    expect(
      (await api("/api/v1/me", { headers: withBearer(tokens.access_token) }))
        .status,
    ).toBe(401);
  });

  test("issuance and revocation of a pair are serialized: a refresh waits for a revocation in flight, then loses", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);

    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const revocation = prisma.$transaction(
      async (tx) => {
        await lockGrant(tx, ana.agent.id, clientId);
        locked();
        await released;
        await revokeAgentClientTokens(tx, ana.agent.id, clientId);
      },
      { timeout: 10_000 },
    );
    await lockTaken;

    let settled = false;
    const pending = refresh(clientId, tokens.refresh_token).finally(() => {
      settled = true;
    });
    // NOTE: the refresh is parked on the advisory lock, which nothing but the release above frees;
    // a count of waiting lock requests says so without reading a clock.
    for (let i = 0; i < 200; i++) {
      const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
        SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      const waiting = row?.waiting ?? 0n;
      if (waiting > 0n) break;
      await Bun.sleep(10);
    }
    expect(settled).toBe(false);

    release();
    await revocation;
    expect((await pending).body.error).toBe("invalid_grant");
    expect(
      await prisma.mcpOAuthAccessToken.count({ where: { revokedAt: null } }),
    ).toBe(0);
  });

  test("losing a refresh race to a process that rotates without the successor link is refused without revoking", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);

    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // NOTE: A process still on the code from before the link (a rolling upgrade) rotates the same
    // token under the pair's lock and writes no successor link.
    const oldProcess = prisma.$transaction(
      async (tx) => {
        await lockGrant(tx, ana.agent.id, clientId);
        locked();
        await released;
        await tx.mcpOAuthRefreshToken.updateMany({
          where: { agentId: ana.agent.id, clientId, rotatedAt: null },
          data: { rotatedAt: new Date() },
        });
      },
      { timeout: 10_000 },
    );
    await lockTaken;

    const pending = refresh(clientId, tokens.refresh_token);
    for (let i = 0; i < 200; i++) {
      const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
        SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      if ((row?.waiting ?? 0n) > 0n) break;
      await Bun.sleep(10);
    }
    release();
    await oldProcess;

    expect((await pending).body.error).toBe("invalid_grant");
    expect(
      await prisma.mcpOAuthRefreshToken.count({
        where: { agentId: ana.agent.id, clientId, revokedAt: { not: null } },
      }),
    ).toBe(0);
    expect(
      await prisma.mcpOAuthAccessToken.count({
        where: { agentId: ana.agent.id, clientId, revokedAt: null },
      }),
    ).toBe(1);
  });

  // NOTE: Holds the agent's row the way `updateAgent` does while deactivating it, until `release`,
  // then deactivates and revokes in the same transaction. Returns once the row is held.
  async function deactivationInFlight(agentId: bigint) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const done = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${agentId} FOR UPDATE`;
        locked();
        await released;
        await tx.user.update({
          where: { id: agentId },
          data: { deactivatedAt: new Date() },
        });
        await revokeAllAgentGrants(tx, agentId);
      },
      { timeout: 10_000 },
    );
    await lockTaken;
    return { release, done };
  }

  async function untilSomethingWaitsOnALock() {
    for (let i = 0; i < 200; i++) {
      const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
        SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted`;
      if ((row?.waiting ?? 0n) > 0n) return;
      await Bun.sleep(10);
    }
    throw new Error("nothing ever waited on a lock");
  }

  test("a code exchange racing the agent's deactivation waits for it and loses, with no deadlock", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const code = await approvedCode(ana.cookie, clientId, challenge);

    const deactivation = await deactivationInFlight(ana.agent.id);
    const exchange = token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    await untilSomethingWaitsOnALock();
    deactivation.release();
    await deactivation.done;
    expect((await exchange).body.error).toBe("invalid_grant");
    expect(
      await prisma.mcpOAuthAccessToken.count({ where: { revokedAt: null } }),
    ).toBe(0);
  });

  test("an approval racing the agent's deactivation is refused, and leaves no code nor approval to come back on reactivation", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const res = await authorize(ana.cookie, clientId, pkce().challenge);
    const req = requestIdFrom(res);
    const { csrfToken } = await consentDetails(ana.cookie, req);

    const deactivation = await deactivationInFlight(ana.agent.id);
    const approval = decide(ana.cookie, req, "approve", {
      csrfToken,
      agentId: ana.agent.id.toString(),
    });
    await untilSomethingWaitsOnALock();
    deactivation.release();
    await deactivation.done;
    expect((await approval).status).toBe(422);
    expect(await prisma.mcpOAuthAuthorizationCode.count()).toBe(0);
    expect(await prisma.mcpOAuthClientApproval.count()).toBe(0);
  });

  // NOTE: fazer-ai/projects#1685. The proof of an address drops the password an invite's link set, and a
  // connection approved from a session signed under it must not outlive the revocation that follows.
  for (const trusted of [false, true])
    test(`a connection ${trusted ? "remembered" : "approved"} while the session's password changes is refused, with no code`, async () => {
      const ana = await person("ana");
      const clientId = await register();
      if (trusted) {
        await approvedCode(ana.cookie, clientId, pkce().challenge);
        await prisma.mcpOAuthClient.update({
          where: { clientId },
          data: { firstParty: true },
        });
      }
      const before = await prisma.mcpOAuthAuthorizationCode.count();
      let ask = () => authorize(ana.cookie, clientId, pkce().challenge);
      if (!trusted) {
        const req = requestIdFrom(await ask());
        const { csrfToken } = await consentDetails(ana.cookie, req);
        ask = () =>
          decide(ana.cookie, req, "approve", {
            csrfToken,
            agentId: ana.agent.id.toString(),
          });
      }
      let asked: Promise<Response> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.user.update({
            where: { id: ana.human.id },
            data: { passwordHash: "senha nova" },
          });
          asked = ask();
          await untilSomethingWaitsOnALock();
        },
        { timeout: 10_000 },
      );
      const answer = await asked;
      if (trusted) {
        // NOTE: fazer-ai/projects#1690. The browser the client opened: the sign-in, and then back here.
        expect(answer?.status).toBe(302);
        const to = new URL(answer?.headers.get("location") ?? "", ISSUER);
        expect(to.pathname).toBe("/login");
        const back = new URL(to.searchParams.get("redirect") ?? "", ISSUER);
        expect(back.pathname).toBe("/api/mcp/oauth/authorize");
        expect(back.searchParams.get("client_id")).toBe(clientId);
      } else expect(answer?.status).toBe(401);
      expect(await prisma.mcpOAuthAuthorizationCode.count()).toBe(before);
    });

  // NOTE: Takes the pair's lock and holds it until `release`, then runs `work` in the same
  // transaction. Returns once the lock is held.
  async function pairHeld(
    agentId: bigint,
    clientId: string,
    work: (
      tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    ) => Promise<unknown> = async () => {},
  ) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const done = prisma.$transaction(
      async (tx) => {
        await lockGrant(tx, agentId, clientId);
        locked();
        await released;
        return work(tx);
      },
      { timeout: 10_000 },
    );
    await lockTaken;
    return { release, done };
  }

  test("a code or refresh token that expires while waiting for the pair's lock does not issue", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);
    const { verifier, challenge } = pkce();
    const code = await approvedCode(ana.cookie, clientId, challenge);

    const held = await pairHeld(ana.agent.id, clientId);
    const exchange = token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    const renewal = refresh(clientId, tokens.refresh_token);
    await untilSomethingWaitsOnALock();
    const past = new Date(Date.now() - 1000);
    await prisma.mcpOAuthAuthorizationCode.updateMany({
      data: { expiresAt: past },
    });
    await prisma.mcpOAuthRefreshToken.updateMany({ data: { expiresAt: past } });
    held.release();
    await held.done;
    expect((await exchange).body.error).toBe("invalid_grant");
    expect((await renewal).body.error).toBe("invalid_grant");
  });

  test("a replay caught before a disconnect and a reconnect does not cut the connection approved since", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const first = await connect(ana.cookie, clientId);
    expect((await refresh(clientId, first.refresh_token)).status).toBe(200);

    let fresh = "";
    const held = await pairHeld(ana.agent.id, clientId, async (tx) => {
      await revokeAgentClientTokens(tx, ana.agent.id, clientId);
      fresh = (
        await issueAccessToken(tx, {
          orgId: 1n,
          clientId,
          agentId: ana.agent.id,
          scopes: ["read"],
          resource: "MCP",
          notAfter: new Date(Date.now() + 3_600_000),
        })
      ).token;
    });
    const replay = refresh(clientId, first.refresh_token);
    await untilSomethingWaitsOnALock();
    held.release();
    await held.done;
    expect((await replay).body.error).toBe("invalid_grant");
    expect(await listStatus(fresh)).toBe(200);
  });

  test("a code minted before a disconnect does not exchange after it", async () => {
    const ana = await person("ana");
    const clientId = await register();
    await connect(ana.cookie, clientId);
    const { verifier, challenge } = pkce();
    const code = await approvedCode(ana.cookie, clientId, challenge);

    await api(`/api/mcp/me/connections/${ana.agent.id}/${clientId}`, {
      method: "DELETE",
      headers: withCookie(ana.cookie),
    });
    const res = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    expect(res.body.error).toBe("invalid_grant");
  });

  test("deactivating the agent revokes its grants for good, and a deactivated owner stops them too", async () => {
    const ana = await person("ana");
    const helper = await createAgentFor(ana.human.id, { handle: "ana-ops" });
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId, { agentId: helper.id });
    expect(await listStatus(tokens.access_token)).toBe(200);

    const off = await json(
      `/api/v1/agents/${helper.id}`,
      "PATCH",
      { deactivated: true },
      withCookie(ana.cookie),
    );
    expect(off.status).toBe(200);
    expect(await listStatus(tokens.access_token)).toBe(401);
    expect((await refresh(clientId, tokens.refresh_token)).body.error).toBe(
      "invalid_grant",
    );
    expect(await prisma.mcpOAuthClientApproval.count()).toBe(0);

    // NOTE: reactivating brings nothing back: the tokens were revoked, not just refused.
    await json(
      `/api/v1/agents/${helper.id}`,
      "PATCH",
      { deactivated: false },
      withCookie(ana.cookie),
    );
    expect(await listStatus(tokens.access_token)).toBe(401);

    const again = await connect(ana.cookie, clientId);
    expect(await listStatus(again.access_token)).toBe(200);
    // NOTE: the agent is re-read on every request, so a deactivation that did not go through the
    // service (and revoked nothing) still stops the token.
    await prisma.user.update({
      where: { id: ana.agent.id },
      data: { deactivatedAt: new Date() },
    });
    expect(await listStatus(again.access_token)).toBe(401);
    await prisma.user.update({
      where: { id: ana.agent.id },
      data: { deactivatedAt: null },
    });
    expect(await listStatus(again.access_token)).toBe(200);
    await prisma.user.update({
      where: { id: ana.human.id },
      data: { deactivatedAt: new Date() },
    });
    expect(await listStatus(again.access_token)).toBe(401);
    expect((await refresh(clientId, again.refresh_token)).body.error).toBe(
      "invalid_grant",
    );
  });

  test("deleting a client revokes everything issued under it, and its activities keep their history", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId);
    const created = await toolData<{ created: { id: string } }>(
      tokens.access_token,
      "project_create",
      { title: "Before delete" },
    );

    const res = await api(`/api/mcp/admin/clients/${clientId}`, {
      method: "DELETE",
      headers: withCookie(ana.cookie),
    });
    expect(res.status).toBe(200);
    expect(await listStatus(tokens.access_token)).toBe(401);
    expect(await prisma.mcpOAuthRefreshToken.count()).toBe(0);
    expect(await prisma.mcpOAuthClientApproval.count()).toBe(0);
    const activity = await prisma.activity.findFirstOrThrow({
      where: {
        entityId: BigInt(created.created.id),
        action: "project.created",
      },
    });
    expect(activity.actorId).toBe(ana.agent.id);
    expect(activity.actorOAuthClientId).toBeNull();
  });

  test("the admin surface lists clients and live tokens with their agent, and refuses a USER and any key", async () => {
    const ana = await person("ana", "ADMIN");
    const bia = await person("bia");
    const clientId = await register();
    await connect(bia.cookie, clientId);

    const clients = (await (
      await api("/api/mcp/admin/clients", { headers: withCookie(ana.cookie) })
    ).json()) as { clients: { clientId: string; unverified: boolean }[] };
    expect(clients.clients.map((c) => [c.clientId, c.unverified])).toEqual([
      [clientId, true],
    ]);
    const live = (await (
      await api("/api/mcp/admin/tokens", { headers: withCookie(ana.cookie) })
    ).json()) as { tokens: { id: string; agentHandle: string }[] };
    expect(live.tokens.map((t) => t.agentHandle)).toEqual([bia.agent.handle]);

    const revoked = await api(`/api/mcp/admin/tokens/${live.tokens[0]?.id}`, {
      method: "DELETE",
      headers: withCookie(ana.cookie),
    });
    expect(revoked.status).toBe(200);
    expect(
      await prisma.mcpOAuthAccessToken.count({ where: { revokedAt: null } }),
    ).toBe(0);

    const adminKey = await createKeyByCookie(ana.cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
    for (const path of ["/api/mcp/admin/clients", "/api/mcp/admin/tokens"]) {
      expect(
        (await api(path, { headers: withCookie(bia.cookie) })).status,
      ).toBe(403);
      expect(
        (await api(path, { headers: withBearer(adminKey.token) })).status,
      ).toBe(403);
    }
  });

  test("registration validates redirect URIs and can be closed", async () => {
    const bad = await json("/api/mcp/oauth/register", "POST", {
      redirect_uris: ["http://evil.example/cb"],
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe(
      "invalid_redirect_uri",
    );

    // NOTE: reopened at the end, so a file the run puts after this one never meets it closed.
    config.mcp.dcrEnabled = false;
    try {
      const closed = await json("/api/mcp/oauth/register", "POST", {
        redirect_uris: [REDIRECT],
      });
      expect(closed.status).toBe(404);
      expect(await prisma.mcpOAuthClient.count()).toBe(0);
      const metadata = (await (
        await api("/.well-known/oauth-authorization-server")
      ).json()) as Record<string, unknown>;
      expect(metadata.registration_endpoint).toBeUndefined();
    } finally {
      config.mcp.dcrEnabled = true;
    }
  });

  // NOTE: fazer-ai/projects#1490 and #1504.
  test("agent_setup keeps a key's connection, and with registration closed a sign-in made before", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const signedIn = await connect(ana.cookie, clientId);
    const key = await createKeyByCookie(ana.cookie, {
      name: "chave",
      scopes: ["read"],
    });
    type Setup = {
      steps: { text: string; command?: string }[];
      keyPath?: { steps: { command?: string }[] };
    };
    const setup = (accessToken: string) =>
      toolData<Setup>(accessToken, "agent_setup", { client: "claude-code" });
    const registers = (steps: { command?: string }[] = []) =>
      steps.some((s) => s.command?.startsWith("claude mcp add"));

    config.mcp.dcrEnabled = false;
    try {
      const kept = await setup(signedIn.access_token);
      expect(kept.steps[0]?.text).toContain("already connected");
      expect(registers(kept.steps)).toBe(false);
      expect(registers(kept.keyPath?.steps)).toBe(true);

      const keyed = await setup(key.token);
      expect(keyed.steps[0]?.text).toContain("with the API key this call");
      expect(registers(keyed.steps)).toBe(false);
      expect(registers(keyed.keyPath?.steps)).toBe(true);
    } finally {
      config.mcp.dcrEnabled = true;
    }
    const open = await setup(signedIn.access_token);
    expect(open.steps[0]?.command).toStartWith("claude plugin marketplace add");
    const openKeyed = await setup(key.token);
    expect(openKeyed.steps.every((s) => s.command === undefined)).toBe(true);
    expect(registers(openKeyed.keyPath?.steps)).toBe(true);
  });

  test("a token minted for the REST resource opens /api/v1 as the agent, and not the MCP server (#455)", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId, {
      resource: `${ISSUER}/api/v1`,
    });

    const me = await api("/api/v1/me", {
      headers: withBearer(tokens.access_token),
    });
    expect(me.status).toBe(200);
    const body = (await me.json()) as {
      user: { id: string; kind: string };
      via: string;
      scopes: string[];
    };
    expect(body.user.id).toBe(ana.agent.id.toString());
    expect(body.user.kind).toBe("AGENT");
    expect(body.via).toBe("API_KEY");
    expect(body.scopes).toEqual(["read", "write"]);
    expect(await listStatus(tokens.access_token)).toBe(401);

    const created = await api("/api/v1/projects", {
      method: "POST",
      headers: {
        ...withBearer(tokens.access_token),
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Via OAuth REST" }),
    });
    expect(created.status).toBe(201);
    const project = (await created.json()) as { id: string };
    const client = await prisma.mcpOAuthClient.findUniqueOrThrow({
      where: { clientId },
    });
    const activity = await prisma.activity.findFirstOrThrow({
      where: { entityId: BigInt(project.id), action: "project.created" },
    });
    expect(activity.actorId).toBe(ana.agent.id);
    expect(activity.actorVia).toBe("API_KEY");
    expect(activity.actorKeyId).toBeNull();
    expect(activity.actorOAuthClientId).toBe(client.id);

    // NOTE: the web-session routes refuse it the way they refuse an API key.
    const agents = await api("/api/v1/agents", {
      method: "POST",
      headers: {
        ...withBearer(tokens.access_token),
        "content-type": "application/json",
      },
      body: JSON.stringify({ handle: "via-oauth", name: "Via OAuth" }),
    });
    expect(agents.status).toBe(403);
  });

  test("a trusted client's approval for the MCP does not skip the consent screen for the REST API, and one for both skips it for both (#455)", async () => {
    const ana = await person("ana");
    const clientId = await register();
    await prisma.mcpOAuthClient.update({
      where: { clientId },
      data: { firstParty: true },
    });
    const rest = `${ISSUER}/api/v1`;
    await connect(ana.cookie, clientId);

    const mcpAgain = await authorize(ana.cookie, clientId, pkce().challenge);
    expect(mcpAgain.headers.get("location")).toStartWith(REDIRECT);
    const asksRest = await authorize(ana.cookie, clientId, pkce().challenge, {
      resource: rest,
    });
    expect(asksRest.headers.get("location")).toStartWith("/oauth/consent");
    const details = await consentDetails(ana.cookie, requestIdFrom(asksRest));
    expect(details.resource).toBe("REST");

    await connect(ana.cookie, clientId, { resource: rest });
    const approvals = await prisma.mcpOAuthClientApproval.findMany({
      where: { agentId: ana.agent.id, clientId },
      orderBy: { resource: "asc" },
      select: { resource: true, scopes: true },
    });
    expect(approvals).toEqual([
      { resource: "MCP", scopes: ["read", "write"] },
      { resource: "REST", scopes: ["read", "write"] },
    ]);
    for (const extra of [{}, { resource: rest }] as Record<string, string>[]) {
      const res = await authorize(
        ana.cookie,
        clientId,
        pkce().challenge,
        extra,
      );
      expect(
        `${JSON.stringify(extra)}: ${res.headers.get("location")?.startsWith(REDIRECT)}`,
      ).toBe(`${JSON.stringify(extra)}: true`);
    }
  });

  test("what a trusted client was approved for on the MCP never widens what it gets silently on REST (#455)", async () => {
    const ana = await person("ana");
    const clientId = await register();
    await prisma.mcpOAuthClient.update({
      where: { clientId },
      data: { firstParty: true },
    });
    const rest = `${ISSUER}/api/v1`;
    await connect(ana.cookie, clientId, { scope: "read write" });
    await connect(ana.cookie, clientId, { scope: "read", resource: rest });

    const readOnRest = await authorize(ana.cookie, clientId, pkce().challenge, {
      scope: "read",
      resource: rest,
    });
    expect(readOnRest.headers.get("location")).toStartWith(REDIRECT);
    const writeOnRest = await authorize(
      ana.cookie,
      clientId,
      pkce().challenge,
      { scope: "read write", resource: rest },
    );
    expect(writeOnRest.headers.get("location")).toStartWith("/oauth/consent");
    const writeOnMcp = await authorize(ana.cookie, clientId, pkce().challenge, {
      scope: "read write",
    });
    expect(writeOnMcp.headers.get("location")).toStartWith(REDIRECT);
  });

  test("a REST grant keeps its resource across refreshes, and neither a code nor a refresh moves to the other resource (#455)", async () => {
    const ana = await person("ana");
    const clientId = await register();
    const rest = `${ISSUER}/api/v1`;

    const { verifier, challenge } = pkce();
    const code = await approvedCode(ana.cookie, clientId, challenge, {
      resource: rest,
    });
    const swapped = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: `${ISSUER}/api/mcp`,
    });
    expect(swapped.status).toBe(400);
    expect(swapped.body.error).toBe("invalid_target");

    const tokens = await connect(ana.cookie, clientId, { resource: rest });
    const moved = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
      resource: `${ISSUER}/api/mcp`,
    });
    expect(moved.body.error).toBe("invalid_target");
    const renewed = await refresh(clientId, tokens.refresh_token);
    expect(renewed.status).toBe(200);
    expect(
      (
        await api("/api/v1/me", {
          headers: withBearer(renewed.body.access_token),
        })
      ).status,
    ).toBe(200);
    expect(await listStatus(renewed.body.access_token)).toBe(401);
    const rows = await prisma.mcpOAuthRefreshToken.findMany({
      where: { agentId: ana.agent.id, clientId },
      select: { resource: true },
    });
    expect(new Set(rows.map((row) => row.resource))).toEqual(new Set(["REST"]));
  });

  test("the REST resource is discoverable, its 401 points at it, and an unknown resource is invalid_target (#455)", async () => {
    const meta = await api("/.well-known/oauth-protected-resource/api/v1");
    expect(meta.status).toBe(200);
    expect(((await meta.json()) as { resource: string }).resource).toBe(
      `${ISSUER}/api/v1`,
    );
    const anonymous = await api("/api/v1/me", {
      headers: withBearer(`fzpat_${"A".repeat(43)}`),
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(
      `Bearer realm="projects", resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/api/v1"`,
    );

    const ana = await person("ana");
    const clientId = await register();
    const { challenge } = pkce();
    for (const resource of [`${ISSUER}/api/v2`, `${ISSUER}/api`]) {
      const res = await authorize(ana.cookie, clientId, challenge, {
        resource,
      });
      const location = res.headers.get("location") ?? "";
      const text = location ? "" : await res.text();
      expect(`${resource}: ${location}${text}`).toContain("invalid_target");
    }
  });

  test("discovery answers at the issuer root, and the transport points at it while still taking an API key", async () => {
    const asMeta = (await (
      await api("/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(asMeta.issuer).toBe(ISSUER);
    expect(asMeta.registration_endpoint).toBe(
      `${ISSUER}/api/mcp/oauth/register`,
    );
    expect(asMeta.scopes_supported).toEqual(["read", "write", "admin"]);
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/mcp",
    ]) {
      const res = await api(path);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { resource: string }).resource).toBe(
        `${ISSUER}/api/mcp`,
      );
    }

    for (const bearer of [null, `fzpat_${"A".repeat(43)}`, "x.y.z"]) {
      const res = await api("/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(bearer ? withBearer(bearer) : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(`${bearer}: ${res.status}`).toBe(`${bearer}: 401`);
      expect(res.headers.get("www-authenticate")).toBe(CHALLENGE);
    }

    const ana = await person("ana");
    const key = await createKeyByCookie(ana.cookie, {
      name: "k",
      scopes: ["read"],
    });
    const whoami = await toolData<{ user: { id: string }; via: string }>(
      key.token,
      "whoami",
    );
    expect(whoami.user.id).toBe(ana.agent.id.toString());
    expect(whoami.via).toBe("MCP");
  });

  // NOTE: fazer-ai/projects#1372. The instance operator's tools through an OAuth grant: a switch of its
  // own on the consent screen, on top of `admin`, for the instance operator only.
  const isOperatorTool = (name: string) =>
    name.startsWith("operator_") || name.startsWith("bug_report_admin_");
  const operatorTools = async (accessToken: string) =>
    (await toolNames(accessToken)).filter(isOperatorTool);
  const OPERATOR = { optIn: ["admin"], operator: true };

  test("the operator who turns the switch on reaches the operator's tools, and a refresh keeps them inside the seven days", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const { challenge } = pkce();
    const req = requestIdFrom(await authorize(ana.cookie, clientId, challenge));
    expect((await consentDetails(ana.cookie, req)).operatorOption).toBe(true);

    const tokens = await connect(ana.cookie, clientId, OPERATOR);
    expect(tokens.scope).toBe("read write admin");
    const names = await operatorTools(tokens.access_token);
    expect(names).toContain("operator_organization_suspend");
    expect(names).toContain("operator_pending_accounts_list");
    await toolData(tokens.access_token, "operator_organizations_list");

    const first = await prisma.mcpOAuthRefreshToken.findFirstOrThrow();
    const rotated = await refresh(clientId, tokens.refresh_token);
    expect(rotated.status).toBe(200);
    expect(await operatorTools(rotated.body.access_token)).toEqual(names);
    const second = await prisma.mcpOAuthRefreshToken.findFirstOrThrow({
      where: { parentId: first.id },
    });
    expect(second.expiresAt).toEqual(first.expiresAt);
    // NOTE: the lost-answer path mints another access token from the unused successor.
    const reissued = await refresh(clientId, tokens.refresh_token);
    expect(reissued.status).toBe(200);
    expect(await operatorTools(reissued.body.access_token)).toEqual(names);
  });

  test("the operator's switch is granted only with admin, on the MCP, by the operator, whatever the body says", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();

    const adminOnly = await connect(ana.cookie, clientId, { optIn: ["admin"] });
    expect(await operatorTools(adminOnly.access_token)).toEqual([]);
    const refused = await toolError(
      adminOnly.access_token,
      "operator_organizations_list",
    );
    expect(refused.code).toBe("forbidden");
    expect(refused.message).toContain("OAuth");

    const noAdmin = await connect(ana.cookie, clientId, { operator: true });
    expect(noAdmin.scope).toBe("read write");
    expect(await operatorTools(noAdmin.access_token)).toEqual([]);
    // NOTE: the default approval learns both ways in, not only that `admin` is missing.
    const untouched = await toolError(
      noAdmin.access_token,
      "operator_organizations_list",
    );
    expect(untouched.code).toBe("forbidden");
    expect(untouched.message).toBe(refused.message);
    // NOTE: nor is it recorded, on the tokens or on the approval, for `admin` to wake later.
    const recorded = { where: { instanceOperator: true } };
    expect(await prisma.mcpOAuthAccessToken.count(recorded)).toBe(0);
    expect(await prisma.mcpOAuthClientApproval.count(recorded)).toBe(0);

    // NOTE: an owner of the organization who is not the instance operator may grant admin, not this.
    const bia = await person("bia");
    await prisma.organizationMember.updateMany({
      where: { userId: bia.human.id },
      data: { role: "owner" },
    });
    const { challenge } = pkce();
    const req = requestIdFrom(await authorize(bia.cookie, clientId, challenge));
    const details = await consentDetails(bia.cookie, req);
    expect(details.optInScopes).toEqual(["admin"]);
    expect(details.operatorOption).toBe(false);
    const owner = await connect(bia.cookie, clientId, OPERATOR);
    expect(owner.scope).toBe("read write admin");
    expect(await operatorTools(owner.access_token)).toEqual([]);
    // NOTE: nothing was recorded either, so a later promotion does not turn that approval into one.
    await prisma.user.update({
      where: { id: bia.human.id },
      data: { role: "ADMIN" },
    });
    expect(await operatorTools(owner.access_token)).toEqual([]);

    const resource = `${ISSUER}/api/v1`;
    const rest = requestIdFrom(
      await authorize(ana.cookie, clientId, challenge, { resource }),
    );
    expect((await consentDetails(ana.cookie, rest)).operatorOption).toBe(false);
    await connect(ana.cookie, clientId, { ...OPERATOR, resource });
    expect(
      await prisma.mcpOAuthAccessToken.count({
        where: { resource: "REST", instanceOperator: true },
      }),
    ).toBe(0);
  });

  test("the operator's tools leave on the next call once the person stops being the operator or an admin of the organization", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId, OPERATOR);
    expect(await operatorTools(tokens.access_token)).not.toEqual([]);

    await prisma.user.update({
      where: { id: ana.human.id },
      data: { role: "USER" },
    });
    expect(await operatorTools(tokens.access_token)).toEqual([]);
    expect(
      (await toolError(tokens.access_token, "operator_organizations_list"))
        .code,
    ).toBe("forbidden");
    // NOTE: and a refresh made meanwhile drops the permission for good, as it does `admin`.
    const narrowed = await refresh(clientId, tokens.refresh_token);
    await prisma.user.update({
      where: { id: ana.human.id },
      data: { role: "ADMIN" },
    });
    expect(await operatorTools(narrowed.body.access_token)).toEqual([]);

    const again = await connect(ana.cookie, clientId, OPERATOR);
    expect(await operatorTools(again.access_token)).not.toEqual([]);
    await prisma.organizationMember.updateMany({
      where: { userId: ana.human.id },
      data: { role: "member" },
    });
    expect(await operatorTools(again.access_token)).toEqual([]);
  });

  test("a person demoted between the consent and the exchange gets no operator's tools", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const code = await approvedCode(ana.cookie, clientId, challenge, OPERATOR);
    await prisma.user.update({
      where: { id: ana.human.id },
      data: { role: "USER" },
    });
    const exchanged = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    expect(exchanged.status).toBe(200);
    await prisma.user.update({
      where: { id: ana.human.id },
      data: { role: "ADMIN" },
    });
    expect(await operatorTools(exchanged.body.access_token)).toEqual([]);
  });

  test("a trusted client skips the screen with the operator's tools only for the agent they were approved for", async () => {
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    await prisma.mcpOAuthClient.update({
      where: { clientId },
      data: { firstParty: true },
    });
    await connect(ana.cookie, clientId, { optIn: ["admin"] });
    const silentAdmin = await connect(ana.cookie, clientId);
    expect(silentAdmin.scope).toBe("read write admin");
    expect(await operatorTools(silentAdmin.access_token)).toEqual([]);

    await connect(ana.cookie, clientId, { ...OPERATOR, prompt: "consent" });
    const silent = await connect(ana.cookie, clientId);
    expect(await operatorTools(silent.access_token)).not.toEqual([]);
    // NOTE: a request that names its scopes and leaves admin out carries none of it.
    const narrow = await connect(ana.cookie, clientId, { scope: "read" });
    expect(await operatorTools(narrow.access_token)).toEqual([]);
    // NOTE: a screen that did not offer the switch leaves the answer, and a "no" takes it back.
    await connect(ana.cookie, clientId, { scope: "read", prompt: "consent" });
    const kept = await connect(ana.cookie, clientId);
    expect(await operatorTools(kept.access_token)).not.toEqual([]);
    await connect(ana.cookie, clientId, {
      optIn: ["admin"],
      prompt: "consent",
    });
    const taken = await connect(ana.cookie, clientId);
    expect(taken.scope).toBe("read write admin");
    expect(await operatorTools(taken.access_token)).toEqual([]);
    // NOTE: the approval is that agent's: another one, connected without the switch, has none.
    const ops = await createAgentFor(ana.human.id, { handle: "ana-ops" });
    const other = await connect(ana.cookie, clientId, {
      optIn: ["admin"],
      agentId: ops.id,
      prompt: "consent",
    });
    expect(await operatorTools(other.access_token)).toEqual([]);
  });

  test("Settings says which connected app reaches the operator's tools", async () => {
    const ana = await person("ana", "ADMIN");
    const plain = await register();
    await connect(ana.cookie, plain, { optIn: ["admin"] });
    const operator = await register();
    await connect(ana.cookie, operator, OPERATOR);
    const res = await api("/api/mcp/me/connections", {
      headers: withCookie(ana.cookie),
    });
    expect(res.status).toBe(200);
    const listed = (await res.json()) as {
      connections: { clientId: string; instanceOperator: boolean }[];
    };
    expect(
      Object.fromEntries(
        listed.connections.map((c) => [c.clientId, c.instanceOperator]),
      ),
    ).toEqual({ [plain]: false, [operator]: true });
  });

  test("a suspension through an OAuth grant records the client it came through", async () => {
    await dropOtherOrganizations();
    const ana = await person("ana", "ADMIN");
    const clientId = await register();
    const tokens = await connect(ana.cookie, clientId, OPERATOR);
    const target = await prisma.organization.create({
      data: { name: "Outra", slug: "outra-1372" },
    });
    await toolData(tokens.access_token, "operator_organization_suspend", {
      organizationId: target.id.toString(),
      reason: "abuso",
      confirm: true,
    });
    await toolData(tokens.access_token, "operator_organization_reactivate", {
      organizationId: target.id.toString(),
    });
    const client = await prisma.mcpOAuthClient.findUniqueOrThrow({
      where: { clientId },
    });
    const audit = await prisma.operatorAudit.findMany({
      where: { orgId: target.id },
      orderBy: { id: "asc" },
    });
    const payload = {
      via: "MCP",
      agentId: ana.agent.id.toString(),
      keyId: null,
      oauthClientId: client.id.toString(),
    };
    expect(audit.map((row) => row.payload)).toEqual([payload, payload]);
    await dropOtherOrganizations();
  });
});
