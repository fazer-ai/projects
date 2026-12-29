import { Prisma } from "@/../generated/prisma/client";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { entitlementsOf } from "@/api/features/plans/plans";
import { seatUsage } from "@/api/features/plans/seats";
import type { Principal } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";

// The organization's usage against its limits (fazer-ai/projects#697 and #804, docs/saas.md, section
// 4.5), for Settings → Usage, which every member sees: seats, storage, the agents of the member who has
// the most, and the requests of the last 30 days against the request budget, which is one per person.
// Every member sees their OWN requests (their agents', as the person who owns them); an owner or
// admin of the organization also sees the list per person, through any credential of theirs: the
// person's role decides, not the credential's scope, since the list is a read of counts and an agent
// reads what its person reads. Read as the app role in the caller's organization, so row-level
// security keeps it to that organization's rows.

export const USAGE_DAYS = 30;

const DAY_MS = 24 * 60 * 60_000;

// NOTE: the UTC dates of the last `USAGE_DAYS` days, oldest first, today last: the fold counts by the
// window's UTC date, so the screen asks for the same days.
export function usageDays(now: Date): string[] {
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return Array.from({ length: USAGE_DAYS }, (_, i) =>
    new Date(today - (USAGE_DAYS - 1 - i) * DAY_MS).toISOString().slice(0, 10),
  );
}

// NOTE: fazer-ai/projects#843. The storage alone, for the banner over the app and the screens that ask
// whether the organization has a limit at all: the whole usage counts requests per person.
export async function organizationStorage(orgId: bigint) {
  const [{ storageBytes: allowed }, organization] = await Promise.all([
    entitlementsOf(orgId, prisma),
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { storageBytes: true },
    }),
  ]);
  return {
    usedBytes: Number(organization?.storageBytes ?? 0n),
    allowedBytes: allowed === null ? null : Number(allowed),
  };
}

interface DayCount {
  requests: number;
  refused: number;
}

export async function organizationUsage(
  principal: Principal,
  now = new Date(),
) {
  const orgId = principal.orgId;
  const personId = visibilityUserIdOf(principal);
  const seesEveryone = isOrganizationAdmin(
    await organizationRoleOf(prisma, orgId, personId),
  );
  const entitlements = await entitlementsOf(orgId);
  const days = usageDays(now);
  const since = new Date(`${days[0]}T00:00:00Z`);
  const [organization, seats, agents, perDay] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { storageBytes: true },
    }),
    // NOTE: the same count the seat rule takes (section 3.2): owners, admins and members, and the open
    // invites for those roles, which hold a seat until they are answered or expire.
    seatUsage(prisma, orgId),
    // NOTE: the live agents of the member who owns the most; an agent is its person's across the
    // instance (section 3.5), so it counts wherever its person is a member.
    prisma.$queryRaw<Array<{ highest: number }>>(Prisma.sql`
      SELECT COALESCE(max(n), 0)::int AS highest FROM (
        SELECT count(*) AS n FROM users a
        JOIN organization_members m ON m.user_id = a.owner_id AND m.org_id = ${orgId}
        WHERE a.kind = 'AGENT' AND a.deactivated_at IS NULL
        GROUP BY a.owner_id
      ) per_owner
    `),
    // NOTE: the folded days and the minutes the fold has not reached yet (at most the last two or
    // three, so today is current rather than a few minutes behind), in ONE statement: the fold moves a
    // window from one table to the other in a transaction, and two reads with a snapshot each could
    // see it in neither or in both (Codex r1 on #787). Only the caller's own rows unless the caller
    // sees everyone.
    prisma.$queryRaw<
      Array<{ userId: bigint; day: string; requests: bigint; refused: bigint }>
    >(Prisma.sql`
      SELECT user_id AS "userId", day, sum(requests)::bigint AS requests,
             sum(refused)::bigint AS refused FROM (
        SELECT d.user_id, to_char(d.day, 'YYYY-MM-DD') AS day, d.requests, d.refused
        FROM request_usage_daily d
        WHERE d.org_id = ${orgId} AND d.day >= ${since}::date
          AND (${seesEveryone} OR d.user_id = ${personId})
        UNION ALL
        SELECT w.user_id, to_char((w.window_start AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD'),
               w.count::bigint, w.refused::bigint
        FROM request_windows w
        WHERE w.org_id = ${orgId}
          AND (${seesEveryone} OR w.user_id = ${personId})
      ) both_tables
      WHERE day >= ${days[0]}
      GROUP BY user_id, day
    `),
  ]);
  const byPerson = new Map<bigint, Map<string, DayCount>>();
  for (const row of perDay) {
    const person = byPerson.get(row.userId) ?? new Map<string, DayCount>();
    const current = person.get(row.day) ?? { requests: 0, refused: 0 };
    person.set(row.day, {
      requests: current.requests + Number(row.requests),
      refused: current.refused + Number(row.refused),
    });
    byPerson.set(row.userId, person);
  }
  const daysOf = (counts: Map<string, DayCount> | undefined) =>
    days.map((day) => ({
      day,
      requests: counts?.get(day)?.requests ?? 0,
      refused: counts?.get(day)?.refused ?? 0,
    }));
  return {
    plan: entitlements.plan,
    seats: {
      occupied: seats.occupied,
      reserved: seats.reserved,
      allowed: entitlements.seats,
    },
    storage: {
      usedBytes: Number(organization?.storageBytes ?? 0n),
      allowedBytes:
        entitlements.storageBytes === null
          ? null
          : Number(entitlements.storageBytes),
    },
    agents: {
      highestPerPerson: agents[0]?.highest ?? 0,
      allowedPerPerson: entitlements.agentsPerPerson,
    },
    requests: {
      // NOTE: the budget of ONE person per minute (fazer-ai/projects#804), null for none.
      perMinutePerPerson: entitlements.requestsPerMinutePerPerson,
      // NOTE: the caller's own requests: their agents', counted as the person who owns them.
      days: daysOf(byPerson.get(personId)),
      // NOTE: null unless the caller sees everyone; then every person with a request in the 30 days,
      // most requests first.
      people: seesEveryone ? await peopleUsage(orgId, byPerson, daysOf) : null,
    },
  };
}

async function peopleUsage(
  orgId: bigint,
  byPerson: Map<bigint, Map<string, DayCount>>,
  daysOf: (
    counts: Map<string, DayCount> | undefined,
  ) => Array<{ day: string; requests: number; refused: number }>,
) {
  const ids = [...byPerson.keys()];
  if (ids.length === 0) return [];
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      handle: true,
      name: true,
      organizationMemberships: { where: { orgId }, select: { role: true } },
    },
  });
  const byId = new Map(users.map((user) => [user.id, user]));
  return ids
    .map((id) => {
      const counts = byPerson.get(id);
      const perDay = daysOf(counts);
      const user = byId.get(id);
      return {
        id: id.toString(),
        handle: user?.handle ?? null,
        name: user?.name ?? null,
        // NOTE: null when the person is no longer a member: their requests stay counted.
        role: user?.organizationMemberships[0]?.role ?? null,
        requests: perDay.reduce((sum, day) => sum + day.requests, 0),
        refused: perDay.reduce((sum, day) => sum + day.refused, 0),
        refusedDays: perDay.filter((day) => day.refused > 0).length,
        days: perDay,
      };
    })
    .sort((a, b) => b.requests - a.requests || a.id.localeCompare(b.id));
}
