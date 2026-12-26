import { afterEach, beforeEach, expect, test } from "bun:test";
import type { OrgRole } from "@/../generated/prisma/client";
import { INSTRUCTIONS } from "@/api/features/mcp/mcp.server";
import { setAgentInstructions } from "@/api/features/organizations/agent-instructions.service";
import { OrganizationForbiddenError } from "@/api/features/organizations/organizations.service";
import type { Principal } from "@/api/lib/auth";
import { runInOrganization } from "@/api/lib/org-context";
import { ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH as MAX } from "@/shared/text-limits";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { rpc, toolData, toolError } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1345 (docs/mcp.md, "The organization's rules").

const PATH = "/api/v1/organization/agent-instructions";
const RULES = "- Pedido para outra pessoa vira tarefa própria.";
const GET = "organization_agent_instructions_get";
const SET = "organization_agent_instructions_set";

interface Instructions {
  text: string;
  maxLength: number;
  updatedAt: string | null;
  updatedBy: {
    handle: string;
    name: string | null;
    owner: { handle: string } | null;
  } | null;
}

const inOutra = (cookie: string) =>
  withCookie(cookie, {
    "X-Organization": "outra",
    "X-Organization-Id": "outra:",
  });

async function person(handle: string, role: OrgRole) {
  const user = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
  });
  await prisma.organizationMember.update({
    where: { orgId_userId: { orgId: 1n, userId: user.id } },
    data: { role },
  });
  const cookie = await sessionCookieFor(user);
  const key = (scopes: string[], headers = withCookie(cookie)) =>
    mint(scopes, headers);
  return { user, cookie, key };
}

async function mint(scopes: string[], headers: Record<string, string>) {
  const list = await api("/api/v1/agents", { headers });
  const { data } = (await list.json()) as {
    data: { id: string; isDefault: boolean }[];
  };
  const agent = data.find((row) => row.isDefault)?.id;
  const res = await json(
    `/api/v1/agents/${agent}/api-keys`,
    "POST",
    {
      name: scopes.join("-"),
      scopes,
      ...(scopes.includes("admin")
        ? { expiresAt: new Date(Date.now() + 86_400_000).toISOString() }
        : {}),
    },
    headers,
  );
  if (res.status !== 201) throw new Error(await res.text());
  return ((await res.json()) as { token: string }).token;
}

const put = (
  text: unknown,
  headers: Record<string, string>,
  version: { ifUpdatedAt?: unknown } = {},
) => json(PATH, "PUT", { text, ...version }, headers);

async function read(headers: Record<string, string>) {
  const res = await api(PATH, { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as Instructions;
}

async function instructionsOf(token: string): Promise<string> {
  const { status, body } = await rpc(token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "integration-test", version: "0" },
  });
  expect(status).toBe(200);
  return (body.result as { instructions: string }).instructions;
}

async function whoamiRules(token: string) {
  const { organization } = await toolData<{
    organization: { agentInstructions: string | null };
  }>(token, "whoami");
  return organization.agentInstructions;
}

