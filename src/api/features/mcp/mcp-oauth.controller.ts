import { Elysia, t } from "elysia";
import type { OrgRole } from "@/../generated/prisma/client";
import { accessAddress } from "@/api/features/core/access-records/access-records";
import { getOwnedAgent } from "@/api/features/core/principals/principals.service";
import {
  OAuthClientSchema,
  OAuthConsentSchema,
  OAuthTokenSchema,
} from "@/api/features/mcp/oauth/oauth.schemas";
import { authPlugin, type Scope } from "@/api/lib/auth";
import { SessionEndedError } from "@/api/lib/errors";
import { translate } from "@/api/lib/i18n";
import { holdIssuingSession } from "@/api/lib/issuing-session";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  OAuthErrorResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { setOrganization } from "@/api/lib/org-context";
import {
  refuseSuspendedOrganization,
  refuseSuspendedOrganizationLocked,
} from "@/api/lib/organization-suspension";
import prisma, { switchTransactionOrganization } from "@/api/lib/prisma";
import {
  defaultOrganizationFor,
  organizationOfSlugFor,
  organizationsOf,
  type RequestOrganization,
} from "@/api/lib/request-organization";
import { background } from "@/api/lib/shutdown";
import config from "@/config";
import { parseId } from "@/shared/ids";
import { normalizeOrganizationSlug } from "@/shared/organization-slugs";
import {
  DEFAULT_ORGANIZATION_ID,
  isOrganizationAdmin,
} from "@/shared/organizations";
import { createClient, McpServiceError } from "./mcp.service";
import { isUnverified } from "./oauth/clients";
import {
  approvalsOfPerson,
  consentCsrfToken,
  consumePendingAuthorization,
  createPendingAuthorization,
  getPendingAuthorization,
  upsertApproval,
} from "./oauth/consent";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  OAuthError,
  refreshAccessToken,
} from "./oauth/grant";
import {
  canonicalOrigin,
  issuerUrl,
  originOf,
  resourceNamed,
} from "./oauth/metadata";
import {
  consentedScopes,
  coveredByApproval,
  grantableScopes,
  isOAuthScope,
  isOptInScope,
  parseScopeParam,
} from "./oauth/scopes";
import {
  effectiveOperator,
  liveAgent,
  lockGrant,
  pruneExpiredGrants,
} from "./oauth/tokens";

// NOTE: The OAuth 2.1 authorization server behind the MCP transport (fazer-ai/projects#190, ported
// from fazer-ai/bunfire 2f191ae). /register and /token are public (a public PKCE client has no
// secret: the code verifier is its proof). /authorize and /consent run on the person's session,
// because approving a client is something the signed-in person does; what they approve is a grant
// to one of their AGENTS, which is who the client then acts as.

// NOTE: RFC 9207: `iss` on every authorization response, so a client talking to several servers can
// tell which one answered (mix-up defense). It is the issuer the client discovered: the host the
// authorization started on (fazer-ai/projects#847), recorded on the pending request, so a consent
// answered later still names it.
function authorizeRedirect(
  redirectUri: string,
  params: {
    code?: string;
    error?: string;
    state?: string | null;
    issuer: string | null;
  },
): string {
  const url = new URL(redirectUri);
  if (params.code) url.searchParams.set("code", params.code);
  if (params.error) url.searchParams.set("error", params.error);
  if (params.state) url.searchParams.set("state", params.state);
  url.searchParams.set("iss", issuerUrl(params.issuer ?? undefined));
  return url.toString();
}

const redirectTo = (location: string) =>
  new Response(null, { status: 302, headers: { location } });

// NOTE: A token response must not be cached by anything in between (RFC 6749 §5.1).
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

// NOTE: The one refusal the consent screen can meet in normal use: the request timed out, was
// answered in another tab, or belongs to someone else.
const consentNotFound = () => ({
  error: translate(
    "errors.mcpConsentNotFound",
    "This authorization request expired or was already answered. Start the connection again from the app.",
  ),
});

const pendingParam = t.Object({
  req: t.String({
    minLength: 1,
    maxLength: 200,
    description: docText(
      "openapi.mcp.theOpaquePendingAuthorizationId",
      "The opaque pending-authorization id from /authorize.",
    ),
  }),
});

