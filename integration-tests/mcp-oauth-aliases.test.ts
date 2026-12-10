import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  apiAt,
  createHuman,
  defaultAgentOf,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#847. During a move between two addresses the OAuth of the MCP answers on
// both: the canonical PUBLIC_URL and every origin of PUBLIC_URL_ALIASES, each with its own issuer
// and resources. Since fazer-ai/projects#879 each host is self-sufficient: the authorize, the sign-in
// and the consent run on the host the client started on, and nothing sends the browser to another
// host. A host outside the list is answered as the canonical.

const A = "https://a.test";
const B = "https://b.test";
const C = "https://c.test";
const REDIRECT = "http://127.0.0.1:7777/callback";

let savedPublicUrl: string;
let savedAliases: string[];

async function person(handle: string) {
  const human = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
  });
  return {
    human,
    cookie: await sessionCookieFor(human),
    agent: await defaultAgentOf(human.id),
  };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function getJson(origin: string, path: string) {
  const res = await apiAt(origin, path);
  expect(`${origin}${path}: ${res.status}`).toBe(`${origin}${path}: 200`);
  return (await res.json()) as Record<string, unknown>;
}

async function register(origin: string): Promise<string> {
  const res = await apiAt(origin, "/api/mcp/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test", redirect_uris: [REDIRECT] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeQuery(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
) {
  return new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    ...extra,
  });
}

// NOTE: What the browser does from the client's authorize URL on `origin`: follows the redirects
// the app answers with, then the consent screen when one is shown, all on `origin`: a hop to any
// other host fails the test (fazer-ai/projects#879). Returns the client's callback.
async function browserAuthorize(
  origin: string,
  cookie: string,
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): Promise<URL> {
  let url = new URL(
    `${origin}/api/mcp/oauth/authorize?${authorizeQuery(clientId, challenge, extra)}`,
  );
  for (let hop = 0; hop < 5; hop++) {
    const res = await apiAt(url.origin, url.pathname + url.search, {
      headers: withCookie(cookie),
    });
    const location = res.headers.get("location");
    if (res.status !== 302 || !location) {
      throw new Error(`${url}: ${res.status} ${await res.text()}`);
    }
    const next = new URL(location, url);
    if (next.href.startsWith(REDIRECT)) return next;
    if (next.origin !== origin) {
      throw new Error(`${url} sent the browser to another host: ${next}`);
    }
    if (next.pathname === "/oauth/consent") {
      const req = next.searchParams.get("req") ?? "";
      const org = next.searchParams.get("org") ?? "";
      const path = `/api/mcp/oauth/consent/${encodeURIComponent(req)}?org=${encodeURIComponent(org)}`;
      const details = await apiAt(next.origin, path, {
        headers: withCookie(cookie),
      });
      expect(details.status).toBe(200);
      const { csrfToken, preselectedAgentId } = (await details.json()) as {
        csrfToken: string;
        preselectedAgentId: string;
      };
      const decided = await apiAt(next.origin, path, {
        method: "POST",
        headers: { "content-type": "application/json", ...withCookie(cookie) },
        body: JSON.stringify({
          decision: "approve",
          csrfToken,
          agentId: preselectedAgentId,
        }),
      });
      expect(decided.status).toBe(200);
      return new URL(((await decided.json()) as { redirect: string }).redirect);
    }
    url = next;
  }
  throw new Error("too many redirects");
}

