import { type Context, Elysia, t } from "elysia";
import { ApiKeyIdParam } from "@/api/features/core/api-keys/api-keys.http";
import {
  meBody,
  onlyAnAgentHasAnOwner,
  organizationOfPrincipal,
  PEOPLE_QUERY,
  personRefusal,
  profileRefusal,
  serializePeoplePage,
  serializePerson,
  whoamiOf,
} from "@/api/features/core/principals/principals.http";
import {
  MeSchema,
  PeoplePageSchema,
  PrincipalSchema,
} from "@/api/features/core/principals/principals.schemas";
import {
  getPersonByHandle,
  HANDLE_MAX_LENGTH,
  HANDLE_SCHEMA_PATTERN,
  NAME_MAX_LENGTH,
  type PrincipalUser,
  type ProfilePatch,
  principalOwnerOf,
  searchPeople,
  updateOwnProfile,
} from "@/api/features/core/principals/principals.service";
import { savedLocaleOf } from "@/api/features/notifications/preferences.service";
import { authPlugin, type Principal } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { listSchema } from "@/api/lib/response-schemas";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: A PATCH of a principal's profile through the ledger: the caller's own (`PATCH /me`) or, for
// an agent, its owner's (`PATCH /me/owner`), whose activity names the agent. A PATCH is idempotent
// by nature, but the ledger still earns its place: a retry that lost the first response replays it
// instead of re-running the handle check, which could now answer 409 against the caller's own
// earlier write.
async function profilePatch<T>(
  ctx: {
    principal: Principal;
    request: Request;
    headers: Record<string, string | undefined>;
    set: Context["set"];
    body: ProfilePatch;
  },
  subjectId: bigint,
  present: (user: PrincipalUser, tx: TransactionClient) => Promise<T>,
) {
  const { principal, request, headers, set, body } = ctx;
  try {
    const result = await withRequestIdempotency({
      principalUserId: principal.user.id,
      orgId: principal.orgId,
      actorKeyId: principal.keyId,
      actorOAuthClientId: principal.oauthClientId ?? null,
      method: request.method,
      path: new URL(request.url).pathname,
      idempotencyKey: headers["idempotency-key"] ?? null,
      body,
      translate,
      run: async (
        tx,
      ): Promise<{ status: number; body: { error: string } | T }> => {
        const user = await updateOwnProfile(
          subjectId,
          body,
          { via: principal.via, id: principal.user.id },
          tx,
        );
        if (!user) {
          return {
            status: 404,
            body: { error: translate("errors.userNotFound", "User not found") },
          };
        }
        return { status: 200, body: await present(user, tx) };
      },
    });
    set.status = result.status;
    if (result.replayed) set.headers["idempotent-replayed"] = "true";
    return result.body;
  } catch (error) {
    const refusal = profileRefusal(error);
    if (!refusal) throw error;
    set.status = refusal.status;
    return { error: refusal.error };
  }
}