// NOTE: The agents a person can hand a grant to: their own, active ones, the default first.
async function activeAgentsOf(ownerId: bigint) {
  return prisma.user.findMany({
    where: { kind: "AGENT", ownerId, deactivatedAt: null },
    select: { id: true, handle: true, name: true, isDefaultAgent: true },
    orderBy: [{ isDefaultAgent: "desc" }, { handle: "asc" }],
  });
}

// The approval transaction's answer when the chosen agent was deactivated under it.
const AGENT_GONE = Symbol("agent-gone");

// NOTE: fazer-ai/projects#1372. Whether a parked request can also grant the instance operator's tools:
// the MCP's (no REST route takes them from a token), asking for `admin`, by the instance operator, in an
// organization where their role still allows `admin`.
function offersOperator(
  pending: { resource: string | null; scopes: readonly Scope[] },
  orgRole: OrgRole | null,
  isInstanceOperator: boolean,
): boolean {
  return (
    isInstanceOperator &&
    resourceNamed(pending.resource) === "MCP" &&
    pending.scopes.includes("admin") &&
    isOrganizationAdmin(orgRole)
  );
}

// NOTE: fazer-ai/projects#651, slice S8 (docs/organizations.md, section 9). The organization a
// connection started from the browser opens, before the person picks one on the consent screen: the
// one they switched to last, else organization 1, else their first. /authorize is opened by the MCP
// client with no organization in its address, so this is the session's "current" one.
async function startingOrganizationFor(
  userId: bigint,
): Promise<RequestOrganization | null> {
  const [organizations, user] = await Promise.all([
    organizationsOf(userId),
    prisma.user.findUnique({
      where: { id: userId },
      select: { lastOrgId: true },
    }),
  ]);
  const last = user?.lastOrgId?.toString();
  // NOTE: fazer-ai/projects#887. An active organization first, in the same order, so a suspended last
  // one neither mints a remembered approval's code nor parks the screen where nothing can be granted
  // (Codex r1 on #895). With only suspended ones, the first in that order, which /authorize refuses.
  const inOrder = [
    ...organizations.filter((o) => !o.suspended),
    ...organizations.filter((o) => o.suspended),
  ];
  const pick =
    inOrder.find((o) => o.id === last && !o.suspended) ??
    inOrder.find(
      (o) => o.id === DEFAULT_ORGANIZATION_ID.toString() && !o.suspended,
    ) ??
    inOrder[0];
  return pick
    ? { orgId: BigInt(pick.id), slug: pick.slug, role: pick.role }
    : null;
}

// NOTE: the organization a consent request is answered in: the one its address names (`org`, which
// /authorize puts there), or organization 1 for a screen opened before organizations reached it.
// The request is that organization's row, so a request read in another one is not found.
async function consentOrganizationFor(
  slug: string | undefined,
  userId: bigint,
): Promise<RequestOrganization | null> {
  const organization = slug
    ? await organizationOfSlugFor(normalizeOrganizationSlug(slug), userId)
    : await defaultOrganizationFor(userId);
  if (organization) {
    // NOTE: fazer-ai/projects#887. No grant opens into an organization the instance operator
    // suspended: the consent answers 403 `organization_suspended`, like every other door into it.
    await refuseSuspendedOrganization(organization.orgId);
    setOrganization(organization.orgId, userId);
  }
  return organization;
}

