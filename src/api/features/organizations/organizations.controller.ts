import { Elysia, t } from "elysia";
import {
  agentInstructionsRefusal,
  getAgentInstructions,
  setAgentInstructions,
} from "@/api/features/organizations/agent-instructions.service";
import {
  AlreadyMemberError,
  createInvite,
  InviteForbiddenError,
  InviteNotFoundError,
  listInvites,
  revokeInvite,
} from "@/api/features/organizations/invites.service";
import { organizationInputRefusal } from "@/api/features/organizations/organization-input";
import {
  AgentInstructionsSchema,
  OrganizationInviteSchema,
  OrganizationMemberSchema,
  OrganizationSchema,
  OrganizationSummarySchema,
} from "@/api/features/organizations/organizations.schemas";
import {
  claimNamingOffer,
  createOrganizationFor,
  getOrganization,
  LastOwnerError,
  listMembers,
  MemberNotFoundError,
  myOrganizations,
  ORGANIZATION_NAME_MAX_LENGTH,
  OrganizationCreationDisabledError,
  OrganizationForbiddenError,
  removeOrganizationMember,
  setLastOrganization,
  updateMemberRole,
  updateOrganization,
} from "@/api/features/organizations/organizations.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { listSchema, nullableString } from "@/api/lib/response-schemas";
import { parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import { EMAIL_MAX_LENGTH } from "@/shared/text-limits";

const ROLES = ["owner", "admin", "member"] as const;
// NOTE: fazer-ai/projects#650. Ownership is transferred, never invited (docs/organizations.md, 8.3).
const INVITE_ROLES = ["admin", "member"] as const;

function refusal(error: unknown, set: { status?: number | string }) {
  if (error instanceof OrganizationCreationDisabledError) {
    set.status = 404;
    return {
      error: translate(
        "errors.organizationCreationOff",
        "This instance does not create organizations",
      ),
    };
  }
  if (error instanceof InviteForbiddenError) {
    set.status = 403;
    return {
      error: translate(
        "errors.organizationAdminOnly",
        "Only an owner or admin of the organization can do this",
      ),
    };
  }
  if (error instanceof InviteNotFoundError) {
    set.status = 404;
    return { error: translate("errors.inviteNotFound", "Invite not found") };
  }
  if (error instanceof AlreadyMemberError) {
    set.status = 409;
    return {
      error: translate(
        "errors.alreadyMember",
        "This person is already a member of the organization",
      ),
    };
  }
  if (error instanceof OrganizationForbiddenError) {
    set.status = 403;
    return {
      error:
        error.reason === "not_owner"
          ? translate(
              "errors.organizationOwnerOnly",
              "Only an owner of the organization can do this",
            )
          : translate(
              "errors.organizationAdminOnly",
              "Only an owner or admin of the organization can do this",
            ),
    };
  }
  if (error instanceof MemberNotFoundError) {
    set.status = 404;
    return { error: translate("errors.memberNotFound", "Member not found") };
  }
  if (error instanceof LastOwnerError) {
    set.status = 409;
    return {
      error: translate(
        "errors.lastOwner",
        "The organization would be left with no active owner",
      ),
    };
  }
  const rules = agentInstructionsRefusal(error);
  if (rules) {
    set.status = rules.status;
    return { error: rules.error, ...rules.extra };
  }
  const refused = organizationInputRefusal(error);
  if (refused) {
    set.status = refused.status;
    return { error: refused.error };
  }
  throw error;
}

const UserIdParam = t.Object({ userId: t.String() });

function memberId(raw: string): bigint {
  const id = parseId(raw);
  if (id === null) throw new MemberNotFoundError();
  return id;
}

const ORGANIZATION_NOTE = docText(
  "openapi.organizations.theOrganizationTheRequestActs",
  "Returns the organization selected for the request. With a session, select it using `X-Organization` or `org`. An API key or OAuth token selects its own organization.",
);

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 8.2). Reading is any credential's
// (`read`); changing the organization or its members is the person's, in the browser: a key that
// can add or promote members is a takeover.
// NOTE: for a route behind `requireSessionPerson`, which already answered 401 without one.
async function sessionPerson(
  getAuthUser: () => Promise<{ id: bigint } | null>,
): Promise<{ id: bigint }> {
  const user = await getAuthUser();
  if (!user)
    throw new Error("sessionPerson() on a route without requireSessionPerson");
  return user;
}