// NOTE: /api/v1 is the surface agents and the SPA share: every route declares a scope, resolves
// the caller through `requirePrincipal` and never looks at the cookie directly.
export const principalsController = new Elysia({
  prefix: "/v1",
  tags: ["Principals"],
})
  .use(authPlugin)
  .get(
    "/me",
    async ({ requirePrincipal }) => whoamiOf(await requirePrincipal()),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText("openapi.principals.whoAmI.summary", "Who am I"),
          docText(
            "openapi.principals.whoAmI.description",
            "Returns the identity and effective scopes of the authenticated person or agent in the organization where the credential acts. For an agent, the organization role is its owner's role.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.thePrincipal",
              "The user, effective scopes and authentication mode (`WEB` for a session cookie or `API_KEY` for an API key), with the organization’s `slug`, `name`, `role` and `agentInstructions` (its rules for agents, null when it has none). The user’s local date is in `today`, and `todayWeekday` is its lowercase English weekday from `monday` to `sunday`. For agents, `user.owner` is a `PrincipalOwner` with the owner’s profile picture. For people, it is null. `locale` is the language the person uses the app in (for an agent, its owner’s): `en`, `pt-BR` or null when none was saved yet.",
            ),
            MeSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .patch(
    "/me",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      // NOTE: An agent's handle is set once, by its owner, when it is created (`POST /agents`), and
      // is not the agent's own to change: a leaked key must not be able to rebrand the agent into
      // something misleading in a mention. Checked before the ledger: a request this refuses never
      // becomes a retryable write, and nothing is read or recorded for it.
      if (principal.user.kind === "AGENT" && body.handle !== undefined) {
        set.status = 403;
        return {
          error: translate(
            "errors.agentHandleFixed",
            "An agent's handle is set when the agent is created and cannot be changed",
          ),
        };
      }
      return profilePatch(
        { principal, request, headers, set, body },
        principal.user.id,
        async (user, tx) => ({
          ...meBody(principal, user, await principalOwnerOf(user, tx)),
          organization: await organizationOfPrincipal(principal, tx),
          locale: await savedLocaleOf(user.ownerId ?? user.id, tx),
        }),
      );
    },
    {
      requireScope: "write",
      body: t.Object({
        name: t.Optional(
          t.Nullable(t.String({ maxLength: NAME_MAX_LENGTH }), {
            description: docText(
              "openapi.principals.profile.name",
              "The profile name. Send `name: null` or a blank name to clear it.",
            ),
          }),
        ),
        handle: t.Optional(
          t.String({
            pattern: HANDLE_SCHEMA_PATTERN,
            description: docText(
              "openapi.principals.profile.handle",
              "The handle must be unique regardless of case and is converted to lowercase. Agents cannot change their own `handle` through this route.",
            ),
            minLength: 2,
            maxLength: HANDLE_MAX_LENGTH,
          }),
        ),
        timezone: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 64,
            description: docText(
              "openapi.principals.profile.timezone",
              "An IANA time zone name. The new time zone is used for `today` and `todayWeekday`.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.principals.updateMyProfile.summary",
            "Update my profile",
          ),
          docText(
            "openapi.principals.updateMyProfile.description",
            "Updates the authenticated person's or agent's profile and returns the same representation as `GET /me`. Omitted fields keep their values. A patch that changes no values records no activity.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.thePrincipalAfterThePatch",
              "The principal, after the patch.",
            ),
            MeSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 404, 409, 422, 503),
    },
  )
  .patch(
    "/me/owner",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      if (principal.user.kind !== "AGENT" || principal.user.ownerId === null) {
        set.status = 403;
        return { error: onlyAnAgentHasAnOwner() };
      }
      // NOTE: declared only to be refused: Elysia drops a field the schema leaves out, so without it
      // a handle would answer 200 and change nothing.
      if (body.handle !== undefined) {
        set.status = 403;
        return {
          error: translate(
            "errors.ownerHandleFixed",
            "An agent cannot change its owner's handle: mentions resolve by it",
          ),
        };
      }
      const { handle: _handle, ...patch } = body;
      return profilePatch(
        { principal, request, headers, set, body: patch },
        principal.user.ownerId,
        async (user, tx) =>
          serializePerson(await getPersonByHandle(user.handle, tx)),
      );
    },
    {
      requireScope: "write",
      body: t.Object(
        {
          name: t.Optional(
            t.Nullable(t.String({ maxLength: NAME_MAX_LENGTH })),
          ),
          timezone: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
          handle: t.Optional(t.String({ maxLength: HANDLE_MAX_LENGTH })),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...doc(
          docText(
            "openapi.principals.updateMyOwnerSProfile.summary",
            "Update my owner's profile",
          ),
          docText(
            "openapi.principals.updateMyOwnerSProfile.description",
            "Lets an agent use its API key to update its owner's name and time zone. The change is attributed to the agent, and the response uses the same representation as `GET /people/:handle`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.thePersonAfterThePatch",
              "The person, after the patch.",
            ),
            PrincipalSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 404, 409, 422, 503),
    },
  )
  .get(
    "/people",
    async ({ query, requirePrincipal }) =>
      serializePeoplePage(
        await searchPeople({
          orgId: (await requirePrincipal()).orgId,
          q: query.q,
          kind: query.kind,
          limit: query.limit,
          offset: query.offset,
        }),
      ),
    {
      requireScope: "read",
      query: PEOPLE_QUERY,
      detail: {
        ...doc(
          docText("openapi.principals.searchPeople.summary", "Search people"),
          docText(
            "openapi.principals.searchPeople.description",
            "Lists active members of the organization and their active agents, with search by name, email, or handle.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.aPageOfPeople",
              "A page of people and agents. Each agent has a `PrincipalOwner` in `owner`, with the owner’s profile picture. For people, `owner` is null.",
            ),
            PeoplePageSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .get(
    "/people/:handle",
    async ({ params, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      try {
        return serializePerson(
          await getPersonByHandle(params.handle, undefined, principal.orgId),
        );
      } catch (error) {
        const refusal = personRefusal(error);
        if (!refusal) throw error;
        set.status = refusal.status;
        return { error: refusal.error };
      }
    },
    {
      requireScope: "read",
      // NOTE: one more than a handle's length, for the `@` a mention writes in front of it.
      params: t.Object({
        handle: t.String({
          minLength: 1,
          maxLength: HANDLE_MAX_LENGTH + 1,
          description: docText(
            "openapi.principals.personHandle",
            "The member's or agent's handle. A leading `@` is accepted.",
          ),
        }),
      }),
      detail: {
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.personByHandleResponse",
              "The profile in `{ id, handle, name, kind, timezone, avatarUrl, owner }`. For an agent, `owner` contains `{ id, handle, name, avatarUrl }` for the person who owns it. For a person, `owner` is null.",
            ),
            PrincipalSchema,
          ),
        }),
        ...doc(
          docText(
            "openapi.principals.aPersonByHandle.summary",
            "A person by handle",
          ),
          docText(
            "openapi.principals.aPersonByHandle.description",
            "Retrieves the profile of an active organization member or one of their agents. To list their tasks, use `GET /people/{handle}/tasks`.",
          ),
        ),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  // NOTE: Key management is the web session's alone (fazer-ai/projects#80, decision 6). These three
  // routes exist so a Bearer or MCP caller gets an explicit 403 ("managed from the web app") rather
  // than a 404 that reads like a missing feature; a leaked key is revoked from the web app. A person
  // holds no key of their own (their agents do, under `/agents/:id/api-keys`), so for the browser
  // session the list is empty and there is nothing to mint or revoke here.
  .get("/me/api-keys", () => ({ data: [] as never[] }), {
    requireSessionScope: "read",
    detail: {
      ...sessionDoc(
        docText("openapi.principals.listMyApiKeys.summary", "List my API keys"),
        docText(
          "openapi.principals.listMyApiKeys.description",
          "Requires a web session and always returns an empty list because people have no personal API keys. List an agent's keys with `GET /agents/:id/api-keys`.",
        ),
      ),
      ...successResponses({
        200: jsonResponse(
          docText(
            "openapi.principals.alwaysAnEmptyList",
            "Always an empty list.",
          ),
          listSchema(t.Never()),
        ),
      }),
    },
    response: errors(401, 403, 503),
  })
  .post("/me/api-keys", ({ set }) => notHere(set), {
    requireSessionScope: "write",
    detail: sessionDoc(
      docText(
        "openapi.principals.mintAPersonalApiKeyGone.summary",
        "Mint a personal API key (gone)",
      ),
      docText(
        "openapi.principals.mintAPersonalApiKeyGone.description",
        "Personal API keys are unavailable. Use `POST /agents/:id/api-keys` to create a key for an agent.",
      ),
    ),
    response: errors(401, 403, 404, 503),
  })
  .delete("/me/api-keys/:id", ({ set }) => notHere(set), {
    requireSessionScope: "write",
    params: t.Object({ id: ApiKeyIdParam }),
    detail: sessionDoc(
      docText(
        "openapi.principals.revokeOneOfMyApiKeys.summary",
        "Revoke one of my API keys (web session only)",
      ),
      docText(
        "openapi.principals.revokeOneOfMyApiKeys.description",
        "A Bearer key or MCP gets 403, its own id included: keys, a leaked one too, are revoked from the web app (`DELETE /agents/:id/api-keys/:keyId`). The browser session has no key of its own and gets 404.",
      ),
    ),
    response: errors(401, 403, 404, 503),
  });

function notHere(set: { status?: number | string }) {
  set.status = 404;
  return { error: translate("errors.apiKeyNotFound", "API key not found") };
}
