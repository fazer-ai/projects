import { t } from "elysia";
import type { Prisma } from "@/../generated/prisma/client";
import { UserKind } from "@/../generated/prisma/enums";
import {
  avatarUrlOf,
  type OwnerView,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import {
  HandleTakenError,
  InvalidHandleError,
  InvalidTimezoneError,
  MAX_PAGINATION_OFFSET,
  PEOPLE_MAX_LIMIT,
  PersonNotFoundError,
  type PersonProfile,
  type PersonSummary,
  type PrincipalUser,
  principalOwnerOf,
  todayIn,
} from "@/api/features/core/principals/principals.service";
import { savedLocaleOf } from "@/api/features/notifications/preferences.service";
import type { Principal } from "@/api/lib/auth";
import { clock } from "@/api/lib/clock";
import { translate } from "@/api/lib/i18n";
import { docText } from "@/api/lib/openapi";
import prisma from "@/api/lib/prisma";
import { weekdayOf } from "@/shared/dates";
import { literalUnion } from "@/shared/literal-union";
import { organizationRoleOf } from "@/shared/organizations";

// NOTE: The response shapes the REST routes and the MCP tools share, so "the same question asked
// through either transport gets the same answer" is a property of the code rather than of care.

export function serializePrincipalUser(
  user: PrincipalUser,
  owner: OwnerView | null,
) {
  return {
    id: user.id.toString(),
    handle: user.handle,
    name: user.name,
    email: user.email,
    kind: user.kind,
    role: user.role,
    timezone: user.timezone,
    // NOTE: For an agent, the human it works for and sees as (fazer-ai/projects#80); null for a
    // human.
    ownerId: user.ownerId?.toString() ?? null,
    avatarUrl: avatarUrlOf(user),
    // NOTE: fazer-ai/projects#337. That human, with their picture, as every other response that
    // carries an agent has it; null for a human.
    owner,
  };
}

// NOTE: The body of `GET /me`, and of a `PATCH /me` that returns the principal as it is after the
// patch. `via` and `scopes` describe the credential of THIS request, not the user, so they always
// come from `principal`; `user` is separate because a patch's response reflects the row right
// after the write, not the (possibly stale) one on `principal`.
export function meBody(
  principal: Principal,
  user: PrincipalUser,
  owner: OwnerView | null,
) {
  // NOTE: The caller's local calendar date, read at the API's clock like every other "today". An
  // agent asked to "list today's tasks" has no other way to know what day it is for the person it
  // works for.
  const today = todayIn(user.timezone, new Date(clock.now().epochMilliseconds));
  return {
    user: serializePrincipalUser(user, owner),
    via: principal.via,
    scopes: principal.scopes,
    today,
    // NOTE: The weekday of THAT date (fazer-ai/projects#183). A client naming it from its own
    // clock said Thursday for a Friday in Kiritimati.
    todayWeekday: weekdayOf(today),
  };
}

// NOTE: fazer-ai/projects#651 (docs/organizations.md, section 9). Where the credential acts: the
// organization of the session, the key or the OAuth grant, with the role there of the person behind
// it (an agent's owner), so an agent can say where it is acting.
export async function organizationOfPrincipal(
  principal: Principal,
  db: Pick<
    Prisma.TransactionClient,
    "organization" | "organizationMember"
  > = prisma,
) {
  const [organization, role] = await Promise.all([
    db.organization.findUnique({
      where: { id: principal.orgId },
      select: { slug: true, name: true, agentInstructions: true },
    }),
    organizationRoleOf(
      db,
      principal.orgId,
      principal.user.ownerId ?? principal.user.id,
    ),
  ]);
  return organization
    ? {
        slug: organization.slug,
        name: organization.name,
        role,
        // NOTE: fazer-ai/projects#1345. The organization's rules for agents, null when it has none:
        // whoami is the first call of every agent, and some clients cut or skip the server's
        // instructions. Never to a key without `read`, which PATCH /me answers too.
        agentInstructions: principal.scopes.includes("read")
          ? organization.agentInstructions
          : null,
      }
    : null;
}

export async function whoamiOf(principal: Principal) {
  const [owner, organization, locale] = await Promise.all([
    principalOwnerOf(principal.user),
    organizationOfPrincipal(principal),
    savedLocaleOf(principal.user.ownerId ?? principal.user.id),
  ]);
  return {
    ...meBody(principal, principal.user, owner),
    organization,
    locale,
  };
}

// NOTE: The person card (fazer-ai/projects#248): who it is, in which timezone, and for an agent
// whose it is. No e-mail: the card and the page name a person, they are not a directory entry.
export function serializePerson(p: PersonProfile) {
  return {
    id: p.id.toString(),
    handle: p.handle,
    name: p.name,
    kind: p.kind,
    timezone: p.timezone,
    avatarUrl: avatarUrlOf(p),
    owner: ownerOf(p),
  };
}

// NOTE: The query of a search of people, `GET /people` and the approvers of a task alike.
export const PEOPLE_QUERY = t.Object({
  q: t.Optional(
    t.String({
      maxLength: 200,
      description: docText(
        "openapi.principals.searchPeople.q",
        "Matches part of a name, email, or handle without regard to case. Omit to list all results for the selected kind.",
      ),
    }),
  ),
  kind: t.Optional(literalUnion(Object.values(UserKind))),
  // NOTE: integers, said so: `t.Numeric` admits `1.5`, and echoing `limit: 1` for a request
  // that asked for 1.5 would be a silent normalization. Same rule as `/changes`.
  limit: t.Optional(
    t.Numeric({ minimum: 1, maximum: PEOPLE_MAX_LIMIT, multipleOf: 1 }),
  ),
  // NOTE: bounded here, not just clamped in the service: Prisma forwards `skip` as given and
  // rejects anything past the safe integer range, so an unbounded offset was a 500 the
  // caller could ask for. Past the bound is a 422 from the schema.
  offset: t.Optional(
    t.Numeric({
      minimum: 0,
      maximum: MAX_PAGINATION_OFFSET,
      multipleOf: 1,
    }),
  ),
});

// NOTE: fazer-ai/projects#1126. The same page, each row with whether that person sees the project.
export function serializePeopleOfProject(
  page: Parameters<typeof serializePeoplePage>[0] & {
    data: Array<PersonSummary & { hasAccess: boolean }>;
  },
) {
  const { data, ...rest } = serializePeoplePage(page);
  return {
    data: data.map((person, index) => ({
      ...person,
      hasAccess: page.data[index]?.hasAccess ?? false,
    })),
    ...rest,
  };
}

export function serializePeoplePage(page: {
  data: PersonSummary[];
  total: number;
  limit: number;
  offset: number;
}) {
  return {
    data: page.data.map((p) => ({
      id: p.id.toString(),
      handle: p.handle,
      name: p.name,
      email: p.email,
      kind: p.kind,
      avatarUrl: avatarUrlOf(p),
      owner: ownerOf(p),
    })),
    total: page.total,
    limit: page.limit,
    offset: page.offset,
  };
}

// NOTE: The one reading of "no such person" for REST and MCP: a handle nobody has, or an account
// that was deactivated.
export function personRefusal(
  error: unknown,
): { status: 404; error: string } | null {
  if (!(error instanceof PersonNotFoundError)) return null;
  return {
    status: 404,
    error: translate("errors.personNotFound", "Person not found"),
  };
}

// NOTE: How a profile PATCH refuses, the same through REST (`PATCH /me`, `PATCH /me/owner`) and the
// MCP's profile tools.
export function profileRefusal(
  error: unknown,
): { status: 409 | 422; error: string } | null {
  if (error instanceof HandleTakenError) {
    return {
      status: 409,
      error: translate("errors.handleTaken", "Handle is already taken"),
    };
  }
  if (error instanceof InvalidHandleError) {
    return {
      status: 422,
      error: translate("errors.invalidHandle", "Invalid handle"),
    };
  }
  if (error instanceof InvalidTimezoneError) {
    return {
      status: 422,
      error: translate("errors.invalidTimezone", "Invalid timezone"),
    };
  }
  return null;
}

// NOTE: `/me/owner` and `/me/owner/photo` answer a browser session with this: a person has no owner.
export const onlyAnAgentHasAnOwner = () =>
  translate(
    "errors.onlyAgentHasOwner",
    "Only an agent's key has an owner to change",
  );
