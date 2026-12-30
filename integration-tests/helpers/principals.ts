import { Elysia } from "elysia";
import { authPlugin, COOKIE_NAME, type SignInMethod } from "@/api/lib/auth";
import { createDefaultAgent } from "@/shared/default-agent";
import { DEFAULT_ORGANIZATION_ID } from "@/shared/organizations";
import { prisma } from "@/tests/utils/integration-db";
import { withPublishedBody } from "@/tests/utils/published-bodies";

// NOTE: Shared fixtures for the integration files that exercise /api/v1 through the real app.
// Everything goes through `BunRequest`: happy-dom's Request drops `Cookie` (docs/testing.md).

const app = (await import("@/app")).default;

export const api = (
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
) => apiAt("http://localhost", path, init);

// NOTE: The same request addressed to another host, for the origins the app answers on
// (fazer-ai/projects#847): the host is what the app reads to tell them apart.
export const apiAt = (
  origin: string,
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
) =>
  withPublishedBody(
    init.method ?? "GET",
    `${origin}${path}`,
    app.handle(new BunRequest(`${origin}${path}`, init)),
  );

export const json = (
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  api(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

export const withCookie = (
  cookie: string,
  headers: Record<string, string> = {},
) => ({ Cookie: cookie, ...headers }) as Record<string, string>;

export const withBearer = (
  token: string,
  headers: Record<string, string> = {},
) =>
  ({ Authorization: `Bearer ${token}`, ...headers }) as Record<string, string>;

// NOTE: Every human is born with a default agent (fazer-ai/projects#80), whichever path created
// them, so the fixture does the same, through the same shared function the app uses.
export async function createHuman(params: {
  email: string;
  handle: string;
  name?: string;
  role?: "USER" | "ADMIN";
  orgRole?: "owner" | "admin" | "member";
  timezone?: string;
}) {
  return prisma.$transaction(async (tx) => {
    const human = await tx.user.create({
      data: {
        email: params.email,
        handle: params.handle,
        name: params.name ?? null,
        role: params.role ?? "USER",
        timezone: params.timezone ?? "America/Sao_Paulo",
        lastLoginAt: new Date(),
      },
    });
    await createDefaultAgent(tx, human);
    // NOTE: a member of organization 1, as every account-creation path makes one (fazer-ai/projects
    // #644): since #646 the people lists, mentions and pickers show members only, and `admin`
    // inside the organization comes from this role. Written as asked rather than through
    // `joinDefaultOrganization`, whose first member of an empty organization is its owner: every
    // test's first person would hold `admin` by the order the fixture runs in.
    await tx.organizationMember.create({
      data: {
        orgId: DEFAULT_ORGANIZATION_ID,
        userId: human.id,
        role: params.orgRole ?? (params.role === "ADMIN" ? "admin" : "member"),
      },
    });
    return human;
  });
}

// NOTE: a person promoted or demoted the way the Admin page does it with one organization
// (fazer-ai/projects#646): the instance role and the role in organization 1 together, since `admin`
// inside the organization comes from the latter.
export async function setRole(userId: bigint, role: "USER" | "ADMIN") {
  return prisma.$transaction(async (tx) => {
    const user = await tx.user.update({
      where: { id: userId },
      data: { role },
    });
    await tx.organizationMember.update({
      where: { orgId_userId: { orgId: DEFAULT_ORGANIZATION_ID, userId } },
      data: { role: role === "ADMIN" ? "admin" : "member" },
    });
    return user;
  });
}

export async function defaultAgentOf(ownerId: bigint) {
  return prisma.user.findFirstOrThrow({
    where: { ownerId, isDefaultAgent: true },
  });
}

// NOTE: An agent of `ownerId` written straight to the table, for a test that needs a second agent
// without going through the route.
export async function createAgentFor(
  ownerId: bigint,
  params: { handle: string; name?: string; timezone?: string },
) {
  return prisma.user.create({
    data: {
      kind: "AGENT",
      handle: params.handle,
      name: params.name ?? params.handle,
      timezone: params.timezone ?? "America/Sao_Paulo",
      ownerId,
    },
  });
}

// NOTE: happy-dom strips `Set-Cookie` from responses, so the session is minted through the same
// plugin the Google sign-in handler uses and sent back by hand.
const cookieMinter = new Elysia()
  .use(authPlugin)
  .post("/mint", async ({ setAuthCookie, body }) => ({
    token: await setAuthCookie(
      body as Parameters<typeof setAuthCookie>[0],
      undefined,
      (body as { method?: SignInMethod }).method,
    ),
  }));

// NOTE: `method` makes it a sign-in of now, which stands in for the proof of a scheduled deletion
// (fazer-ai/projects#1216); without it the session says nothing of how it was opened.
export async function sessionCookieFor(
  user: {
    id: bigint;
    email: string | null;
    name: string | null;
    role: "USER" | "ADMIN";
    googleId: string | null;
  },
  method?: SignInMethod,
): Promise<string> {
  const res = await cookieMinter.handle(
    new Request("http://localhost/mint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...user, id: user.id.toString(), method }),
    }),
  );
  const { token } = (await res.json()) as { token: string };
  return `${COOKIE_NAME}=${token}`;
}

// NOTE: A person has no keys of their own (fazer-ai/projects#80): this mints a key for one of
// their agents, the default one unless `agentId` says otherwise, through the web route. The token
// authenticates as THAT agent, which sees what the person sees.
export async function createKeyByCookie(
  cookie: string,
  body: {
    name: string;
    scopes: string[];
    expiresAt?: string;
    instanceOperator?: boolean;
  },
  agentId?: bigint | string,
) {
  let target = agentId?.toString();
  if (target === undefined) {
    const list = await api("/api/v1/agents", { headers: withCookie(cookie) });
    if (list.status !== 200) {
      throw new Error(`agent list failed: ${list.status} ${await list.text()}`);
    }
    const { data } = (await list.json()) as {
      data: { id: string; isDefault: boolean }[];
    };
    target = data.find((agent) => agent.isDefault)?.id;
    if (!target) throw new Error("the person has no default agent");
  }
  const res = await json(
    `/api/v1/agents/${target}/api-keys`,
    "POST",
    body,
    withCookie(cookie),
  );
  if (res.status !== 201) {
    throw new Error(`key creation failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as { id: string; prefix: string; token: string };
}
