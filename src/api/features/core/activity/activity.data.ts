import type {
  ActorVia as PrismaActorVia,
  EntityType as PrismaEntityType,
} from "@/../generated/prisma/client";
import {
  currentActorKeyId,
  currentActorOAuthClientId,
} from "@/api/lib/actor-key";
import type { ActivityActionOf } from "@/shared/activity";

// NOTE: The row an activity becomes, with nothing else: no Prisma singleton, no app config.
// `activity.service.ts` writes it, and the attachments server write (`attachments.server-write.ts`)
// writes the same row with whatever client it is handed (Codex r12 on #234).

export type ActivityEntityType = PrismaEntityType;
export type ActorVia = PrismaActorVia;

// NOTE: The action is one of the vocabulary's for that entity type (`src/shared/activity.ts`,
// fazer-ai/projects#278): an action no list names fails to type-check here, and the task feed is
// exhaustive over the TASK list, so a new one cannot reach a screen without its sentence.
export type RecordActivityInput = (
  | {
      [E in Exclude<ActivityEntityType, "USER">]: {
        entityType: E;
        action: ActivityActionOf<E>;
        orgId: bigint;
      };
    }[Exclude<ActivityEntityType, "USER">]
  | { entityType: "USER"; action: OrganizationUserAction; orgId: bigint }
  // NOTE: An identity action names no organization: there is none to pass, and none is stored.
  | { entityType: "USER"; action: IdentityUserAction; orgId?: null }
) & {
  entityId: bigint;
  // NOTE: fazer-ai/projects#647: a TASK or PROJECT entity's number, for a writer that records the
  // activity after the row is gone (the purge). Left out, the database reads it from the row.
  entityNumber?: bigint;
  actorId: bigint | null;
  actorVia: ActorVia;
  before?: unknown;
  after?: unknown;
  meta?: unknown;
};

// NOTE: Which `USER` actions are about the identity itself (a profile, a photo, an agent's name),
// which no one organization owns, and which are about something of one organization recorded on a
// person (a key: its payload names the key, its scopes and its prefix, and an agent shared by two
// organizations must not show one's administrators the other's keys). docs/organizations.md, section
// 3.1. Every other entity type is always its organization's. The `Record` makes a `USER` action
// added to the vocabulary without a line here fail `tsc`, and `activity-org.test.ts` fails on one
// too.
export const USER_ACTION_SCOPE = {
  "user.created": "identity",
  "user.updated": "identity",
  "agent.created": "identity",
  "agent.updated": "identity",
  "api_key.created": "organization",
  "api_key.revoked": "organization",
  // NOTE: fazer-ai/projects#650. A person joined the organization through an invite.
  "member.joined": "organization",
} as const satisfies Record<
  ActivityActionOf<"USER">,
  "identity" | "organization"
>;

type UserActionScope = typeof USER_ACTION_SCOPE;
type IdentityUserAction = {
  [A in keyof UserActionScope]: UserActionScope[A] extends "identity"
    ? A
    : never;
}[keyof UserActionScope];
type OrganizationUserAction = Exclude<
  ActivityActionOf<"USER">,
  IdentityUserAction
>;

// NOTE: The organization the row is stored with: the input's, or null for an identity action. Read
// from the table above at run time too, so a cast that slipped an organization onto an identity
// action still stores none.
export function activityOrgId(input: RecordActivityInput): bigint | null {
  if (
    input.entityType === "USER" &&
    USER_ACTION_SCOPE[input.action] === "identity"
  ) {
    return null;
  }
  return input.orgId ?? null;
}

export function activityData(
  input: RecordActivityInput,
): Record<string, unknown> {
  return {
    entityType: input.entityType,
    entityId: input.entityId,
    ...(input.entityNumber !== undefined && {
      entityNumber: input.entityNumber,
    }),
    orgId: activityOrgId(input),
    actorId: input.actorId,
    actorVia: input.actorVia,
    // NOTE: Only for what the key's holder did through it; SYSTEM side effects of the same request
    // (an Inbox created on the way) are the app's, not the key's.
    actorKeyId:
      input.actorVia === "API_KEY" || input.actorVia === "MCP"
        ? currentActorKeyId()
        : null,
    // NOTE: An OAuth token opens the MCP server and, since fazer-ai/projects#455, the REST API.
    actorOAuthClientId:
      input.actorVia === "API_KEY" || input.actorVia === "MCP"
        ? currentActorOAuthClientId()
        : null,
    action: input.action,
    before: toJson(input.before),
    after: toJson(input.after),
    meta: toJson(input.meta),
  };
}

function toJson(value: unknown) {
  return value === undefined ? undefined : (value as never);
}