export const organizationsController = new Elysia({
  prefix: "/v1",
  tags: ["Organizations"],
})
  .use(authPlugin)
  .get(
    "/organization",
    async ({ requirePrincipal }) => getOrganization(await requirePrincipal()),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.organizations.getTheCurrentOrganization.summary",
            "Get the current organization",
          ),
          ORGANIZATION_NOTE,
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.organizations.currentOrganization",
              "The selected organization in `{ id, slug, name, role }`. The `role` is the caller’s role or, for an agent, its owner’s role.",
            ),
            OrganizationSchema,
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  .patch(
    "/organization",
    async ({ requirePrincipal, body, set }) => {
      try {
        return await updateOrganization(await requirePrincipal(), body);
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionScope: "write",
      body: t.Object({
        name: t.Optional(
          t.String({ minLength: 1, maxLength: ORGANIZATION_NAME_MAX_LENGTH }),
        ),
        slug: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.renameTheOrganizationOrChangeIts.summary",
            "Rename the organization or change its address",
          ),
          docText(
            "openapi.organizations.renameTheOrganizationOrChangeIts.description",
            "Lets an owner or admin rename the organization or change its address. Changing the address immediately invalidates links that use the old slug and makes that slug available for any organization to claim.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.organizations.theOrganization",
              "The organization.",
            ),
            OrganizationSchema,
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 422, 503),
    },
  )
  // NOTE: fazer-ai/projects#1345. Unlike the name and the members, a key writes these: `admin` with an
  // owner or admin behind it, as the scheduled deletion and the organization's export take.
  .get(
    "/organization/agent-instructions",
    async ({ requirePrincipal }) =>
      getAgentInstructions(await requirePrincipal()),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.organizations.getTheInstructionsForAgents.summary",
            "Get the organization's instructions for agents",
          ),
          docText(
            "openapi.organizations.getTheInstructionsForAgents.description",
            "The rules the MCP server sends to every agent working in the organization. Any member can read them.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.organizations.theInstructionsForAgents",
              "`text` is markdown, empty when there are no instructions. `maxLength` is the most characters it takes. `updatedAt` and `updatedBy` say when it last changed and by whom, null if it never did.",
            ),
            AgentInstructionsSchema,
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  .put(
    "/organization/agent-instructions",
    async ({ requirePrincipal, body, set }) => {
      try {
        const { after } = await setAgentInstructions(
          await requirePrincipal(),
          body.text,
          body.ifUpdatedAt,
        );
        return after;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireScope: "admin",
      body: t.Object({
        text: t.String({
          description: docText(
            "openapi.organizations.setTheInstructionsForAgents.text",
            "The whole text, in markdown, at most 2,000 characters. Empty or only white space removes the instructions.",
          ),
        }),
        ifUpdatedAt: t.Optional(
          t.Nullable(
            t.String({
              maxLength: 64,
              description: docText(
                "openapi.organizations.setTheInstructionsForAgents.ifUpdatedAt",
                "The `updatedAt` you read, null included, to write only if nobody changed the text since. If somebody did, the request returns 409 with `current` and writes nothing.",
              ),
            }),
          ),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.organizations.setTheInstructionsForAgents.summary",
            "Replace the organization's instructions for agents",
          ),
          docText(
            "openapi.organizations.setTheInstructionsForAgents.description",
            "Lets an owner or admin replace the text. An agent gets the new one in its next session.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.organizations.theSavedInstructions",
              "The saved instructions, as the GET returns them.",
            ),
            AgentInstructionsSchema,
          ),
        }),
      },
      response: {
        ...errors(400, 401, 403, 404, 422, 503),
        409: t.Object(
          {
            error: t.String(),
            current: t.Optional(
              t.Unknown({
                description: docText(
                  "openapi.organizations.theInstructionsNow",
                  "With `ifUpdatedAt`, when the text changed since: the instructions as they are now, as the GET returns them.",
                ),
              }),
            ),
          },
          {
            description: docText(
              "openapi.organizations.theInstructionsChanged",
              "Conflict: the instructions changed since `ifUpdatedAt`, with `current`.",
            ),
          },
        ),
      },
    },
  )
  // NOTE: fazer-ai/projects#851. The suggestion after a Cloud sign-up, spent by the first page that asks.
  .post(
    "/organization/naming-offer",
    async ({ requirePrincipal }) => ({
      offer: await claimNamingOffer(await requirePrincipal()),
    }),
    {
      requireSessionScope: "write",
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.spendTheSuggestionToNameThe.summary",
            "Spend the suggestion to name the organization",
          ),
          docText(
            "openapi.organizations.spendTheSuggestionToNameThe.description",
            "Consumes the one-time prompt for the organization owner to choose a name and address after Cloud signup. Only the owner's first call returns `offer: true`, across all devices. Use `PATCH /organization` to apply the changes.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.organizations.whetherToShowTheSuggestion",
              "Returns `{ offer: boolean }`. Calls by anyone other than the owner and calls after the offer was consumed return `offer: false`.",
            ),
            t.Object({ offer: t.Boolean() }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  .get(
    "/organization/members",
    async ({ requirePrincipal }) => ({
      data: await listMembers(await requirePrincipal()),
    }),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.organizations.listTheOrganizationSMembers.summary",
            "List the organization's members",
          ),
          docText(
            "openapi.organizations.listTheOrganizationSMembers.description",
            "Every member with their role (`owner`, `admin`, `member`) and their agents, owners first. The e-mail only for an owner or admin.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.organizations.theMembers", "The members."),
            listSchema(OrganizationMemberSchema),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  .patch(
    "/organization/members/:userId",
    async ({ requirePrincipal, params, body, set }) => {
      try {
        const member = await updateMemberRole(
          await requirePrincipal(),
          memberId(params.userId),
          body.role,
        );
        if (!member) throw new MemberNotFoundError();
        return member;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionScope: "write",
      params: UserIdParam,
      body: t.Object({ role: literalUnion(ROLES) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.changeAMemberSRole.summary",
            "Change a member's role",
          ),
          docText(
            "openapi.organizations.changeAMemberSRole.description",
            "An owner or admin changes roles below owner; making or unmaking an owner is an owner's. 409 when it would leave the organization with no active owner.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.organizations.theMember", "The member."),
            OrganizationMemberSchema,
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 422, 503),
    },
  )
  .delete(
    "/organization/members/:userId",
    async ({ requirePrincipal, params, set }) => {
      try {
        await removeOrganizationMember(
          await requirePrincipal(),
          memberId(params.userId),
        );
        set.status = 204;
        return null;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionScope: "write",
      params: UserIdParam,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.removeAMemberOrLeave.summary",
            "Remove a member, or leave",
          ),
          docText(
            "openapi.organizations.removeAMemberOrLeave.description",
            "Lets members leave and owners or admins remove others. Only an owner can remove another owner. Removing a membership revokes the member's agents' API keys and OAuth grants for the organization and ends review requests involving that member.",
          ),
        ),
        ...successResponses({
          204: { description: docText("openapi.common.removed", "Removed.") },
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  // NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). Invites are an owner's or
  // admin's, on the web session only, like the members: a key that could invite would be a takeover.
  .get(
    "/organization/invites",
    async ({ requirePrincipal, set }) => {
      try {
        return { data: await listInvites(await requirePrincipal()) };
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionScope: "read",
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.listTheOrganizationSOpenInvites.summary",
            "List the organization's open invites",
          ),
          docText(
            "openapi.organizations.listTheOrganizationSOpenInvites.description",
            "An owner or admin. Every invite neither accepted nor revoked, the last sent first, an expired one marked `expired` (it holds no seat and admits nobody until it is sent again).",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.organizations.theInvites", "The invites."),
            listSchema(OrganizationInviteSchema),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  .post(
    "/organization/invites",
    async ({ requirePrincipal, body, set }) => {
      try {
        const sent = await createInvite(await requirePrincipal(), body);
        set.status = 201;
        return sent;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionScope: "write",
      body: t.Object({
        email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
        role: literalUnion(INVITE_ROLES),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.inviteSomeoneByEMail.summary",
            "Invite someone by e-mail",
          ),
          docText(
            "openapi.organizations.inviteSomeoneByEMail.description",
            "Lets an owner or admin send a single-use invitation valid for seven days. Reinviting an address with an open invitation replaces the link and restarts the seven-day period. Open invitations for owners, admins and members reserve a seat.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.organizations.theInviteWithDelivery",
              "The invitation with `delivery` set to `sent`, `failed` if the provider refused the message, or `disabled` if email is not configured. When delivery is `failed` or `disabled`, this response includes the invitation URL in `link`.",
            ),
            t.Object({
              invite: OrganizationInviteSchema,
              delivery: literalUnion(["sent", "failed", "disabled"]),
              link: nullableString,
            }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 422, 503),
    },
  )
  .delete(
    "/organization/invites/:id",
    async ({ requirePrincipal, params, set }) => {
      try {
        const id = parseId(params.id);
        if (id === null) throw new InviteNotFoundError();
        await revokeInvite(await requirePrincipal(), id);
        set.status = 204;
        return null;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionScope: "write",
      params: t.Object({ id: t.String() }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.revokeAnInvite.summary",
            "Revoke an invite",
          ),
          docText(
            "openapi.organizations.revokeAnInvite.description",
            "An owner or admin. The link stops admitting anyone and the invite's seat is free again. 404 for an invite already accepted or revoked.",
          ),
        ),
        ...successResponses({
          204: { description: docText("openapi.common.revoked", "Revoked.") },
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  // NOTE: the person's own memberships, read without a session organization: someone outside
  // organization 1 asks from a page with no slug (the verifier's s16 on #771).
  .get(
    "/me/organizations",
    async ({ getAuthUser }) =>
      myOrganizations((await sessionPerson(getAuthUser)).id),
    {
      requireSessionPerson: true,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.listMyOrganizations.summary",
            "List my organizations",
          ),
          docText(
            "openapi.organizations.listMyOrganizations.description",
            "Every organization the signed-in person is in, with their role, and the one they switched to last (`lastOrganizationId`).",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.organizations.theOrganizations",
              "The organizations.",
            ),
            t.Object({
              data: t.Array(OrganizationSummarySchema),
              lastOrganizationId: nullableString,
            }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 503),
    },
  )
  // NOTE: fazer-ai/projects#651 (docs/organizations.md, section 8.2). The person's, in the browser,
  // like the rest of what changes who is in an organization: a key never creates one.
  .post(
    "/organizations",
    async ({ getAuthUser, body, set }) => {
      const person = await sessionPerson(getAuthUser);
      try {
        const created = await createOrganizationFor(person.id, body);
        set.status = 201;
        return created;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionPerson: true,
      body: t.Object({
        name: t.Optional(t.String({ maxLength: ORGANIZATION_NAME_MAX_LENGTH })),
        slug: t.Optional(t.String({ maxLength: 64 })),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.createAnOrganization.summary",
            "Create an organization",
          ),
          docText(
            "openapi.organizations.createAnOrganization.description",
            "Creates an organization with a default workflow and makes the signed-in person its owner. Available with `ORGANIZATIONS_MODE=multi`.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.organizations.createdOrganization",
              "The created organization in `{ id, slug, name, role }`. Its app address is `/<slug>`.",
            ),
            t.Object({
              id: t.String(),
              slug: t.String(),
              name: t.String(),
              role: t.Literal("owner"),
            }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 422, 503),
    },
  )
  .put(
    "/me/last-organization",
    async ({ getAuthUser, body, set }) => {
      const person = await sessionPerson(getAuthUser);
      const done = await setLastOrganization(person.id, body.slug);
      if (!done) {
        set.status = 404;
        return {
          error: translate(
            "errors.organizationNotFound",
            "Organization not found",
          ),
        };
      }
      set.status = 204;
      return null;
    },
    {
      requireSessionPerson: true,
      body: t.Object({ slug: t.String({ minLength: 1, maxLength: 64 }) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.rememberTheOrganizationISwitchedTo.summary",
            "Remember the organization I switched to",
          ),
          docText(
            "openapi.organizations.rememberTheOrganizationISwitchedTo.description",
            "Remembers the selected organization so the app opens it the next time you visit an address that doesn't specify an organization.",
          ),
        ),
        ...successResponses({
          204: { description: docText("openapi.common.kept", "Kept.") },
        }),
      },
      response: errors(400, 401, 403, 404, 409, 422, 503),
    },
  );