async function token(origin: string, body: Record<string, string>) {
  const res = await apiAt(origin, "/api/mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
  return {
    status: res.status,
    body: (await res.json()) as {
      access_token: string;
      refresh_token: string;
      error?: string;
    },
  };
}

async function connect(
  origin: string,
  cookie: string,
  clientId: string,
  resource?: string,
) {
  const { verifier, challenge } = pkce();
  const callback = await browserAuthorize(
    origin,
    cookie,
    clientId,
    challenge,
    resource ? { resource } : {},
  );
  const exchanged = await token(origin, {
    grant_type: "authorization_code",
    client_id: clientId,
    code: callback.searchParams.get("code") ?? "",
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    ...(resource ? { resource } : {}),
  });
  expect(exchanged.status).toBe(200);
  return { callback, tokens: exchanged.body };
}

function mcpCall(origin: string, accessToken: string | null) {
  return apiAt(origin, "/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

function restCall(origin: string, accessToken: string | null) {
  return apiAt(origin, "/api/v1/me", {
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
  });
}

describeIntegration(
  "MCP OAuth on the canonical origin and its aliases (#847)",
  () => {
    beforeEach(async () => {
      await prisma.$executeRaw`TRUNCATE TABLE mcp_oauth_clients RESTART IDENTITY CASCADE`;
      config.mcp.dcrEnabled = true;
      savedPublicUrl = config.publicUrl;
      savedAliases = config.publicUrlAliases;
      config.publicUrl = A;
      config.publicUrlAliases = [B];
    });

    afterEach(() => {
      config.publicUrl = savedPublicUrl;
      config.publicUrlAliases = savedAliases;
    });

    test("discovery and the 401 challenges name the origin they were asked on, and a host outside the list gets the canonical", async () => {
      for (const [asked, answered] of [
        [A, A],
        [B, B],
        [C, A],
      ] as const) {
        const as = await getJson(
          asked,
          "/.well-known/oauth-authorization-server",
        );
        expect(as.issuer).toBe(answered);
        expect(as.authorization_endpoint).toBe(
          `${answered}/api/mcp/oauth/authorize`,
        );
        expect(as.token_endpoint).toBe(`${answered}/api/mcp/oauth/token`);
        expect(as.registration_endpoint).toBe(
          `${answered}/api/mcp/oauth/register`,
        );
        for (const path of [
          "/.well-known/oauth-protected-resource",
          "/.well-known/oauth-protected-resource/api/mcp",
        ]) {
          const prm = await getJson(asked, path);
          expect(prm.resource).toBe(`${answered}/api/mcp`);
          expect(prm.authorization_servers).toEqual([answered]);
        }
        const rest = await getJson(
          asked,
          "/.well-known/oauth-protected-resource/api/v1",
        );
        expect(rest.resource).toBe(`${answered}/api/v1`);
        expect(rest.authorization_servers).toEqual([answered]);

        const mcp401 = await mcpCall(asked, null);
        expect(mcp401.status).toBe(401);
        expect(mcp401.headers.get("www-authenticate")).toBe(
          `Bearer realm="projects", resource_metadata="${answered}/.well-known/oauth-protected-resource/api/mcp"`,
        );
        const rest401 = await restCall(asked, `fzpat_${"A".repeat(43)}`);
        expect(rest401.status).toBe(401);
        expect(rest401.headers.get("www-authenticate")).toBe(
          `Bearer realm="projects", resource_metadata="${answered}/.well-known/oauth-protected-resource/api/v1"`,
        );
      }
    });

    test("the whole connection works on each host with its own issuer and resource, and each refreshes on its own host", async () => {
      const ana = await person("ana");
      for (const origin of [A, B]) {
        const clientId = await register(origin);
        const { callback, tokens } = await connect(
          origin,
          ana.cookie,
          clientId,
          `${origin}/api/mcp`,
        );
        expect(callback.searchParams.get("iss")).toBe(origin);
        expect(callback.searchParams.get("state")).toBe("st");
        expect((await mcpCall(origin, tokens.access_token)).status).toBe(200);

        const refreshed = await token(origin, {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: tokens.refresh_token,
          resource: `${origin}/api/mcp`,
        });
        expect(refreshed.status).toBe(200);
        expect(
          (await mcpCall(origin, refreshed.body.access_token)).status,
        ).toBe(200);
      }
    });

    test("an authorize on the alias stays on the alias: its own sign-in, its own consent, and the alias as the issuer", async () => {
      const ana = await person("ana");
      const clientId = await register(B);
      const { challenge } = pkce();
      const path = `/api/mcp/oauth/authorize?${authorizeQuery(clientId, challenge)}`;

      const anonymous = await apiAt(B, path);
      expect(anonymous.status).toBe(302);
      const signIn = new URL(anonymous.headers.get("location") ?? "", B);
      expect(signIn.origin).toBe(B);
      expect(signIn.pathname).toBe("/login");
      expect(signIn.searchParams.get("redirect")).toBe(path);

      const signedIn = await apiAt(B, path, {
        headers: withCookie(ana.cookie),
      });
      expect(signedIn.status).toBe(302);
      const consent = new URL(signedIn.headers.get("location") ?? "", B);
      expect(consent.origin).toBe(B);
      expect(consent.pathname).toBe("/oauth/consent");

      // NOTE: with no resource sent, the iss is still the alias the client started on.
      const callback = await browserAuthorize(
        B,
        ana.cookie,
        clientId,
        challenge,
      );
      expect(callback.searchParams.get("iss")).toBe(B);
    });

    test("a token issued on one host is accepted on the other", async () => {
      const ana = await person("ana");
      for (const [issuedOn, usedOn] of [
        [B, A],
        [A, B],
      ] as const) {
        const clientId = await register(issuedOn);
        const { tokens } = await connect(issuedOn, ana.cookie, clientId);
        expect(
          `${issuedOn} -> ${usedOn}: ${(await mcpCall(usedOn, tokens.access_token)).status}`,
        ).toBe(`${issuedOn} -> ${usedOn}: 200`);
      }
    });

    test("a client connected on the canonical keeps refreshing there after the alias is turned on", async () => {
      config.publicUrlAliases = [];
      const ana = await person("ana");
      const clientId = await register(A);
      const { tokens } = await connect(A, ana.cookie, clientId);
      config.publicUrlAliases = [B];
      const refreshed = await token(A, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: tokens.refresh_token,
        resource: `${A}/api/mcp`,
      });
      expect(refreshed.status).toBe(200);
      expect((await mcpCall(A, refreshed.body.access_token)).status).toBe(200);
    });

    test("a resource of a host outside the list is invalid_target at /authorize and /token", async () => {
      const ana = await person("ana");
      const clientId = await register(A);
      const { challenge } = pkce();
      const res = await apiAt(
        C,
        `/api/mcp/oauth/authorize?${authorizeQuery(clientId, challenge, { resource: `${C}/api/mcp` })}`,
        { headers: withCookie(ana.cookie) },
      );
      const location = res.headers.get("location") ?? "";
      const text = location ? "" : await res.text();
      expect(`${location}${text}`).toContain("invalid_target");

      const { tokens } = await connect(A, ana.cookie, clientId);
      const refreshed = await token(C, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: tokens.refresh_token,
        resource: `${C}/api/mcp`,
      });
      expect(refreshed.status).toBe(400);
      expect(refreshed.body.error).toBe("invalid_target");
    });

    test("an issuer in the query does not steer the callback's iss", async () => {
      const ana = await person("ana");
      for (const [origin, steered] of [
        [A, B],
        [B, A],
        [B, C],
      ] as const) {
        const clientId = await register(origin);
        const { challenge } = pkce();
        const callback = await browserAuthorize(
          origin,
          ana.cookie,
          clientId,
          challenge,
          { issuer: steered },
        );
        expect(`${origin}: ${callback.searchParams.get("iss")}`).toBe(
          `${origin}: ${origin}`,
        );
      }
    });

    test("on no host does the MCP resource open the REST API, nor the REST one the MCP", async () => {
      const ana = await person("ana");
      for (const origin of [A, B]) {
        const clientId = await register(origin);
        const mcp = await connect(
          origin,
          ana.cookie,
          clientId,
          `${origin}/api/mcp`,
        );
        const rest = await connect(
          origin,
          ana.cookie,
          clientId,
          `${origin}/api/v1`,
        );
        for (const host of [A, B]) {
          expect((await restCall(host, mcp.tokens.access_token)).status).toBe(
            401,
          );
          expect((await mcpCall(host, rest.tokens.access_token)).status).toBe(
            401,
          );
          expect((await restCall(host, rest.tokens.access_token)).status).toBe(
            200,
          );
        }
        // NOTE: a code for one resource never exchanges for the other, whatever host names it.
        const { verifier, challenge } = pkce();
        const callback = await browserAuthorize(
          origin,
          ana.cookie,
          clientId,
          challenge,
          { resource: `${origin}/api/mcp` },
        );
        const crossed = await token(origin, {
          grant_type: "authorization_code",
          client_id: clientId,
          code: callback.searchParams.get("code") ?? "",
          redirect_uri: REDIRECT,
          code_verifier: verifier,
          resource: `${origin === A ? B : A}/api/v1`,
        });
        expect(crossed.status).toBe(400);
        expect(crossed.body.error).toBe("invalid_target");
      }
    });

    test("a trusted client that skips the consent screen still answers with the alias as the issuer", async () => {
      const ana = await person("ana");
      const clientId = await register(B);
      await prisma.mcpOAuthClient.update({
        where: { clientId },
        data: { firstParty: true },
      });
      await connect(B, ana.cookie, clientId);
      const { challenge } = pkce();
      const callback = await browserAuthorize(
        B,
        ana.cookie,
        clientId,
        challenge,
      );
      expect(callback.searchParams.get("code")).toBeTruthy();
      expect(callback.searchParams.get("iss")).toBe(B);
    });

    test("moving the request to another organization on the consent screen keeps the alias as the issuer", async () => {
      const ana = await person("ana");
      const other = await openOrganization();
      try {
        await prisma.organizationMember.create({
          data: { orgId: other.id, userId: ana.human.id, role: "member" },
        });
        const clientId = await register(B);
        const { challenge } = pkce();
        let url = new URL(
          `${B}/api/mcp/oauth/authorize?${authorizeQuery(clientId, challenge)}`,
        );
        let consent: URL | null = null;
        while (!consent) {
          const res = await apiAt(url.origin, url.pathname + url.search, {
            headers: withCookie(ana.cookie),
          });
          const next = new URL(res.headers.get("location") ?? "", url);
          if (next.pathname === "/oauth/consent") consent = next;
          else url = next;
        }
        const req = consent.searchParams.get("req") ?? "";
        const org = consent.searchParams.get("org") ?? "";
        const read = await apiAt(
          B,
          `/api/mcp/oauth/consent/${encodeURIComponent(req)}?org=${org}`,
          { headers: withCookie(ana.cookie) },
        );
        const { csrfToken } = (await read.json()) as { csrfToken: string };
        const moved = await apiAt(
          B,
          `/api/mcp/oauth/consent/${encodeURIComponent(req)}/organization?org=${org}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...withCookie(ana.cookie),
            },
            body: JSON.stringify({ csrfToken, organization: "outra" }),
          },
        );
        expect(moved.status).toBe(200);
        const { requestId } = (await moved.json()) as { requestId: string };
        const path = `/api/mcp/oauth/consent/${encodeURIComponent(requestId)}?org=outra`;
        const again = (await (
          await apiAt(B, path, { headers: withCookie(ana.cookie) })
        ).json()) as { csrfToken: string; preselectedAgentId: string };
        const decided = await apiAt(B, path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...withCookie(ana.cookie),
          },
          body: JSON.stringify({
            decision: "deny",
            csrfToken: again.csrfToken,
          }),
        });
        expect(decided.status).toBe(200);
        const callback = new URL(
          ((await decided.json()) as { redirect: string }).redirect,
        );
        expect(callback.searchParams.get("error")).toBe("access_denied");
        expect(callback.searchParams.get("iss")).toBe(B);
      } finally {
        await dropOtherOrganizations();
      }
    });
  },
);