describeIntegration("the organization's instructions for agents", () => {
  beforeEach(dropOtherOrganizations);
  afterEach(async () => {
    await prisma.organization.update({
      where: { id: 1n },
      data: {
        agentInstructions: null,
        agentInstructionsUpdatedAt: null,
        agentInstructionsUpdatedById: null,
      },
    });
    await dropOtherOrganizations();
  });

  test.each(["owner", "admin"] as const)(
    "an %s writes them, and a member's new session gets them after the product's",
    async (role) => {
      const editor = await person("ana", role);
      const member = await person("beto", "member");
      const token = await member.key(["read"]);
      expect(await instructionsOf(token)).toBe(INSTRUCTIONS);
      expect(await whoamiRules(token)).toBeNull();

      const saved = await put(RULES, withCookie(editor.cookie));
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({
        text: RULES,
        maxLength: MAX,
        updatedBy: { handle: "ana", owner: null },
      });

      const sent = await instructionsOf(token);
      expect(sent).toStartWith(
        `${INSTRUCTIONS}\n\n# Rules of this organization`,
      );
      expect(sent).toEndWith(`\n\n${RULES}`);
      expect(await whoamiRules(token)).toBe(RULES);
      const me = await api("/api/v1/me", { headers: withBearer(token) });
      expect(await me.json()).toMatchObject({
        organization: { agentInstructions: RULES },
      });
    },
  );

  test("a member reads the text, who changed it and when, and writes it nowhere", async () => {
    const ana = await person("ana", "owner");
    const beto = await person("beto", "member");
    await put(RULES, withCookie(ana.cookie));
    const token = await beto.key(["read", "write"]);

    const read1 = await read(withCookie(beto.cookie));
    expect(read1).toMatchObject({ text: RULES, updatedBy: { handle: "ana" } });
    expect(Date.parse(read1.updatedAt ?? "")).toBeGreaterThan(0);
    expect(await read(withBearer(token))).toEqual(read1);
    expect(await toolData<Instructions>(token, GET)).toEqual(read1);

    expect((await put("outra", withCookie(beto.cookie))).status).toBe(403);
    expect((await put("outra", withBearer(token))).status).toBe(403);
    expect(
      (await toolError(token, SET, { text: "outra", confirm: true })).code,
    ).toBe("forbidden");
    expect(await read(withCookie(ana.cookie))).toEqual(read1);
  });

  test("through a key, writing takes `admin` and confirm, and the agent signs it", async () => {
    const ana = await person("ana", "admin");
    const write = await ana.key(["read", "write"]);
    expect((await put(RULES, withBearer(write))).status).toBe(403);
    expect(
      (await toolError(write, SET, { text: RULES, confirm: true })).code,
    ).toBe("forbidden");

    const admin = await ana.key(["read", "write", "admin"]);
    expect((await toolError(admin, SET, { text: RULES })).code).toBe(
      "confirmation_required",
    );
    const { before, after } = await toolData<{
      before: Instructions;
      after: Instructions;
    }>(admin, SET, { text: RULES, confirm: true });
    expect(before).toMatchObject({
      text: "",
      updatedAt: null,
      updatedBy: null,
    });
    expect(after).toMatchObject({
      text: RULES,
      updatedBy: { owner: { handle: "ana" } },
    });
    expect((await put("Por REST.", withBearer(admin))).status).toBe(200);

    // NOTE: the person demoted takes the reach from the key they already have.
    await person("dona", "owner");
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: 1n, userId: ana.user.id } },
      data: { role: "member" },
    });
    expect((await put("Depois.", withBearer(admin))).status).toBe(403);
    expect((await read(withBearer(admin))).text).toBe("Por REST.");
  });

  test("a save over a text that changed since is refused with the current one, by REST and MCP", async () => {
    const ana = await person("ana", "owner");
    const caio = await person("caio", "admin");
    const asAna = withCookie(ana.cookie);
    const asCaio = withCookie(caio.cookie);
    // NOTE: both opened it empty, so the version of each is null.
    const first = await put("De Caio.", asCaio, { ifUpdatedAt: null });
    expect(first.status).toBe(200);
    const current = (await first.json()) as Instructions;
    const late = await put("De Ana.", asAna, { ifUpdatedAt: null });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ current });
    const token = await ana.key(["read", "write", "admin"]);
    const refused = await toolError(token, SET, {
      text: "Do agente.",
      ifUpdatedAt: "2026-01-01T00:00:00.000Z",
      confirm: true,
    });
    expect(refused).toMatchObject({ code: "conflict", current });
    expect(await read(asAna)).toEqual(current);

    for (const ifUpdatedAt of ["", "ontem", "2026-02-30T00:00:00Z"])
      expect((await put("x", asAna, { ifUpdatedAt })).status).toBe(422);
    const { ifUpdatedAt } = { ifUpdatedAt: current.updatedAt };
    expect((await put("De Ana.", asAna, { ifUpdatedAt })).status).toBe(200);
    expect((await read(asAna)).text).toBe("De Ana.");
  });

  test("someone demoted while the save waits for the organization writes nothing", async () => {
    const ana = await person("ana", "member");
    // NOTE: the principal as the request authenticated it, before the demotion.
    const stale = {
      user: ana.user,
      orgId: 1n,
      scopes: ["read", "write", "admin"],
    } as unknown as Principal;
    await expect(
      runInOrganization(1n, null, () => setAgentInstructions(stale, RULES)),
    ).rejects.toThrow(OrganizationForbiddenError);
    expect((await read(withCookie(ana.cookie))).text).toBe("");
  });

  test("a credential without `read` gets the text nowhere", async () => {
    const ana = await person("ana", "owner");
    await put(RULES, withCookie(ana.cookie));
    const token = await ana.key(["write"]);
    expect(await instructionsOf(token)).toBe(INSTRUCTIONS);
    expect((await toolError(token, GET)).code).toBe("forbidden");
    expect((await api(PATH, { headers: withBearer(token) })).status).toBe(403);
    const patched = await json("/api/v1/me", "PATCH", {}, withBearer(token));
    expect(await patched.text()).not.toContain(RULES);
  });

  test("each organization's text stays in it, for a person who is in both", async () => {
    await openOrganization();
    const ana = await person("ana", "owner");
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: ana.user.id, role: "owner" },
    });
    const first = await ana.key(["read"]);
    const second = await ana.key(["read"], inOutra(ana.cookie));

    await put("Regra da primeira.", withCookie(ana.cookie));
    expect(await instructionsOf(second)).toBe(INSTRUCTIONS);
    expect(await whoamiRules(second)).toBeNull();
    expect((await read(inOutra(ana.cookie))).updatedBy).toBeNull();

    expect((await put("Regra da outra.", inOutra(ana.cookie))).status).toBe(
      200,
    );
    expect(await instructionsOf(first)).toEndWith("Regra da primeira.");
    expect(await instructionsOf(first)).not.toContain("Regra da outra.");
    expect(await instructionsOf(second)).toEndWith("Regra da outra.");
    expect(await instructionsOf(second)).not.toContain("Regra da primeira.");
    expect(await whoamiRules(first)).toBe("Regra da primeira.");
    expect(await whoamiRules(second)).toBe("Regra da outra.");
  });

  test("the limit takes its last character and refuses the next, saying both numbers", async () => {
    const ana = await person("ana", "owner");
    const headers = withCookie(ana.cookie);
    expect((await put("x".repeat(MAX), headers)).status).toBe(200);
    const refused = await put("y".repeat(MAX + 1), headers);
    expect(refused.status).toBe(422);
    const { error } = (await refused.json()) as { error: string };
    expect(error).toContain(String(MAX));
    expect(error).toContain(String(MAX + 1));
    const token = await ana.key(["read", "write", "admin"]);
    const { code, message } = await toolError(token, SET, {
      text: "y".repeat(MAX + 1),
      confirm: true,
    });
    expect(code).toBe("unprocessable");
    expect(message).toContain(String(MAX + 1));
    expect((await read(headers)).text).toBe("x".repeat(MAX));
  });

  test("white space alone removes them and adds nothing, and the same text again signs nothing", async () => {
    const ana = await person("ana", "owner");
    const caio = await person("caio", "admin");
    const token = await ana.key(["read"]);
    await put(`${RULES}\r\nSegunda.\0  \n\n`, withCookie(ana.cookie));
    const saved = await read(withCookie(ana.cookie));
    expect(saved.text).toBe(`${RULES}\nSegunda.`);

    expect((await put(saved.text, withCookie(caio.cookie))).status).toBe(200);
    expect(await read(withCookie(ana.cookie))).toEqual(saved);

    expect((await put(" \n\t ", withCookie(caio.cookie))).status).toBe(200);
    expect(await read(withCookie(ana.cookie))).toMatchObject({
      text: "",
      updatedBy: { handle: "caio" },
    });
    expect(await instructionsOf(token)).toBe(INSTRUCTIONS);
    expect(await whoamiRules(token)).toBeNull();
  });
});
