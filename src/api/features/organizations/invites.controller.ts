import { Elysia, t } from "elysia";
import { OrgRole } from "@/../generated/prisma/enums";
import { OrganizationRefSchema } from "@/api/features/core/principals/principals.schemas";
import {
  acceptInvite,
  InviteClosedError,
  InviteEmailMismatchError,
  InviteNotFoundError,
  previewInvite,
} from "@/api/features/organizations/invites.service";
import { InvitePreviewSchema } from "@/api/features/organizations/organizations.schemas";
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
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). The invite's own routes, named by
// its token, not by an organization: the page `/convite/<token>` reads it before anyone signs in, and
// the person it is for accepts it from a page with no slug.

function refusal(error: unknown, set: { status?: number | string }) {
  if (error instanceof InviteNotFoundError) {
    set.status = 404;
    return { error: translate("errors.inviteNotFound", "Invite not found") };
  }
  if (error instanceof InviteClosedError) {
    set.status = 410;
    return {
      code: `invite_${error.state}`,
      error:
        error.state === "expired"
          ? translate("errors.inviteExpired", "This invite has expired")
          : error.state === "revoked"
            ? translate("errors.inviteRevoked", "This invite was revoked")
            : translate("errors.inviteUsed", "This invite was already used"),
    };
  }
  if (error instanceof InviteEmailMismatchError) {
    set.status = 403;
    return {
      code: "invite_other_email",
      email: error.email,
      error: translate(
        "errors.inviteOtherEmail",
        "This invite is for {{email}}. Sign in with that address to accept it.",
        { email: error.email },
      ),
    };
  }
  throw error;
}

const TokenParam = t.Object({ token: t.String({ maxLength: 128 }) });

// NOTE: a refusal of the invite itself, which the page tells apart by `code`; the address it is for
// rides along, masked, when the signed-in person is someone else. Declared, since Elysia keeps only
// the fields a status's schema names, and checks every answer of that status against it.
const InviteRefusal = (description: string) =>
  t.Object(
    {
      error: t.String(),
      // NOTE: optional, since the guard's own 403 (a key instead of a session) carries none.
      code: t.Optional(t.String()),
      email: t.Optional(t.String()),
    },
    { description },
  );

export const invitesController = new Elysia({
  prefix: "/auth/invites",
  tags: ["Organizations"],
})
  .use(authPlugin)
  .get(
    "/:token",
    async ({ params, set }) => {
      try {
        return await previewInvite(params.token);
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      params: TokenParam,
      detail: {
        ...doc(
          docText(
            "openapi.organizations.readAnInvite.summary",
            "Read an invite",
          ),
          docText(
            "openapi.organizations.readAnInvite.description",
            "What the invite's page shows to whoever holds the link, signed in or not: the organization, who invited, the role, the address it is for (masked) and its `state` (`open`, `expired`, `revoked`, `accepted`). 404 for a token no invite has.",
          ),
        ),
        security: [],
        ...successResponses({
          200: jsonResponse(
            docText("openapi.organizations.theInvite", "The invite."),
            InvitePreviewSchema,
          ),
        }),
      },
      response: errors(404, 503),
    },
  )
  .post(
    "/:token/accept",
    async ({ params, getAuthUser, set }) => {
      const user = await getAuthUser();
      if (!user)
        throw new Error("accept on a route without requireSessionPerson");
      try {
        return await acceptInvite(params.token, user);
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionPerson: true,
      params: TokenParam,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.organizations.acceptAnInvite.summary",
            "Accept an invite",
          ),
          docText(
            "openapi.organizations.acceptAnInvite.description",
            "Accepts an organization invitation and consumes its token. Sign in with the verified email address the invitation was sent to. If you already belong to the organization, you keep whichever role grants more access.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.organizations.theOrganizationJoined",
              "Returns `{ organization: { id, slug, name }, role }` for the membership.",
            ),
            t.Object({
              organization: OrganizationRefSchema,
              role: literalUnion(Object.values(OrgRole)),
            }),
          ),
        }),
      },
      response: {
        ...errors(401, 404, 503),
        403: InviteRefusal(
          docText(
            "openapi.organizations.theInviteIsForAnother",
            "The invite is for another address (`invite_other_email`, with `email` masked), or its organization is suspended (`organization_suspended`).",
          ),
        ),
        410: InviteRefusal(
          docText(
            "openapi.organizations.theInviteAdmitsNobodyAny",
            "The invite admits nobody any more: `invite_expired`, `invite_revoked` or `invite_accepted`.",
          ),
        ),
      },
    },
  );