const consentQuery = t.Object({
  org: t.Optional(
    t.String({
      maxLength: 64,
      description: docText(
        "openapi.mcp.theOrganizationTheRequestWas",
        "The organization the request was parked in, as /authorize put it in the consent screen's address.",
      ),
    }),
  ),
});
export const mcpOAuthController = new Elysia({
  prefix: "/mcp/oauth",
  tags: ["MCP"],
})
  .use(authPlugin)
  .post(
    "/register",
    async ({ body, set }) => {
      if (!config.mcp.dcrEnabled) {
        set.status = 404;
        return { error: "not_found" };
      }
      try {
        const client = await createClient({
          name: body.client_name?.trim() || "MCP client",
          redirectUris: body.redirect_uris,
          dynamicallyRegistered: true,
        });
        set.status = 201;
        return {
          client_id: client.clientId,
          client_id_issued_at: Math.floor(
            new Date(client.createdAt).getTime() / 1000,
          ),
          client_name: client.name,
          redirect_uris: client.redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        };
      } catch (error) {
        if (!(error instanceof McpServiceError)) throw error;
        set.status = 400;
        return {
          error: "invalid_redirect_uri",
          error_description: error.message,
        };
      }
    },
    {
      detail: {
        ...doc(
          docText(
            "openapi.mcp.registerAnMcpClient.summary",
            "Register an MCP client",
          ),
          docText(
            "openapi.mcp.registerAnMcpClient.description",
            "Dynamically registers a public PKCE client under RFC 7591. On the consent screen, the client appears as unverified and the person approves each connection and selects the agent the client will act as.",
          ),
        ),
        security: [],
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.mcpOauth.success.registered",
              "The registered client. It is public, so there is no secret.",
            ),
            OAuthClientSchema,
          ),
        }),
      },
      response: {
        400: OAuthErrorResponse,
        404: OAuthErrorResponse,
        ...errors(422),
      },
      body: t.Object({
        redirect_uris: t.Array(t.String({ minLength: 1, maxLength: 2000 }), {
          minItems: 1,
          maxItems: 10,
          description: docText(
            "openapi.mcp.exactRedirectUrisHttpsOr",
            "Exact redirect URIs: https, or http on a loopback host. No wildcard, no fragment.",
          ),
        }),
        client_name: t.Optional(t.String({ maxLength: 200 })),
        scope: t.Optional(
          t.String({
            maxLength: 200,
            description: docText(
              "openapi.mcp.ignoredTheScopesAreDecided",
              "Ignored: the scopes are decided per connection, by consent and the person's role.",
            ),
          }),
        ),
        grant_types: t.Optional(t.Array(t.String(), { maxItems: 10 })),
        response_types: t.Optional(t.Array(t.String(), { maxItems: 10 })),
        token_endpoint_auth_method: t.Optional(t.String({ maxLength: 100 })),
      }),
    },
  )
  .get(
    "/authorize",
    async ({ getAuthSession, query, request, set }) => {
      // NOTE: fazer-ai/projects#879 (docs/mcp.md, "Two addresses at once"). Each host is
      // self-sufficient: the authorize, the sign-in and the consent run on the host the client
      // started on, and the callback's `iss` names it. The issuer is that host as `originOf` reads
      // it, one of the configured origins, never anything the query says. NULL is the canonical.
      const origin = originOf(request);
      const issuer = origin === canonicalOrigin() ? null : origin;
      const session = await getAuthSession();
      const user = session?.user;
      // NOTE: Reached by a browser the MCP client opened, so an anonymous visitor gets the sign-in
      // screen and comes back here, rather than a JSON 401 while the client waits for a callback
      // that never arrives. The client checks stay after this gate, so an anonymous caller cannot
      // probe which clients exist.
      const signIn = () => {
        const here = new URL(request.url);
        return redirectTo(
          `/login?redirect=${encodeURIComponent(here.pathname + here.search)}`,
        );
      };
      if (!user) return signIn();

      const client = await prisma.mcpOAuthClient.findUnique({
        where: { clientId: query.client_id },
      });
      // NOTE: An unknown client or an unregistered redirect_uri is answered here and NEVER
      // redirected to: that is what keeps this endpoint from being an open redirect.
      if (!client?.redirectUris.includes(query.redirect_uri)) {
        set.status = 400;
        return { error: "invalid_client" };
      }
      if (query.response_type !== "code") {
        set.status = 400;
        return { error: "unsupported_response_type" };
      }
      if (query.code_challenge_method !== "S256" || !query.code_challenge) {
        set.status = 400;
        return {
          error: "invalid_request",
          error_description: "PKCE with S256 is required",
        };
      }
      const resource = resourceNamed(query.resource);
      if (!resource) {
        set.status = 400;
        return { error: "invalid_target" };
      }

      const requested = parseScopeParam(query.scope);
      const implicit = requested.length === 0;
      // NOTE: fazer-ai/projects#651. The grant opens one organization, the session's current one until
      // the person picks another on the consent screen, and `admin` is theirs to grant by their role
      // in it (#646). Everything below reads and writes in it.
      const organization = await startingOrganizationFor(user.id);
      if (!organization) {
        set.status = 409;
        return {
          error: translate(
            "errors.noOrganization",
            "You are not a member of any organization",
          ),
        };
      }
      // NOTE: fazer-ai/projects#887. Every organization of the person's suspended: no grant opens.
      await refuseSuspendedOrganization(organization.orgId);
      setOrganization(organization.orgId, user.id);
      const orgId = organization.orgId;
      const scopes = grantableScopes(requested, organization.role);
      const codeChallenge = query.code_challenge;

      // NOTE: The consent screen is skipped only for a TRUSTED client (an admin marked it), when
      // exactly one of the person's active agents is already approved for it, that approval covers
      // what is asked, and the client did not ask for the screen (`prompt=consent`). A
      // self-registered client always shows it, with the agent already connected preselected: the
      // screen is also where a person connects a SECOND agent to the same client, which a silent
      // code for the first one would make impossible, and a client that named itself has not
      // earned a silent grant. Only approvals for the resource asked for count: what was approved
      // for the MCP covers nothing on the REST API (fazer-ai/projects#455).
      const approvals = client.firstParty
        ? await approvalsOfPerson(
            user.id,
            client.clientId,
            orgId,
            prisma,
            resource,
          )
        : [];
      const only = approvals.length === 1 ? approvals[0] : undefined;
      const remembered =
        query.prompt !== "consent" &&
        only &&
        coveredByApproval(only.scopes, scopes, implicit)
          ? only
          : undefined;

      if (remembered) {
        // NOTE: Re-decided UNDER the pair's lock, in the transaction that mints the code: decided
        // outside it, a disconnect landing in between would delete the approval and this would
        // still mint a code on the strength of it. `undefined` is a client deleted since the
        // lookup above; `null` an approval gone or narrowed since, which falls back to consent.
        const code = await prisma
          .$transaction(async (tx) => {
            await holdIssuingSession(tx, {
              ownerId: user.id,
              agentId: remembered.agentId,
              sessionPwd: session.pwd,
            });
            if (!(await lockGrant(tx, remembered.agentId, client.clientId))) {
              return undefined;
            }
            // NOTE: fazer-ai/projects#887. Under the organization's row too (Codex r6 on #895).
            await refuseSuspendedOrganizationLocked(tx, orgId);
            const live = await liveAgent(remembered.agentId, orgId, tx);
            if (!live) return null;
            const current = await tx.mcpOAuthClient.findUnique({
              where: { clientId: client.clientId },
              select: { firstParty: true },
            });
            const still = (
              await approvalsOfPerson(
                user.id,
                client.clientId,
                orgId,
                tx,
                resource,
              )
            ).find((a) => a.agentId === remembered.agentId);
            const granted =
              current?.firstParty === true && still !== undefined
                ? coveredByApproval(still.scopes, scopes, implicit)
                : null;
            if (!granted) return null;
            return createAuthorizationCode(tx, {
              clientId: client.clientId,
              agentId: remembered.agentId,
              orgId,
              redirectUri: query.redirect_uri,
              scopes: granted,
              instanceOperator:
                resource === "MCP" &&
                effectiveOperator(
                  still?.instanceOperator === true,
                  granted,
                  live,
                ),
              codeChallenge,
              resource: query.resource ?? null,
            });
          })
          .catch((error: unknown) => {
            // NOTE: fazer-ai/projects#1690. The session ended since it was read: the visitor with none, above.
            if (error instanceof SessionEndedError) return "ended" as const;
            throw error;
          });
        if (code === "ended") return signIn();
        if (code === undefined) {
          set.status = 400;
          return { error: "invalid_client" };
        }
        if (code) {
          return redirectTo(
            authorizeRedirect(query.redirect_uri, {
              code,
              state: query.state ?? null,
              issuer,
            }),
          );
        }
      }

      // NOTE: The pending request carries the organization to the code and every token after it, and
      // the consent screen's address names it, so the screen reads the request where it lives.
      const requestId = await createPendingAuthorization({
        clientId: client.clientId,
        userId: user.id,
        orgId,
        redirectUri: query.redirect_uri,
        scopes,
        requestedScope: requested.join(" "),
        codeChallenge,
        resource: query.resource ?? null,
        state: query.state ?? null,
        issuer,
      });
      return redirectTo(
        `/oauth/consent?req=${encodeURIComponent(requestId)}&org=${encodeURIComponent(organization.slug)}`,
      );
    },
    {
      detail: {
        ...doc(
          docText(
            "openapi.mcp.authorizationEndpoint.summary",
            "Authorization endpoint",
          ),
          docText(
            "openapi.mcp.authorizationEndpoint.description",
            "Starts OAuth 2.1 authorization in the user's browser so they can sign in and choose which agent the MCP client will act as. A trusted client can skip consent if exactly one of the user's agents has already approved the requested scopes and the client omits `prompt=consent`.",
          ),
        ),
        // Reached anonymously too: no session is a redirect to sign in, never a 401.
        security: [],
        ...successResponses({
          302: jsonResponse(
            docText(
              "openapi.mcp.toTheSignInScreen",
              "To the sign-in screen, the consent screen, or the client's redirect_uri (with code, state and iss). Destination in `Location`.",
            ),
          ),
        }),
      },
      response: {
        400: OAuthErrorResponse,
        ...errors(403, 409, 422, 503),
      },
      query: t.Object({
        client_id: t.String({ minLength: 1, maxLength: 200 }),
        redirect_uri: t.String({
          minLength: 1,
          maxLength: 2000,
          description: docText(
            "openapi.mcp.mustExactlyMatchOneOf",
            "Must exactly match one of the client's redirect URIs.",
          ),
        }),
        response_type: t.String({
          maxLength: 50,
          description: docText("openapi.mcp.mustBeCode", 'Must be "code".'),
        }),
        code_challenge: t.Optional(
          t.String({
            maxLength: 200,
            description: docText(
              "openapi.mcp.pkceChallengeRequired",
              "PKCE challenge (required).",
            ),
          }),
        ),
        code_challenge_method: t.Optional(
          t.String({
            maxLength: 20,
            description: docText("openapi.mcp.mustBeS256", 'Must be "S256".'),
          }),
        ),
        scope: t.Optional(
          t.String({
            maxLength: 200,
            description: docText(
              "openapi.mcp.spaceSeparatedScopesReadWrite",
              "Space-separated scopes (read, write, admin). Capped by the person's role; empty asks for everything the role allows.",
            ),
          }),
        ),
        state: t.Optional(t.String({ maxLength: 2000 })),
        prompt: t.Optional(
          t.String({
            maxLength: 50,
            description: docText(
              "openapi.mcp.consentAlwaysShowsTheConsent",
              '"consent" always shows the consent screen, even for a trusted client already approved.',
            ),
          }),
        ),
        resource: t.Optional(
          t.String({
            maxLength: 2000,
            description: docText(
              "openapi.mcp.rfc8707ResourceIndicator",
              "RFC 8707 resource indicator.",
            ),
          }),
        ),
      }),
    },
  )
  .get(
    "/consent/:req",
    async ({ getAuthUser, params, query, status }) => {
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      const organization = await consentOrganizationFor(query.org, user.id);
      if (!organization) return status(404, consentNotFound());
      const pending = await getPendingAuthorization(params.req, user.id);
      if (!pending || pending.orgId !== organization.orgId)
        return status(404, consentNotFound());
      const [client, agents, approvals, organizations] = await Promise.all([
        prisma.mcpOAuthClient.findUniqueOrThrow({
          where: { clientId: pending.clientId },
        }),
        activeAgentsOf(user.id),
        approvalsOfPerson(user.id, pending.clientId, organization.orgId),
        organizationsOf(user.id),
      ]);
      // NOTE: The agent already connected to this client, when there is one, else the default.
      const preselected =
        approvals[0]?.agentId ??
        agents.find((a) => a.isDefaultAgent)?.id ??
        agents[0]?.id ??
        null;
      return {
        clientName: client.name,
        unverified: isUnverified(client),
        // NOTE: What the grant will open (fazer-ai/projects#455), so the screen names it: the MCP
        // server or the REST API.
        resource: resourceNamed(pending.resource) ?? "MCP",
        redirectHost: new URL(pending.redirectUri).host,
        scopes: pending.scopes.filter(isOAuthScope),
        optInScopes: pending.scopes.filter(isOptInScope),
        // NOTE: fazer-ai/projects#1372. The switch of the instance operator's tools: on the MCP, for the
        // instance operator, in an organization where they may grant `admin`. Decided again on approval.
        operatorOption: offersOperator(
          pending,
          organization.role,
          user.role === "ADMIN",
        ),
        accountEmail: user.email,
        // NOTE: fazer-ai/projects#651. The organization the grant opens and the others the person is
        // in, which the screen's picker offers.
        organization: {
          id: organization.orgId.toString(),
          slug: organization.slug,
          name:
            organizations.find((o) => o.id === organization.orgId.toString())
              ?.name ?? organization.slug,
        },
        organizations: organizations.map((o) => ({
          slug: o.slug,
          name: o.name,
        })),
        agents: agents.map((agent) => ({
          id: agent.id.toString(),
          handle: agent.handle,
          name: agent.name,
          isDefault: agent.isDefaultAgent,
          connected: approvals.some((a) => a.agentId === agent.id),
        })),
        preselectedAgentId: preselected?.toString() ?? null,
        csrfToken: consentCsrfToken(params.req),
      };
    },
    {
      requireAuth: true,
      params: pendingParam,
      query: consentQuery,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.readAPendingAuthorization.summary",
            "Read a pending authorization",
          ),
          docText(
            "openapi.mcp.readAPendingAuthorization.description",
            "Loads the information needed to show a pending authorization request and let the user choose an organization and an agent.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcp.pendingAuthorizationDetails",
              "Returns the client, the redirect host, the account email and the target `resource` (`MCP` or `REST`). `optInScopes` lists scopes left unchecked by default. `operatorOption` says whether the instance operator's tools can be granted too. `organization` identifies where the grant applies, `organizations` lists the account's choices, and `agents` lists its active agents. `preselectedAgentId` prefers an already connected agent, then the default agent, and `csrfToken` stays the same across reads of the request.",
            ),
            OAuthConsentSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/consent/:req",
    async ({ getAuthSession, params, query, body, status }) => {
      const session = await getAuthSession();
      const user = session?.user;
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      const organization = await consentOrganizationFor(query.org, user.id);
      if (!organization) return status(404, consentNotFound());
      // NOTE: Read first, without writing, only to learn which pair to lock: the pair's lock has to
      // come before the first write (see `lockGrant`).
      const parked = await getPendingAuthorization(params.req, user.id);
      if (!parked || parked.orgId !== organization.orgId)
        return status(404, consentNotFound());

      if (body.decision === "deny") {
        const pending = await prisma.$transaction((tx) =>
          consumePendingAuthorization(tx, params.req, user.id, body.csrfToken),
        );
        if (!pending) return status(404, consentNotFound());
        return {
          redirect: authorizeRedirect(pending.redirectUri, {
            error: "access_denied",
            state: pending.state,
            issuer: pending.issuer,
          }),
        };
      }

      // NOTE: The agent comes from the body, and is the ONE thing that does: it has to be one of
      // the person's own active agents, re-read here. Everything else on the code (client, redirect,
      // scopes, PKCE) comes from the stored request.
      const agentId = body.agentId ? parseId(body.agentId) : null;
      const agent = agentId ? await getOwnedAgent(user.id, agentId) : null;
      if (!agent || agent.deactivatedAt) {
        return status(422, {
          error: translate(
            "errors.mcpConsentAgentInvalid",
            "Choose one of your active agents for this connection",
          ),
        });
      }

      // NOTE: The decision, the code it mints and the remembered approval commit together, so a
      // failure cannot leave an approval with no code or a consumed request with nothing to show.
      const redirect = await prisma.$transaction(async (tx) => {
        await holdIssuingSession(tx, {
          ownerId: user.id,
          agentId: agent.id,
          sessionPwd: session.pwd,
        });
        if (!(await lockGrant(tx, agent.id, parked.clientId))) return null;
        // NOTE: fazer-ai/projects#887. A suspension that committed after the screen's check rolls the
        // decision back, with the request unspent (Codex r6 on #895).
        await refuseSuspendedOrganizationLocked(tx, parked.orgId);
        // NOTE: The agent again, under its row lock: deactivated between the check above and this
        // transaction, a code and an approval minted for it would come back on reactivation with
        // nobody having approved them. Not consumed, so the person can pick another agent.
        const live = await liveAgent(agent.id, parked.orgId, tx);
        if (!live) return AGENT_GONE;
        const pending = await consumePendingAuthorization(
          tx,
          params.req,
          user.id,
          body.csrfToken,
        );
        if (!pending) return null;
        const scopes = consentedScopes(pending.scopes, body.optInScopes ?? []);
        const offered = offersOperator(
          pending,
          live.ownerOrgRole,
          live.ownerIsInstanceOperator,
        );
        const instanceOperator =
          offered &&
          effectiveOperator(body.instanceOperator === true, scopes, live);
        const code = await createAuthorizationCode(tx, {
          clientId: pending.clientId,
          agentId: agent.id,
          orgId: pending.orgId,
          redirectUri: pending.redirectUri,
          scopes,
          instanceOperator,
          codeChallenge: pending.codeChallenge,
          resource: pending.resource,
        });
        await upsertApproval(
          tx,
          agent.id,
          pending.clientId,
          scopes,
          resourceNamed(pending.resource) ?? "MCP",
          pending.orgId,
          offered ? instanceOperator : null,
        );
        return authorizeRedirect(pending.redirectUri, {
          code,
          state: pending.state,
          issuer: pending.issuer,
        });
      });
      if (redirect === AGENT_GONE) {
        return status(422, {
          error: translate(
            "errors.mcpConsentAgentInvalid",
            "Choose one of your active agents for this connection",
          ),
        });
      }
      if (!redirect) return status(404, consentNotFound());
      return { redirect };
    },
    {
      requireAuth: true,
      params: pendingParam,
      query: consentQuery,
      body: t.Object({
        decision: t.Union([t.Literal("approve"), t.Literal("deny")]),
        csrfToken: t.String({
          minLength: 1,
          maxLength: 200,
          description: docText(
            "openapi.mcp.consentCsrfToken",
            "Echo the CSRF token returned when reading the pending authorization request. The token stays the same across reads of that request.",
          ),
        }),
        agentId: t.Optional(
          t.String({
            maxLength: 40,
            description: docText(
              "openapi.mcp.requiredToApproveOneOf",
              "Required to approve: one of the caller's own active agents, which the client will act as.",
            ),
          }),
        ),
        optInScopes: t.Optional(
          t.Array(t.String({ maxLength: 40 }), {
            maxItems: 10,
            description: docText(
              "openapi.mcp.theOptInScopesOptinscopes",
              "The opt-in scopes (`optInScopes` from the GET) the person ticked. Absent or empty grants none of them; anything the request did not include is ignored.",
            ),
          }),
        ),
        instanceOperator: t.Optional(
          t.Boolean({
            description: docText(
              "openapi.mcp.consentInstanceOperator",
              "`true` also grants the instance operator's MCP tools. Counts only when the GET answered `operatorOption: true` and `admin` is among `optInScopes`; ignored otherwise.",
            ),
          }),
        ),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.answerAPendingAuthorization.summary",
            "Answer a pending authorization",
          ),
          docText(
            "openapi.mcp.answerAPendingAuthorization.description",
            "Approves or denies a pending authorization request once. Approval authorizes the client to act as the selected agent in the request's organization until disconnected. Send the browser to the returned `redirect` URL.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcp.authorizationDecisionRedirect",
              "Returns `{ redirect }` with the client URL for the authorization result.",
            ),
            t.Object({ redirect: t.String() }),
          ),
        }),
      },
      response: errors(401, 403, 404, 422, 503),
    },
  )
  // NOTE: fazer-ai/projects#651 (docs/organizations.md, section 9). The consent screen's organization
  // picker: the request is answered in the organization it was parked in, so another one is a new
  // request there, with the same client, redirect, PKCE and state, and this one is spent. The scopes
  // the client ASKED for are capped again by the person's role in the new organization, never the
  // capped list: `scope=admin` asked as a member stores none, and capping "none" would read as "all
  // the role allows" (`admin` stays opt-in, unticked). A request the previous release parked has no
  // asked scopes on record and keeps its capped ones.
  .post(
    "/consent/:req/organization",
    async ({ getAuthUser, params, query, body, status }) => {
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      const target = await organizationOfSlugFor(
        normalizeOrganizationSlug(body.organization),
        user.id,
      );
      const current = await consentOrganizationFor(query.org, user.id);
      if (!current) return status(404, consentNotFound());
      if (!target) {
        return status(422, {
          error: translate(
            "errors.mcpConsentOrganizationInvalid",
            "Choose one of your organizations for this connection",
          ),
        });
      }
      // NOTE: fazer-ai/projects#887. A suspended destination is refused before the request is spent,
      // so it stays answerable where it was (Codex r1 on #895).
      await refuseSuspendedOrganization(target.orgId);
      // NOTE: spent and parked again in one transaction, the second half in the organization picked,
      // so a failure in between leaves the request where it was instead of spent with no copy (Codex
      // r2 on #797).
      const requestId = await prisma.$transaction(async (tx) => {
        const pending = await consumePendingAuthorization(
          tx,
          params.req,
          user.id,
          body.csrfToken,
        );
        if (!pending || pending.orgId !== current.orgId) return null;
        const requested =
          pending.requestedScope === null
            ? pending.scopes
            : parseScopeParam(pending.requestedScope);
        const scopes =
          pending.requestedScope === null && requested.length === 0
            ? []
            : grantableScopes(requested, target.role);
        await switchTransactionOrganization(tx, target.orgId, user.id);
        // NOTE: fazer-ai/projects#887. Read again under the destination's row, which a suspension
        // locks too: one that commits after the check above rolls this back, and the request stays
        // where it was, unspent (Codex r4 on #895).
        await refuseSuspendedOrganizationLocked(tx, target.orgId);
        return createPendingAuthorization(
          {
            clientId: pending.clientId,
            userId: user.id,
            orgId: target.orgId,
            redirectUri: pending.redirectUri,
            scopes,
            requestedScope: pending.requestedScope,
            codeChallenge: pending.codeChallenge,
            resource: pending.resource,
            state: pending.state,
            issuer: pending.issuer,
          },
          tx,
        );
      });
      if (!requestId) return status(404, consentNotFound());
      setOrganization(target.orgId, user.id);
      return { requestId, organization: target.slug };
    },
    {
      requireAuth: true,
      params: pendingParam,
      query: consentQuery,
      body: t.Object({
        csrfToken: t.String({ minLength: 1, maxLength: 200 }),
        organization: t.String({
          minLength: 1,
          maxLength: 64,
          description: docText(
            "openapi.mcp.theSlugOfOneOf",
            "The slug of one of the caller's organizations.",
          ),
        }),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.moveAPendingAuthorizationToAnother.summary",
            "Move a pending authorization to another organization",
          ),
          docText(
            "openapi.mcp.moveAPendingAuthorizationToAnother.description",
            "Replaces a pending authorization request with one in the selected organization, limiting the requested scopes to what the caller's role there allows. Continue the consent flow using the new `requestId`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcp.movedPendingAuthorization",
              "Returns `{ requestId, organization }` with the ID of the replacement request and the selected organization's slug.",
            ),
            t.Object({ requestId: t.String(), organization: t.String() }),
          ),
        }),
      },
      response: errors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/token",
    async ({ body, set, request, server }) => {
      Object.assign(set.headers, NO_STORE);
      background(pruneExpiredGrants().catch(() => {}));
      try {
        if (!body.client_id) throw new OAuthError("invalid_request");
        const resource = resourceNamed(body.resource);
        if (!resource) throw new OAuthError("invalid_target");
        if (body.grant_type === "authorization_code") {
          if (!body.code || !body.redirect_uri || !body.code_verifier) {
            throw new OAuthError("invalid_request");
          }
          return await exchangeAuthorizationCode({
            code: body.code,
            clientId: body.client_id,
            redirectUri: body.redirect_uri,
            codeVerifier: body.code_verifier,
            resource,
          });
        }
        if (body.grant_type === "refresh_token") {
          if (!body.refresh_token) throw new OAuthError("invalid_request");
          return await refreshAccessToken({
            refreshToken: body.refresh_token,
            clientId: body.client_id,
            resource: body.resource ? resource : null,
            caller: {
              ip: accessAddress(request, server).ip,
              userAgent: request.headers.get("user-agent"),
            },
          });
        }
        throw new OAuthError("unsupported_grant_type");
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        set.status = error.status;
        return { error: error.code };
      }
    },
    {
      detail: {
        ...doc(
          docText("openapi.mcp.tokenEndpoint.summary", "Token endpoint"),
          docText(
            "openapi.mcp.tokenEndpoint.description",
            "Exchanges an authorization code with its PKCE verifier or rotates a refresh token. Accepts form-encoded or JSON requests. A grant with `admin` expires seven days after its first exchange.",
          ),
        ),
        security: [],
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpOauth.success.token",
              "The access token and the refresh token that replaces the one just used.",
            ),
            OAuthTokenSchema,
          ),
        }),
      },
      response: { 400: OAuthErrorResponse },
      // NOTE: Every field optional so a missing one answers OAuth's `invalid_request` rather than
      // Elysia's 422, which no OAuth client knows how to read.
      body: t.Object({
        grant_type: t.Optional(t.String({ maxLength: 100 })),
        client_id: t.Optional(t.String({ maxLength: 200 })),
        code: t.Optional(t.String({ maxLength: 200 })),
        redirect_uri: t.Optional(t.String({ maxLength: 2000 })),
        code_verifier: t.Optional(t.String({ maxLength: 200 })),
        refresh_token: t.Optional(t.String({ maxLength: 200 })),
        resource: t.Optional(t.String({ maxLength: 2000 })),
      }),
    },
  );
