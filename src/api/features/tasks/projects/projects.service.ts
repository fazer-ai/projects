import {
  Prisma,
  type ProjectKind,
  type UserKind,
} from "@/../generated/prisma/client";
import {
  type ActorVia,
  activitiesLast,
  type RecordActivityInput,
  recordActivities,
  recordActivity,
  registerFormerViewers,
  registerPayloadFilter,
  registerVisibleEntities,
  type serializeActivity,
} from "@/api/features/core/activity/activity.service";
import {
  ACTIVE_USER_WHERE,
  memberCount,
} from "@/api/features/core/principals/active-user";
import {
  type PhotoHolder,
  publishStaged,
  retire,
  type StagedPhoto,
  stagePhoto,
  storePhoto,
} from "@/api/features/core/principals/photos.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import {
  type ProjectAudience,
  type ProjectChangeAction,
  publishProjectChange,
  publishTaskChange,
} from "@/api/features/realtime/realtime.service";
import { PROJECT_TREE_LOCK_KEY } from "@/api/features/tasks/projects/projects.lock";
import {
  isProjectAdmin,
  nextSortOrder,
  normalizeColor,
  planSiblingOrder,
  resolveMembers,
  SORT_STEP,
  sortOrderAt,
} from "@/api/features/tasks/projects/projects.rules";
// NOTE: fazer-ai/projects#259. The same deliberate cycle as the tasks service below: only touched
// inside function bodies.
import { settleProjectReviews } from "@/api/features/tasks/reviews/reviews.service";
import {
  countOpenTasksByProject,
  deleteAllFromProject,
  moveAllFromProject,
  movedTaskActivities,
  projectsWithClosedTasks,
  type TaskChange,
  type TaskEvent,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { PERSONAL_PROJECT_TITLE } from "@/shared/personal-project";
import {
  isProjectEmoji,
  type ProjectIcon,
  type ProjectIconInput,
  projectIconOf,
} from "@/shared/project-icon";
import { treeOrder } from "@/shared/project-tree-order";

export { PROJECT_TREE_LOCK_KEY };

// NOTE: A guard, not a limit anyone reaches: the tree cannot hold a cycle (the CHECKs and the lock
// above prevent it), and this keeps a recursive walk finite even over a corrupted row.
const MAX_TREE_DEPTH = 1000;

// NOTE: PostgreSQL's `integer` ceiling, which `sortOrder` (and PATCH's `sortOrder` body field) is
// bound by. See `reserveSiblingOrders`.
const POSTGRES_INT32_MAX = 2_147_483_647;

// NOTE: What decides what a principal can see: the person, and whether the credential carries the
// admin scope (see `isProjectAdmin`). Every read and every lookup inside a write goes through this.
// `userId` is who ACTS (authorship, activity actor); `visibleAs` is whose eyes it sees through,
// which for an agent is its owner (fazer-ai/projects#80) and for a human is themselves. Privacy,
// ownership of projects and saved views, and the Inbox all read `visibleAs`.
export interface ProjectViewer {
  userId: bigint;
  visibleAs: bigint;
  isAdmin: boolean;
  // NOTE: The principal's organization, which every write stamps on its rows (`org_id`).
  orgId: bigint;
  // NOTE: fazer-ai/projects#1237. Whether the credential may read the person's agent sessions,
  // which their own routes gate on `read`; a task a write-only key gets back carries none. Absent
  // is no, so a viewer built for a job or a review never reads them.
  readsAgentSessions?: boolean;
}

export function viewerOf(principal: Principal): ProjectViewer {
  return {
    userId: principal.user.id,
    visibleAs: visibilityUserIdOf(principal),
    isAdmin: isProjectAdmin(principal.scopes),
    orgId: principal.orgId,
    readsAgentSessions: principal.scopes.includes("read"),
  };
}

export interface ProjectActor {
  viewer: ProjectViewer;
  via: ActorVia;
}

function reviewActor(actor: ProjectActor) {
  return {
    userId: actor.viewer.userId,
    visibleAs: actor.viewer.visibleAs,
    via: actor.via,
    orgId: actor.viewer.orgId,
  };
}

// NOTE: Privacy alone, ignoring deletion. A public project is visible to every active user (every
// principal is one: deactivated users never resolve); a private one to its owner, its members and
// an admin. The Inbox is the exception to the last rule: it is personal by definition, so not even
// an admin sees someone else's, and a tree that listed every person's Inbox would be noise.
//
// NOTE: The owner branch is null-safe ON PURPOSE. `ownerId` is nullable in the schema, and SQL's
// `owner_id = $1` is NULL, not false, for a row with no owner: harmless where this predicate is
// used directly (a plain `OR` of some real conditions still excludes the row when every branch is
// null or false), but a caller that NEGATES this whole predicate (the feed once built its exclusion
// list that way) gets De Morgan turning that one NULL branch into a NULL for the WHOLE clause unless
// another branch is definitely false. A private, ownerless project invisible to everyone else would
// then vanish from `NOT privacyWhere` too (`WHERE NULL` excludes a row, same as `WHERE false`), and
// its activity would leak into `/changes` for a viewer whose own `GET` on it 404s. `IS NOT NULL`
// is null-safe (always true or false, never null), so AND-ing it in front makes this branch FALSE,
// not NULL, whenever there is no owner to compare against.
//
// NOTE: "Public" and "its people" read the project's access chain (`ProjectAccessPath`, fazer-ai/
// projects#204): a project is public when no project in its chain is private, which can only mean
// the chain climbed to a public root; and its people are the owner and the members of every project
// in the chain, so whoever sees a parent sees every child that inherits from it. The public branch
// also requires the chain's own row (depth 0): a project with no chain at all is never public, so a
// missing chain fails closed instead of exposing the project.
export function privacyWhere(viewer: ProjectViewer): Prisma.ProjectWhereInput {
  const branches: Prisma.ProjectWhereInput[] = [
    {
      kind: "STANDARD",
      AND: [
        { accessPaths: { some: { depth: 0 } } },
        { accessPaths: { none: { ancestor: { isPrivate: true } } } },
      ],
    },
    { AND: [{ ownerId: { not: null } }, { ownerId: viewer.visibleAs }] },
    {
      kind: "STANDARD",
      accessPaths: {
        some: {
          ancestor: {
            OR: [
              {
                AND: [
                  { ownerId: { not: null } },
                  { ownerId: viewer.visibleAs },
                ],
              },
              { members: { some: { userId: viewer.visibleAs } } },
            ],
          },
        },
      },
    },
  ];
  if (viewer.isAdmin) branches.push({ kind: "STANDARD" });
  // NOTE: inside the viewer's organization, whatever the branch (fazer-ai/projects#646,
  // docs/organizations.md section 6): "public" is public to the organization's members, and an
  // admin sees every project of their organization only. Every reader of privacy, the trash and
  // the comments included, goes through here, so the organization is checked in one place.
  return { AND: [{ orgId: viewer.orgId }, { OR: branches }] };
}

// NOTE: `privacyWhere` in SQL, over the project row named `project`, for the one reader that cannot
// go through Prisma: the `/changes` feed decides visibility inside its own raw query
// (fazer-ai/projects#22). The same four branches, in the same order, with the owner branch just as
// null-safe; `integration-tests/changes.privacy-sql.test.ts` compares the two over every shape of
// project and every kind of reader, so a change to one without the other fails there.
export function privacySql(
  viewer: ProjectViewer,
  project: Prisma.Sql,
): Prisma.Sql {
  const branches = [
    Prisma.sql`(${project}.kind = 'STANDARD'
      AND EXISTS (SELECT 1 FROM project_access_paths x
        WHERE x.project_id = ${project}.id AND x.depth = 0)
      AND NOT EXISTS (SELECT 1 FROM project_access_paths x
        JOIN projects a ON a.id = x.ancestor_id
        WHERE x.project_id = ${project}.id AND a.is_private))`,
    Prisma.sql`(${project}.owner_id IS NOT NULL AND ${project}.owner_id = ${viewer.visibleAs})`,
    Prisma.sql`(${project}.kind = 'STANDARD' AND EXISTS (
      SELECT 1 FROM project_access_paths x JOIN projects a ON a.id = x.ancestor_id
      WHERE x.project_id = ${project}.id AND (
        (a.owner_id IS NOT NULL AND a.owner_id = ${viewer.visibleAs})
        OR EXISTS (SELECT 1 FROM project_members m
          WHERE m.project_id = a.id AND m.user_id = ${viewer.visibleAs}))))`,
  ];
  if (viewer.isAdmin) branches.push(Prisma.sql`${project}.kind = 'STANDARD'`);
  // NOTE: inside the viewer's organization, whatever the branch (fazer-ai/projects#646,
  // docs/organizations.md section 6): "public" is public to the organization's members.
  return Prisma.sql`(${project}.org_id = ${viewer.orgId} AND (${Prisma.join(branches, " OR ")}))`;
}

// NOTE: THE visibility predicate, the one tasks, search and every route here reuse. Only the
// viewer's organization, through `privacyWhere`, and a deleted project is invisible to everyone. Spelled as an `AND` so a caller can combine it with its own
// `OR` without one silently replacing the other.
export function visibleWhere(viewer: ProjectViewer): Prisma.ProjectWhereInput {
  return { AND: [{ deletedAt: null }, privacyWhere(viewer)] };
}

// NOTE: The feed hides by privacy only, not by deletion: `project.deleted` is exactly the line a
// client caching the tree needs to see, and the project it names is gone by then. An id with no
// project row is hidden, as a project nobody may open.
registerVisibleEntities(
  "PROJECT",
  (principal) => Prisma.sql`EXISTS (
    SELECT 1 FROM projects fp
    WHERE fp.id = a.entity_id AND ${privacySql(viewerOf(principal), Prisma.raw("fp"))})`,
);

// NOTE: fazer-ai/projects#204. A write that changed who sees the project (a move into another
// branch, a change of privacy, a removed member) records who could see it before as
// `meta.audienceBefore`, and a reader in that audience who no longer sees the project gets the row
// as an invalidation (ids and action, nothing of its content, see `registerFormerViewers`): without
// it the reader who just lost the project is exactly the one the feed leaves out, and their cached
// tree keeps it. This reads the activity row, not the project, so it is not part of `privacySql`
// and `changes.privacy-sql.test.ts` does not cover it; `changes.audience-before.test.ts` does.
//
// NOTE: The same clause admits a deletion (`project.deleted`, `task.deleted`, Codex r13 on #213):
// it records the audience the entity had when it was deleted, because the feed judges a deleted row
// against the privacy of today, and a later write that narrows the branch would otherwise hide the
// deletion from exactly the readers who cached what was deleted. Tasks register the same clause.
export function audienceBeforeSql(principal: Principal): Prisma.Sql {
  return Prisma.sql`((a.meta -> 'audienceBefore' ->> 'everyone') = 'true'
    OR COALESCE(a.meta -> 'audienceBefore' -> 'userIds', '[]'::jsonb)
      @> jsonb_build_array(${viewerOf(principal).visibleAs.toString()}::text))`;
}

registerFormerViewers("PROJECT", audienceBeforeSql);

// NOTE: An activity can name projects other than the one it is about, and a reader who sees that
// entity may not see those (fazer-ai/projects#264, #371). `namedProjectFilter(keys)` builds the
// filter that turns each such id into null for a reader who cannot see the project: `state` are the
// keys read in `before` and `after`, `meta` the keys read in `meta`. Judged by privacy alone, as the
// feed is, so a deleted project the reader could see stays named. Used by `/changes` (through
// `registerPayloadFilter`) and by a task's own history (`listTaskActivity`). A caller inside a
// transaction passes it as `db`, so the lookup reads the same snapshot on the same connection: a
// lookup through the global client waits for a connection the transaction already holds, which on
// a pool of one never comes (Codex r1 on fazer-ai/projects#373).
type ActivityRows = ReturnType<typeof serializeActivity>[];

export function namedProjectFilter(keys: {
  state: readonly string[];
  meta: readonly string[];
}): (
  viewer: ProjectViewer,
  rows: ActivityRows,
  db?: Db,
) => Promise<ActivityRows> {
  return async (viewer, rows, db = prisma) => {
    const named = new Set(
      rows.flatMap((row) => [
        ...namedProjectIds(row.before, keys.state),
        ...namedProjectIds(row.after, keys.state),
        ...namedProjectIds(row.meta, keys.meta),
      ]),
    );
    if (named.size === 0) return rows;
    const found = await db.project.findMany({
      where: {
        AND: [{ id: { in: [...named].map(BigInt) } }, privacyWhere(viewer)],
      },
      select: { id: true },
    });
    const seen = new Set(found.map((row) => row.id.toString()));
    return rows.map((row) => ({
      ...row,
      before: withoutHidden(row.before, keys.state, seen),
      after: withoutHidden(row.after, keys.state, seen),
      meta: withoutHidden(row.meta, keys.meta, seen),
    })) as ActivityRows;
  };
}

function namedProjectIds(value: unknown, keys: readonly string[]): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }
  const record = value as Record<string, unknown>;
  return keys.flatMap((key) => {
    const id = record[key];
    return typeof id === "string" && /^\d+$/.test(id) ? [id] : [];
  });
}

function withoutHidden(
  value: unknown,
  keys: readonly string[],
  seen: ReadonlySet<string>,
): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const record = { ...(value as Record<string, unknown>) };
  for (const key of keys) {
    const id = record[key];
    if (typeof id === "string" && !seen.has(id)) record[key] = null;
  }
  return record;
}

// NOTE: A project's activity names its parents (`parentId` in `before`/`after`, `meta.mergedFromId`,
// and `meta.causedBy`, the ancestor whose change reached it, fazer-ai/projects#264) and the project a
// merge sent it into (`mergedIntoId` in `before`/`after` and `meta.intoId`, #371). `meta.reindexedBy`
// (a sibling) is a bare id docs/projects.md already calls safe to show, and keeps it.
const projectActivityFilter = namedProjectFilter({
  state: ["parentId", "mergedIntoId"],
  meta: ["mergedFromId", "causedBy", "intoId"],
});

registerPayloadFilter("PROJECT", (principal, rows) =>
  projectActivityFilter(viewerOf(principal), rows),
);

export class ProjectNotFoundError extends Error {
  constructor(readonly which: "project" | "parent" | "target") {
    super(`${which} project not found`);
    this.name = "ProjectNotFoundError";
  }
}

export class ProjectForbiddenError extends Error {
  constructor(readonly reason: "privacy" | "delete") {
    super(
      `only the owner or an admin may ${reason === "delete" ? "delete a project" : "change privacy or members"}`,
    );
    this.name = "ProjectForbiddenError";
  }
}

export type ProjectRule =
  | "cycle"
  | "tree_too_deep"
  | "inbox_locked"
  | "into_inbox"
  | "merge_self"
  | "merged"
  | "has_children"
  | "not_empty"
  | "before_not_sibling"
  | "unknown_member"
  | "not_a_member"
  | "title_blank"
  | "access_at_root"
  | "access_public_below_private"
  | "access_conflict"
  | "icon_emoji"
  | "icon_image_alone";

export class ProjectRuleError extends Error {
  constructor(readonly rule: ProjectRule) {
    super(`project rule violated: ${rule}`);
    this.name = "ProjectRuleError";
  }
}

// NOTE: Each project of a project's access chain (see `privacyWhere`), with what decides who it
// lets in: whether it is private, its owner and its members.
// NOTE: Who counts as someone who sees a project, everywhere that question is asked: the realtime
// audience (`audienceOf`), the `audienceBefore` snapshots and their comparison, and the audience
// route (`getProjectAudience`). Active humans only (Codex r8 and r12 on #213): an agent sees as its
// owner (`visibleAs`), so its own membership lets nobody in, and it never holds a socket of its own
// (the realtime route reads the session cookie); a deactivated person sees nothing. A membership is
// filtered in the query with `PARTICIPANT_WHERE`, an owner (a to-one relation Prisma cannot filter
// in a select) with `isParticipant` over the same two fields.
const PARTICIPANT_WHERE = {
  kind: "HUMAN",
  ...ACTIVE_USER_WHERE,
} satisfies Prisma.UserWhereInput;

const PARTICIPANT_MEMBERS = {
  where: { user: PARTICIPANT_WHERE },
  select: { userId: true },
} as const;

const PARTICIPANT_OWNER = {
  select: { kind: true, deactivatedAt: true },
} as const;

interface ParticipantOwner {
  kind: UserKind;
  deactivatedAt: Date | null;
}

function isParticipant(owner: ParticipantOwner | null): boolean {
  return (
    owner !== null && owner.kind === "HUMAN" && owner.deactivatedAt === null
  );
}

const ACCESS_ANCESTOR_SELECT = {
  ancestorId: true,
  depth: true,
  ancestor: {
    select: {
      isPrivate: true,
      ownerId: true,
      owner: PARTICIPANT_OWNER,
      members: PARTICIPANT_MEMBERS,
    },
  },
} as const;

interface AccessChainRow {
  ancestorId: bigint;
  depth: number;
  ancestor: {
    isPrivate: boolean;
    ownerId: bigint | null;
    owner: ParticipantOwner | null;
    // NOTE: the participants only (`PARTICIPANT_MEMBERS`), not every membership row.
    members: Array<{ userId: bigint }>;
  };
}

// NOTE: How a project's access reads on screen and in the API, derived from where it sits and its
// one stored flag: at the root `isPrivate` is PUBLIC or PRIVATE; below it, INHERIT (the parent's
// people, plus its own) or RESTRICTED (its own people only). See docs/projects.md.
export const PROJECT_ACCESS = [
  "PUBLIC",
  "PRIVATE",
  "INHERIT",
  "RESTRICTED",
] as const;
export type ProjectAccess = (typeof PROJECT_ACCESS)[number];

export function accessOf(row: {
  parentId: bigint | null;
  isPrivate: boolean;
}): ProjectAccess {
  if (row.parentId === null) return row.isPrivate ? "PRIVATE" : "PUBLIC";
  return row.isPrivate ? "RESTRICTED" : "INHERIT";
}

// NOTE: Whether the chain makes the project public. An empty chain (a project the trigger never
// reached) is not public: the same fail-closed reading as `privacyWhere`.
function isPublicChain(
  kind: ProjectKind,
  chain: ReadonlyArray<{ ancestor: { isPrivate: boolean } }>,
): boolean {
  return (
    kind === "STANDARD" &&
    chain.length > 0 &&
    chain.every((link) => !link.ancestor.isPrivate)
  );
}

type ProjectVisibility = "public" | "members";

function visibilityOf(
  kind: ProjectKind,
  chain: readonly AccessChainRow[],
): ProjectVisibility {
  return isPublicChain(kind, chain) ? "public" : "members";
}

function parentVisibilityOf(row: {
  parent: { kind: ProjectKind; accessPaths: AccessChainRow[] } | null;
}): ProjectVisibility | null {
  return row.parent === null
    ? null
    : visibilityOf(row.parent.kind, row.parent.accessPaths);
}

// NOTE: The stored flag that `access`, or its alias `isPrivate`, asks for at the place the project
// sits (fazer-ai/projects#204), read from `parentVisibility` (null at the root). At the root only
// PUBLIC and PRIVATE exist. Below a parent, INHERIT is the flag off and RESTRICTED (or PRIVATE, its
// spelling at the root) the flag on; PUBLIC is accepted as INHERIT only when the whole chain above
// is public, since a public child under a members-only parent is exactly what inheritance removed.
// Both fields given and asking for different things is a refusal, never a guess. Undefined when
// neither is given.
export function requestedPrivacy(
  input: { access?: ProjectAccess; isPrivate?: boolean },
  parentVisibility: ProjectVisibility | null,
): boolean | undefined {
  let fromAccess: boolean | undefined;
  if (input.access !== undefined) {
    if (parentVisibility === null) {
      if (input.access === "INHERIT" || input.access === "RESTRICTED") {
        throw new ProjectRuleError("access_at_root");
      }
      fromAccess = input.access === "PRIVATE";
    } else if (input.access === "PUBLIC") {
      if (parentVisibility !== "public") {
        throw new ProjectRuleError("access_public_below_private");
      }
      fromAccess = false;
    } else {
      fromAccess = input.access !== "INHERIT";
    }
  }
  if (
    fromAccess !== undefined &&
    input.isPrivate !== undefined &&
    fromAccess !== input.isPrivate
  ) {
    throw new ProjectRuleError("access_conflict");
  }
  return fromAccess ?? input.isPrivate;
}

const NODE_SELECT = {
  id: true,
  number: true,
  kind: true,
  ownerId: true,
  parentId: true,
  title: true,
  color: true,
  iconEmoji: true,
  iconId: true,
  sortOrder: true,
  isPrivate: true,
  archivedAt: true,
  mergedIntoId: true,
  workflowId: true,
  members: { select: { userId: true }, orderBy: { userId: "asc" } },
  accessPaths: { select: ACCESS_ANCESTOR_SELECT },
  parent: {
    select: {
      number: true,
      kind: true,
      accessPaths: { select: ACCESS_ANCESTOR_SELECT },
    },
  },
  mergedInto: { select: { number: true } },
} as const;

const DETAIL_SELECT = { ...NODE_SELECT, description: true } as const;

interface ProjectNodeRow {
  id: bigint;
  number: bigint;
  kind: ProjectKind;
  ownerId: bigint | null;
  parentId: bigint | null;
  title: string;
  color: string | null;
  iconEmoji: string | null;
  iconId: string | null;
  sortOrder: number;
  isPrivate: boolean;
  archivedAt: Date | null;
  mergedIntoId: bigint | null;
  workflowId: bigint;
  members: Array<{ userId: bigint }>;
  accessPaths: AccessChainRow[];
  parent: {
    number: bigint;
    kind: ProjectKind;
    accessPaths: AccessChainRow[];
  } | null;
  mergedInto: { number: bigint } | null;
}

interface ProjectDetailRow extends ProjectNodeRow {
  description: string | null;
}

export interface ProjectNode {
  id: string;
  title: string;
  kind: ProjectKind;
  // NOTE: null at the root, and also when this reader cannot see the parent (fazer-ai/projects#264):
  // the id of a project they cannot open is not theirs to receive, so for them the project is a
  // root. `parentVisibility` is still set for such a project, which is how a screen tells it is a
  // sub-project all the same (its access is INHERIT or RESTRICTED, never PUBLIC or PRIVATE).
  parentId: string | null;
  color: string | null;
  // NOTE: fazer-ai/projects#441. What the project is drawn as in place of its colored circle; the
  // color stays whatever it is. An image's `url` is the app's own route, which answers 404 to whoever
  // cannot see the project.
  icon: ProjectIcon;
  isPrivate: boolean;
  // NOTE: `isPrivate` read with the project's place in the tree (`accessOf`), and who that lets in
  // once the chain is followed: everyone, or only the people of the branch.
  access: ProjectAccess;
  visibility: "public" | "members";
  // NOTE: the parent's `visibility`, null at the root: what this project would let in were it to
  // inherit, read here because the parent may be absent from what the reader received (archived,
  // or restricted away from them).
  parentVisibility: "public" | "members" | null;
  // NOTE: for an INHERIT project, the ancestor its access comes from: the nearest private one, or
  // the root when the whole chain above is public. Null when this reader cannot see that ancestor,
  // and for PUBLIC, PRIVATE and RESTRICTED, whose access is their own.
  accessFromId: string | null;
  archivedAt: string | null;
  // NOTE: the project a merge sent this one into, null when it was not merged and also when this
  // reader cannot see that project (fazer-ai/projects#371), as `parentId` is. `merged` says whether
  // it was merged at all, which `mergedIntoId` alone no longer does.
  mergedIntoId: string | null;
  merged: boolean;
  // NOTE: the workflow whose statuses this project's tasks take (`GET /statuses?projectId=`).
  workflowId: string;
  sortOrder: number;
  openCount: number;
  // NOTE: whether a completed or cancelled task still sits in this project. `deleteAllFromProject`
  // trashes open AND closed tasks alike, so "empty enough to delete without a warning" is
  // `openCount === 0 && !hasClosedTasks`, not `openCount === 0` alone.
  hasClosedTasks: boolean;
  memberIds: string[];
  // NOTE: whether THIS reader may delete the project and change its privacy or members (its owner,
  // or a credential with the admin scope), so a screen can leave out what the write would refuse.
  canManage: boolean;
}

// NOTE: A node of `GET /tree` (fazer-ai/projects#227). `subtreeOpenCount` is `openCount` plus that of
// every sub-project, at any depth, IN THE SAME ANSWER: what a collapsed parent hides is exactly what
// expanding it would show, so a sub-project this reader does not receive (restricted away from them,
// or archived while archived ones are left out) never adds to it, and a project whose parent is not
// in the answer starts its own sum, as the client shows it at the root. Only the tree carries it: a
// detail or a write's answer has no tree around it to sum.
export interface ProjectTreeNode extends ProjectNode {
  subtreeOpenCount: number;
}

export interface ProjectDetail extends ProjectNode {
  description: string | null;
  ownerId: string | null;
  // NOTE: each with its color and icon (fazer-ai/projects#441), so the breadcrumb draws every
  // ancestor as the tree does.
  path: PathEntry[];
  // NOTE: how many sub-projects, at any depth and archived ones included, inherit from this one and
  // change with it when its privacy changes: the walk down stops at a restricted one. Counted here
  // because the reader's tree leaves archived projects out (Codex r5 on #213), and every project it
  // reaches is one this reader already sees through this project.
  inheritingBelow: number;
  // NOTE: fazer-ai/projects#475. The sub-projects right below this one that THIS reader sees
  // (`visibleWhere`: a restricted child they are not in is not listed), archived ones included and
  // marked, in the tree's order, for the project's page to list without reading the whole tree.
  children: ChildEntry[];
}

export interface ChildEntry extends PathEntry {
  archivedAt: string | null;
  openCount: number;
}

function serializeNode(
  row: ProjectNodeRow,
  openCount: number,
  hasClosedTasks: boolean,
  viewer: ProjectViewer,
  accessFrom: ReadonlyMap<bigint, bigint>,
  seenProjects: ReadonlySet<bigint>,
): ProjectNode {
  // NOTE: every project on the wire is named by its number in the organization (S4b,
  // docs/organizations.md section 4.2); the sets and maps here are keyed by id, which never leaves.
  return {
    id: row.number.toString(),
    title: row.title,
    kind: row.kind,
    parentId:
      row.parentId !== null && seenProjects.has(row.parentId)
        ? (row.parent?.number.toString() ?? null)
        : null,
    color: row.color,
    icon: projectIconOf(row),
    isPrivate: row.isPrivate,
    access: accessOf(row),
    visibility: visibilityOf(row.kind, row.accessPaths),
    parentVisibility: parentVisibilityOf(row),
    accessFromId: accessFrom.get(row.id)?.toString() ?? null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    mergedIntoId:
      row.mergedIntoId !== null && seenProjects.has(row.mergedIntoId)
        ? (row.mergedInto?.number.toString() ?? null)
        : null,
    merged: row.mergedIntoId !== null,
    workflowId: row.workflowId.toString(),
    sortOrder: row.sortOrder,
    openCount,
    hasClosedTasks,
    memberIds: row.members.map((m) => m.userId.toString()),
    canManage: isOwnerOrAdmin(row, viewer),
  };
}

export interface EnsuredInbox {
  id: bigint;
  created: boolean;
}

// NOTE: One Inbox per human, created the first time it is needed: the first read of the tree here,
// and the first task created without a project in issue #6. A single INSERT ... SELECT with the
// conflict clause, because a lookup followed by an insert lets two first reads both find nothing:
// the partial unique index settles that race, and `kind = 'HUMAN'` in the same statement is what
// keeps an agent without one. The conflict is the one index that holds the rule, one Pessoal per
// person in each organization (`projects_personal_org_owner_key`); the index on `owner_id` alone, which
// refused a second organization's, went with the contract step (fazer-ai/projects#725). Does NOT
// record the creation itself: `ensurePersonalInbox` does, immediately, for a caller with nothing after
// it; `createTask` defers it (see `recordInboxCreated`).
// NOTE: fazer-ai/projects#647. The lookup comes first, and the insert only when it finds nothing: the
// insert's BEFORE trigger takes the organization's number counter before the conflict is known, so
// an insert that conflicts would spend a number and hold the counter's row lock on every read of
// the tree (Codex r1 on #730). Two first reads that both find nothing both insert, and the trigger
// settles it: it serializes the Pessoal's first inserts per person and gives the second the first's
// number, so it conflicts below without taking the counter (Codex r5 to r7 on #730).
export async function findInbox(
  userId: bigint,
  orgId: bigint,
  tx: TransactionClient,
): Promise<{ id: bigint } | null> {
  return tx.project.findFirst({
    where: { orgId, kind: "PERSONAL", ownerId: userId },
    select: { id: true },
  });
}

export async function ensureInbox(
  userId: bigint,
  orgId: bigint,
  tx: TransactionClient,
): Promise<EnsuredInbox | null> {
  const found = await findInbox(userId, orgId, tx);
  if (found) return { id: found.id, created: false };
  const inserted = await tx.$queryRaw<Array<{ id: bigint }>>`
    INSERT INTO "projects" ("kind", "owner_id", "title", "is_private", "sort_order", "org_id", "workflow_id", "updated_at")
    SELECT 'PERSONAL'::"ProjectKind", u."id", ${PERSONAL_PROJECT_TITLE}, true, 0, ${orgId}, w."id", CURRENT_TIMESTAMP
    FROM "users" u
    JOIN "task_workflows" w ON w."org_id" = ${orgId} AND w."is_default"
    WHERE u."id" = ${userId} AND u."kind" = 'HUMAN'
    ON CONFLICT ("org_id", "owner_id") WHERE "kind" = 'PERSONAL' DO NOTHING
    RETURNING "id"
  `;
  const created = inserted[0];
  if (created) return { id: created.id, created: true };
  const existing = await tx.project.findFirst({
    where: { orgId, kind: "PERSONAL", ownerId: userId },
    select: { id: true },
  });
  return existing ? { id: existing.id, created: false } : null;
}

// NOTE: The Inbox's `project.created` (the owner as actor, SYSTEM as the channel, since nobody
// asked for it explicitly). Call this LAST in the caller's transaction, after every one of its own
// blocking operations: recording it right after `ensureInbox` used to let this row sit uncommitted,
// with an id already handed out, for as long as a LATER lock in the same transaction (a task
// create's status or label lookup) took to clear, which can outlast the `GET /changes` visibility
// window and let a faster, unrelated activity permanently skip past it. Same rule as
// `recordMovedTasks` on the merge's `task.moved`, applied to this other helper called partway
// through a bigger transaction.
export async function recordInboxCreated(
  tx: TransactionClient,
  id: bigint,
  userId: bigint,
  orgId: bigint,
): Promise<void> {
  await recordActivity(tx, {
    entityType: "PROJECT",
    entityId: id,
    orgId,
    actorId: userId,
    actorVia: "SYSTEM",
    action: "project.created",
    after: {
      title: PERSONAL_PROJECT_TITLE,
      kind: "PERSONAL",
      parentId: null,
      isPrivate: true,
    },
  });
}

// NOTE: The standalone form: ensures the Inbox and records its creation in the same breath, for a
// caller (the tree's first read) with no blocking operation of its own after it.
export async function ensurePersonalInbox(
  userId: bigint,
  orgId: bigint,
  client?: TransactionClient,
): Promise<bigint | null> {
  const run = async (tx: TransactionClient) => {
    const inbox = await ensureInbox(userId, orgId, tx);
    if (!inbox) return null;
    if (inbox.created) await recordInboxCreated(tx, inbox.id, userId, orgId);
    return inbox.id;
  };
  return client ? run(client) : prisma.$transaction(run);
}

// NOTE: `accessFromId` for every INHERIT row of `rows`, in two queries whatever their number: the
// nearest private ancestor is already in each chain (the one it closes on), and only a chain that
// climbed to a public root needs its root looked up, one recursive walk for all of them. The answer
// keeps only ancestors this viewer can see, so the id never names a project they could not open.
async function accessSources(
  db: Db,
  viewer: ProjectViewer,
  rows: readonly ProjectNodeRow[],
): Promise<Map<bigint, bigint>> {
  const source = new Map<bigint, bigint>();
  const needRoot: bigint[] = [];
  for (const row of rows) {
    if (row.kind !== "STANDARD" || accessOf(row) !== "INHERIT") continue;
    const closer = row.accessPaths.find((link) => link.ancestor.isPrivate);
    if (closer) source.set(row.id, closer.ancestorId);
    else needRoot.push(row.id);
  }
  if (needRoot.length > 0) {
    // NOTE: to the root, however deep (Codex r9 on #213: a cap at `MAX_TREE_DEPTH` answered null
    // for a project a move left further down). `UNION` drops a row it has already produced, so a
    // corrupted cycle ends the walk instead of looping, and then simply finds no root.
    const roots = await db.$queryRaw<Array<{ start: bigint; id: bigint }>>`
      WITH RECURSIVE "up"("start", "id", "parent_id") AS (
        SELECT p."id", p."id", p."parent_id" FROM "projects" p
        WHERE p."id" = ANY(${needRoot}::bigint[])
        UNION
        SELECT u."start", p."id", p."parent_id"
        FROM "up" u JOIN "projects" p ON p."id" = u."parent_id"
      )
      SELECT "start", "id" FROM "up" WHERE "parent_id" IS NULL AND "id" <> "start"`;
    for (const root of roots) source.set(root.start, root.id);
  }
  if (source.size === 0) return source;
  const seen = await db.project.findMany({
    where: {
      AND: [
        { id: { in: [...new Set(source.values())] } },
        visibleWhere(viewer),
      ],
    },
    select: { id: true, number: true },
  });
  // NOTE: the answer maps a project's id to its source's NUMBER, what `accessFromId` carries on the
  // wire (S4b).
  const visible = new Map(seen.map((row) => [row.id, row.number]));
  const numbered = new Map<bigint, bigint>();
  for (const [id, from] of source) {
    const number = visible.get(from);
    if (number !== undefined) numbered.set(id, number);
  }
  return numbered;
}

// NOTE: Which of the projects these nodes name (their parent, fazer-ai/projects#264, and the one a
// merge sent them into, #371) this viewer can see, so a node names only a project its reader may
// open. The rows already read through `visibleWhere` count as seen; only the ones outside them (a
// project the reader cannot see, or one an archived filter left out) are asked about.
async function visibleNamedProjects(
  db: Db,
  viewer: ProjectViewer,
  rows: readonly ProjectNodeRow[],
  alreadySeen: readonly bigint[] = [],
): Promise<Set<bigint>> {
  const seen = new Set(alreadySeen);
  const unknown = [
    ...new Set(
      rows
        .flatMap((row) => [row.parentId, row.mergedIntoId])
        .filter((id): id is bigint => id !== null && !seen.has(id)),
    ),
  ];
  if (unknown.length > 0) {
    const found = await db.project.findMany({
      where: { AND: [{ id: { in: unknown } }, visibleWhere(viewer)] },
      select: { id: true },
    });
    for (const row of found) seen.add(row.id);
  }
  return seen;
}

// NOTE: `subtreeOpenCount` for every row, from the counts already read: the rows are the whole answer,
// so the sum runs over them, never over the database's tree, and a row whose parent is not among
// them is only ever summed as its own root. A cycle cannot be stored (moves refuse one), but `seen`
// keeps a corrupted row from looping anyway.
export function subtreeOpenCounts(
  rows: ReadonlyArray<{ id: bigint; parentId: bigint | null }>,
  open: ReadonlyMap<bigint, number>,
): Map<bigint, number> {
  const childrenOf = new Map<bigint, bigint[]>();
  for (const row of rows) {
    if (row.parentId === null) continue;
    const siblings = childrenOf.get(row.parentId) ?? [];
    siblings.push(row.id);
    childrenOf.set(row.parentId, siblings);
  }
  const totals = new Map<bigint, number>();
  const seen = new Set<bigint>();
  const total = (id: bigint): number => {
    const cached = totals.get(id);
    if (cached !== undefined) return cached;
    if (seen.has(id)) return 0;
    seen.add(id);
    let sum = open.get(id) ?? 0;
    for (const child of childrenOf.get(id) ?? []) sum += total(child);
    totals.set(id, sum);
    return sum;
  };
  for (const row of rows) total(row.id);
  return totals;
}

export async function listTree(
  viewer: ProjectViewer,
  options: { includeArchived: boolean },
): Promise<ProjectTreeNode[]> {
  const read = (await prisma.project.findMany({
    where: {
      AND: [
        visibleWhere(viewer),
        ...(options.includeArchived ? [] : [{ archivedAt: null }]),
      ],
    },
    select: NODE_SELECT,
    // NOTE: manual order; the title breaks a tie in `sortOrder` and the id a tie in both, so the
    // order is total and two reads never disagree. Not grouped by parent: `treeOrder` keeps this
    // order among siblings, and a project whose parent this reader does not get is a root ranked
    // like any other, never by the parent it cannot see (Codex r1 on #584).
    orderBy: [{ sortOrder: "asc" }, { title: "asc" }, { id: "asc" }],
  })) as ProjectNodeRow[];
  // NOTE: fazer-ai/projects#581. Answered in the sidebar's order, each project followed by its
  // subtree, so a client listing the answer as it comes (the MCP's included) puts a sub-project
  // under its parent.
  const rows = treeOrder(read).map((item) => item.node);
  const ids = rows.map((row) => row.id);
  const [open, closed, accessFrom, parents] = await Promise.all([
    countOpenTasksByProject(ids, viewer),
    projectsWithClosedTasks(ids, viewer),
    accessSources(prisma, viewer, rows),
    visibleNamedProjects(prisma, viewer, rows, ids),
  ]);
  const subtree = subtreeOpenCounts(rows, open);
  return rows.map((row) => ({
    ...serializeNode(
      row,
      open.get(row.id) ?? 0,
      closed.has(row.id),
      viewer,
      accessFrom,
      parents,
    ),
    subtreeOpenCount: subtree.get(row.id) ?? 0,
  }));
}

// NOTE: Whether a project is visible to this viewer RIGHT NOW, nothing more. Every write route
// calls this before touching the idempotency ledger (see `withRequestIdempotency`'s caller in
// `projects.controller.ts`): a cached response was authorized once, at the time it was recorded,
// and a REPLAY of it must be authorized again for the credential asking now. Without this, an
// admin session's PATCH of someone else's private project, replayed by the same person's narrower
// `write`-only key under the same Idempotency-Key, would hand that key the private detail its own
// scope could never have produced.
export async function isProjectVisible(
  viewer: ProjectViewer,
  id: bigint,
  client?: TransactionClient,
): Promise<boolean> {
  const db = client ?? prisma;
  const row = await db.project.findFirst({
    where: { AND: [{ id }, visibleWhere(viewer)] },
    select: { id: true },
  });
  return row !== null;
}

// NOTE: Like `isProjectVisible`, but ignoring deletion: privacy alone (owner, membership, the
// admin scope), never `deletedAt`. A DELETE's own Idempotency-Key replay must still succeed for
// the SAME credential that could see the project when it deleted it, and `visibleWhere` would
// otherwise answer 404 to a retry of a write that already committed, only because the write itself
// is what makes the row invisible now. Used only where the write's own effect removes the row from
// `visibleWhere` (today, just DELETE); every other route reauthorizes with `isProjectVisible`.
export async function isProjectAuthorized(
  viewer: ProjectViewer,
  id: bigint,
  client?: TransactionClient,
): Promise<boolean> {
  const db = client ?? prisma;
  const row = await db.project.findFirst({
    where: { AND: [{ id }, privacyWhere(viewer)] },
    select: { id: true },
  });
  return row !== null;
}

export async function getProject(
  viewer: ProjectViewer,
  id: bigint,
  client?: TransactionClient,
): Promise<ProjectDetail | null> {
  const db = client ?? prisma;
  const row = (await db.project.findFirst({
    where: { AND: [{ id }, visibleWhere(viewer)] },
    select: DETAIL_SELECT,
  })) as ProjectDetailRow | null;
  if (!row) return null;
  const [path, childRows] = await Promise.all([
    visiblePath(db, viewer, row.parentId),
    visibleChildren(db, viewer, row.id),
  ]);
  const [open, closed, below, accessFrom, parents] = await Promise.all([
    countOpenTasksByProject(
      [row.id, ...childRows.map((child) => child.id)],
      viewer,
      client,
    ),
    projectsWithClosedTasks([row.id], viewer, client),
    countInheritingBelow(db, row.id),
    accessSources(db, viewer, [row]),
    visibleNamedProjects(db, viewer, [row]),
  ]);
  return {
    ...serializeNode(
      row,
      open.get(row.id) ?? 0,
      closed.has(row.id),
      viewer,
      accessFrom,
      parents,
    ),
    description: row.description,
    ownerId: row.ownerId?.toString() ?? null,
    path,
    inheritingBelow: below,
    children: childRows.map((child) => ({
      id: child.number.toString(),
      title: child.title,
      color: child.color,
      icon: projectIconOf(child),
      archivedAt: child.archivedAt?.toISOString() ?? null,
      openCount: open.get(child.id) ?? 0,
    })),
  };
}

// NOTE: the order is the tree's (`listTree`), so the page lists them as the sidebar does.
async function visibleChildren(db: Db, viewer: ProjectViewer, id: bigint) {
  return db.project.findMany({
    where: { AND: [{ parentId: id }, visibleWhere(viewer)] },
    select: {
      id: true,
      number: true,
      title: true,
      color: true,
      iconEmoji: true,
      iconId: true,
      archivedAt: true,
    },
    orderBy: [{ sortOrder: "asc" }, { title: "asc" }, { id: "asc" }],
  });
}

type Db = TransactionClient | typeof prisma;

// NOTE: Why one person sees the project: as its own owner or member, or as the owner or a member
// of an ancestor whose people it inherits. `projectId` and `title` name that ancestor, and are null
// when the reader cannot see it (the person still sees this project, so they are still listed).
export interface AudienceSource {
  via: "owner" | "member" | "ancestorOwner" | "ancestorMember";
  projectId: string | null;
  title: string | null;
}

export interface ProjectAudienceView {
  // NOTE: every active user sees it (a public chain); `people` then lists only who has a role of
  // their own in the branch.
  everyone: boolean;
  // NOTE: whether an admin sees it regardless: every project but a personal one.
  admins: boolean;
  people: Array<{
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
    sources: AudienceSource[];
  }>;
}

// NOTE: Who can see a project and where each person's access comes from (fazer-ai/projects#204),
// for the "Privacy and members" dialog. The same rule as `privacyWhere`, kept with its reasons: the
// project's own owner and members, then those of each ancestor in its access chain, nearest first.
// Only active humans are listed (an agent sees what its owner sees), and an ancestor is named only
// when this reader can see it.
export async function getProjectAudience(
  viewer: ProjectViewer,
  id: bigint,
): Promise<ProjectAudienceView | null> {
  const row = await prisma.project.findFirst({
    where: { AND: [{ id }, visibleWhere(viewer)] },
    select: {
      kind: true,
      ownerId: true,
      members: { select: { userId: true } },
      accessPaths: {
        orderBy: { depth: "asc" },
        select: {
          ancestorId: true,
          depth: true,
          ancestor: {
            select: {
              isPrivate: true,
              title: true,
              ownerId: true,
              members: { select: { userId: true } },
            },
          },
        },
      },
    },
  });
  if (!row) return null;
  const sources = new Map<bigint, AudienceSource[]>();
  const add = (userId: bigint | null, source: AudienceSource) => {
    if (userId === null) return;
    const list = sources.get(userId) ?? [];
    list.push(source);
    sources.set(userId, list);
  };
  add(row.ownerId, { via: "owner", projectId: null, title: null });
  for (const member of row.members) {
    add(member.userId, { via: "member", projectId: null, title: null });
  }
  const ancestors =
    row.kind === "STANDARD"
      ? row.accessPaths.filter((link) => link.depth > 0)
      : [];
  const seen = new Map(
    (
      await prisma.project.findMany({
        where: {
          AND: [
            { id: { in: ancestors.map((link) => link.ancestorId) } },
            visibleWhere(viewer),
          ],
        },
        select: { id: true, number: true },
      })
    ).map((project) => [project.id, project.number] as const),
  );
  for (const link of ancestors) {
    // NOTE: by number, the ancestor's id on the wire (S4b).
    const number = seen.get(link.ancestorId);
    const named = number !== undefined;
    const where = {
      projectId: named ? number.toString() : null,
      title: named ? link.ancestor.title : null,
    };
    add(link.ancestor.ownerId, { via: "ancestorOwner", ...where });
    for (const member of link.ancestor.members) {
      add(member.userId, { via: "ancestorMember", ...where });
    }
  }
  // NOTE: only active humans. An agent sees as its owner (`visibleAs`), so its own membership lets
  // nobody in (privacyWhere never reads it) and it sees the project exactly when its owner is listed
  // here (Codex r8 on #213): listing it would name someone who gets a 404.
  const users = await prisma.user.findMany({
    where: { id: { in: [...sources.keys()] }, ...PARTICIPANT_WHERE },
    select: { id: true, handle: true, name: true, kind: true },
    orderBy: { handle: "asc" },
  });
  return {
    everyone: isPublicChain(row.kind, row.accessPaths),
    admins: row.kind === "STANDARD",
    people: users.map((user) => ({
      id: user.id.toString(),
      handle: user.handle,
      name: user.name,
      kind: user.kind,
      sources: sources.get(user.id) ?? [],
    })),
  };
}

async function countInheritingBelow(db: Db, id: bigint): Promise<number> {
  const [row] = await db.$queryRaw<Array<{ count: bigint }>>`
    WITH RECURSIVE "below"("id") AS (
      SELECT c."id" FROM "projects" c
      WHERE c."parent_id" = ${id} AND NOT c."is_private"
        AND c."deleted_at" IS NULL AND c."merged_into_id" IS NULL
      UNION
      SELECT c."id" FROM "projects" c JOIN "below" b ON c."parent_id" = b."id"
      WHERE NOT c."is_private" AND c."deleted_at" IS NULL AND c."merged_into_id" IS NULL
    )
    SELECT count(*) AS "count" FROM "below"`;
  return Number(row?.count ?? 0);
}

// NOTE: The walk both `ancestorChain` (cycle check) and `ancestorChainForPath` (breadcrumb) share:
// every ancestor from `startId` up to its root, nearest first, regardless of who can see them (the
// cycle check has to walk through projects the caller cannot see, or a cycle could be closed
// through one of them), cut off at `MAX_TREE_DEPTH` so a corrupted row cannot make this an infinite
// walk. `CYCLE "id" SET "is_cycle" USING "path"` (PostgreSQL 14+) is what lets a genuine repeat be
// told apart from a merely deep tree: it stops recursing the INSTANT an id repeats and marks that
// row, rather than making a real 2-node cycle wait for `MAX_TREE_DEPTH` iterations before the walk
// gives up for the same reason a legitimately deep tree would. What differs between the two callers
// is what "cut off with more ancestors still above" (never a cycle, just deep) and "isCycle" (an
// actual repeat: definitely a cycle) each MEAN to them, which is why those decisions do not live
// here.
async function ancestorChainRaw(
  db: Db,
  startId: bigint,
): Promise<Array<{ id: bigint; parentId: bigint | null; isCycle: boolean }>> {
  return db.$queryRaw<
    Array<{
      id: bigint;
      depth: number;
      parentId: bigint | null;
      isCycle: boolean;
    }>
  >`
    WITH RECURSIVE "chain" AS (
      SELECT "id", "parent_id", 0 AS "depth" FROM "projects" WHERE "id" = ${startId}
      UNION ALL
      SELECT p."id", p."parent_id", c."depth" + 1
      FROM "projects" p JOIN "chain" c ON p."id" = c."parent_id"
      WHERE c."depth" < ${MAX_TREE_DEPTH}
    )
    CYCLE "id" SET "is_cycle" USING "path"
    SELECT "id", "depth", "parent_id" AS "parentId", "is_cycle" AS "isCycle"
    FROM "chain" ORDER BY "depth"
  `;
}

// NOTE: Used ONLY to decide whether a structural write (move, merge) may proceed. Two independent
// reasons refuse it: an actual repeated id (`isCycle`, a real cycle, caught almost immediately
// regardless of depth) and a walk `MAX_TREE_DEPTH` cut off before reaching a root with no repeat
// found (too deep to tell "no cycle" from "stopped looking too soon" — a tree deep enough to reach
// the cap could still close a real cycle above it, not a corrupted row: the guard's OWN job is to
// keep a corrupted row's walk finite). Refusing the structural write is the only sound answer to
// either.
async function ancestorChain(db: Db, startId: bigint): Promise<bigint[]> {
  const rows = await ancestorChainRaw(db, startId);
  if (rows.some((row) => row.isCycle)) {
    throw new ProjectRuleError("tree_too_deep");
  }
  const last = rows.at(-1);
  if (last !== undefined && last.parentId !== null) {
    throw new ProjectRuleError("tree_too_deep");
  }
  return rows.map((row) => row.id);
}

// NOTE: Used ONLY to build a breadcrumb for a READ, which asks a fundamentally different question
// from the cycle check above for the "cut off before reaching a root, no repeat found" case: a
// project already exists at whatever depth it is at (a deep-but-acyclic tree is legitimate data,
// not a corrupted row, and a move that pushes a subtree past `MAX_TREE_DEPTH` refuses to verify
// FUTURE writes on it but does not make the tree ITSELF invalid), so that case is never a reason to
// fail the request: it just means the breadcrumb is truncated at the same depth the cycle check
// itself cannot see past. THIS is the fix for the class of bug a deep move exposed: `getProject`
// (and PATCH/archive, which rebuild their response the same way) used to call the THROWING
// `ancestorChain` for this, so reading (or even just building the response for a write that had
// already succeeded) a valid, visible project past that depth answered 500 — and for a write
// building its OWN response inside the transaction, that throw rolled back a mutation whose rules
// had already passed. A read must never fail, and a write must never roll back, over how deep a
// breadcrumb can render.
//
// An ACTUAL repeated id (`isCycle`) is not that case: it means the data itself is impossible (the
// write-time check above exists precisely so this can never be committed), so this still refuses
// rather than rendering a breadcrumb that walks the same handful of projects forever. This is also
// what keeps this function from silently widening the class of bug it fixes into a second one: an
// earlier version of this fix made EVERY cut-off walk succeed regardless of cause, which absorbed
// the accidental protection `detailOrThrow` used to provide against a broken cycle check (a
// mutation-tested regression, `m26_move_cycle_unchecked` in the battery) — a real cycle sailed
// through as a "just deep" tree instead of being refused. Testing the actual repeat, not just the
// cutoff, is what tells the two apart.
async function ancestorChainForPath(
  db: Db,
  startId: bigint,
): Promise<bigint[]> {
  const rows = await ancestorChainRaw(db, startId);
  if (rows.some((row) => row.isCycle)) {
    throw new ProjectRuleError("tree_too_deep");
  }
  return rows.map((row) => row.id);
}

// NOTE: The breadcrumb: the ancestors the viewer can see, from the root down to the parent. An
// invisible ancestor is skipped rather than named, so a path never leaks the title of a private
// project, and a public child under one simply starts lower.
export interface PathEntry {
  id: string;
  title: string;
  color: string | null;
  icon: ProjectIcon;
}

async function visiblePath(
  db: Db,
  viewer: ProjectViewer,
  parentId: bigint | null,
): Promise<PathEntry[]> {
  if (parentId === null) return [];
  const chain = await ancestorChainForPath(db, parentId);
  const visible = await db.project.findMany({
    where: { AND: [{ id: { in: chain } }, visibleWhere(viewer)] },
    select: {
      id: true,
      number: true,
      title: true,
      color: true,
      iconEmoji: true,
      iconId: true,
    },
  });
  const byId = new Map(visible.map((p) => [p.id, p]));
  return chain.toReversed().flatMap((id) => {
    const row = byId.get(id);
    return row
      ? [
          {
            id: row.number.toString(),
            title: row.title,
            color: row.color,
            icon: projectIconOf(row),
          },
        ]
      : [];
  });
}

async function lockTree(tx: TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_TREE_LOCK_KEY}::bigint)`;
}

// NOTE: The preimage of every write is read UNDER the row lock, so two concurrent writes chain
// instead of both describing a change from the same state. Prisma has no `FOR UPDATE`, so the lock
// is taken raw and the row is then read through `visibleWhere`, which sees the latest committed
// state because nobody else can change it any more.
async function lockVisible(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
  which: ProjectNotFoundError["which"] = "project",
): Promise<ProjectDetailRow> {
  await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${id} FOR UPDATE`;
  const row = (await tx.project.findFirst({
    where: { AND: [{ id }, visibleWhere(viewer)] },
    select: DETAIL_SELECT,
  })) as ProjectDetailRow | null;
  if (!row) throw new ProjectNotFoundError(which);
  return row;
}

function isOwnerOrAdmin(row: ProjectNodeRow, viewer: ProjectViewer): boolean {
  return row.ownerId === viewer.visibleAs || viewer.isAdmin;
}

// NOTE: A parent has to be a place: visible, not an Inbox (which holds tasks, never projects), and
// not the husk a merge left behind.
async function requireParent(
  tx: TransactionClient,
  viewer: ProjectViewer,
  parentId: bigint,
): Promise<ProjectDetailRow> {
  const parent = (await tx.project.findFirst({
    where: { AND: [{ id: parentId }, visibleWhere(viewer)] },
    select: DETAIL_SELECT,
  })) as ProjectDetailRow | null;
  if (!parent) throw new ProjectNotFoundError("parent");
  if (parent.kind === "PERSONAL") throw new ProjectRuleError("into_inbox");
  if (parent.mergedIntoId !== null) throw new ProjectRuleError("merged");
  return parent;
}

async function lastSiblingSortOrder(
  tx: TransactionClient,
  parentId: bigint | null,
): Promise<number | null> {
  const result = await tx.project.aggregate({
    where: { parentId, deletedAt: null, kind: "STANDARD" },
    _max: { sortOrder: true },
  });
  return result._max.sortOrder ?? null;
}

export interface ReservedSiblingOrders {
  sortOrder: number;
  // NOTE: Every sibling this reindex actually renumbered, before/after. A single PATCH can set a
  // project's own `sortOrder` straight to the 32-bit ceiling (nothing here requires accumulating
  // it there over millions of ordinary moves), so this triggers on the very next create or merge
  // under the same parent, not as some unreachable edge. The caller is responsible for recording
  // each one's own `project.moved`, batched with whatever else it records: see the note on
  // `moveProject`'s identical reindex for why the signal has to live on the SIBLING's own entityId,
  // not just on the created/merged project's.
  reindexed: Array<{ id: bigint; before: number; after: number }>;
}

// NOTE: `sortOrder` is a signed 32-bit column, and PATCH lets an owner push their own project (even
// a private, invisible one) to its ceiling; siblings under a `parentId` are shared across every
// owner (root is one parentId for the whole instance), so that one PATCH would make the next
// sibling ANYONE creates there overflow into a 500. Reserving `count` slots reindexes the current
// siblings first, the same way a move does (steps of 1024 from the same order), whenever the plain
// `last + step * count` would not fit.
async function reserveSiblingOrders(
  tx: TransactionClient,
  parentId: bigint | null,
  count: number,
): Promise<ReservedSiblingOrders> {
  const last = await lastSiblingSortOrder(tx, parentId);
  if (last === null) return { sortOrder: sortOrderAt(0), reindexed: [] };
  if (last <= POSTGRES_INT32_MAX - SORT_STEP * count) {
    return { sortOrder: nextSortOrder(last), reindexed: [] };
  }
  // NOTE: `FOR UPDATE`, so a concurrent PATCH on one of these siblings cannot slip its own write in
  // between this read and the renumbering below (see the note on the merge's own children read).
  // Locked in ID order, which is stable (unlike `sort_order`, which is what the caller may be
  // waiting to change: see the note on the second read below).
  await tx.$queryRaw`
    SELECT "id" FROM "projects"
    WHERE "parent_id" IS NOT DISTINCT FROM ${parentId}
      AND "deleted_at" IS NULL AND "kind" = 'STANDARD'
    ORDER BY "id" ASC
    FOR UPDATE
  `;
  // NOTE: A second, UNLOCKED read for the actual order: every row above is already locked, so
  // nothing else can still be writing them. This has to be its own query, ordered by PostgreSQL
  // itself, rather than the locked rows sorted in application code: a listing's tie-break on title
  // uses the DATABASE's collation, and JavaScript's default `localeCompare` measurably disagrees
  // with it (on this project's own `en_US.utf8` database, PostgreSQL orders "Zebra" before "apple",
  // `localeCompare` the other way), so reindexing with the JS order could permanently reverse two
  // titles a listing had them in agreement on.
  const siblings = await tx.$queryRaw<Array<{ id: bigint; sortOrder: number }>>`
    SELECT "id", "sort_order" AS "sortOrder" FROM "projects"
    WHERE "parent_id" IS NOT DISTINCT FROM ${parentId}
      AND "deleted_at" IS NULL AND "kind" = 'STANDARD'
    ORDER BY "sort_order" ASC, "title" ASC, "id" ASC
  `;
  const reindexed: ReservedSiblingOrders["reindexed"] = [];
  for (const [index, sibling] of siblings.entries()) {
    const next = sortOrderAt(index);
    if (sibling.sortOrder !== next) {
      reindexed.push({
        id: sibling.id,
        before: sibling.sortOrder,
        after: next,
      });
      await tx.project.update({
        where: { id: sibling.id },
        data: { sortOrder: next },
      });
    }
  }
  return { sortOrder: sortOrderAt(siblings.length), reindexed };
}

// NOTE: One `project.moved` per actually-reindexed sibling, on its OWN entityId: see the note on
// `ReservedSiblingOrders.reindexed`. Shared by `createProject` and `mergeProject`, the two callers
// of `reserveSiblingOrders`.
function reindexActivities(
  reindexed: ReservedSiblingOrders["reindexed"],
  reindexedBy: bigint,
  actor: ProjectActor,
): RecordActivityInput[] {
  return reindexed.map((sibling) => ({
    orgId: actor.viewer.orgId,
    entityType: "PROJECT" as const,
    entityId: sibling.id,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "project.moved",
    before: { sortOrder: sibling.before },
    after: { sortOrder: sibling.after },
    meta: { reindexedBy: reindexedBy.toString() },
  }));
}

async function requireActiveUsers(
  tx: TransactionClient,
  ids: readonly bigint[],
  orgId: bigint,
): Promise<void> {
  if (ids.length === 0) return;
  const found = await tx.user.count({
    where: { id: { in: [...ids] }, ...ACTIVE_USER_WHERE },
  });
  if (found !== ids.length) throw new ProjectRuleError("unknown_member");
  if ((await memberCount(tx, orgId, ids)) !== ids.length) {
    throw new ProjectRuleError("not_a_member");
  }
}

function dedupe(ids: readonly bigint[] | undefined): bigint[] | undefined {
  return ids ? [...new Set(ids)] : undefined;
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

function idString(value: bigint | null): string | null {
  return value?.toString() ?? null;
}

async function detailOrThrow(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<ProjectDetail> {
  const detail = await getProject(viewer, id, tx);
  // NOTE: Unreachable for the caller who just wrote it (the author of a change to private is
  // enrolled, and every other write leaves visibility alone), but a throw beats a lie.
  if (!detail) throw new ProjectNotFoundError("project");
  return detail;
}

// NOTE: What a write tells the realtime topics once it has committed (fazer-ai/projects#59), with
// who may hear it, worked out inside the transaction from the state it leaves. Collected while the
// transaction runs and published by whoever owns the commit, as `TaskChange` is: nothing is
// announced for a write that rolled back, nor for a replay.
interface ProjectAnnouncement {
  projectId: bigint;
  action: ProjectChangeAction;
  audience: ProjectAudience;
}

// NOTE: A project write can also change tasks in a way their own tabs must hear: the review
// requests it ends (fazer-ai/projects#260). Those ride the same list as `{ task }`, so every owner
// of a commit that already drains it publishes them too, through `publishChange` and nothing else.
export type ProjectChange = ProjectAnnouncement | { task: TaskChange };

export function publishChange(change: ProjectChange): void {
  if ("task" in change) publishTaskChange(change.task);
  else publishProjectChange(change);
}

interface AudienceRow {
  number?: bigint;
  orgId: bigint;
  kind: ProjectKind;
  isPrivate: boolean;
  ownerId: bigint | null;
  owner: ParticipantOwner | null;
  members: Array<{ userId: bigint }>;
  accessPaths: AccessChainRow[];
}

// NOTE: the same rule as `privacyWhere`, turned around: who can see this row. Public when its access
// chain is; otherwise the owner and members of every project in the chain (the people of the
// branch it inherits), plus whoever holds the admin scope in its organization. `admins` is who holds
// it now: an owner's or admin's session does (fazer-ai/projects#646), and sees every private project
// of the organization but someone else's personal one. Read at write time
// rather than kept as a topic the admins' sockets join on open, which a demoted admin would have
// kept hearing (Codex r1 on #140).
function audienceOf(
  row: AudienceRow,
  admins: readonly bigint[],
): ProjectAudience {
  const number = row.number === undefined ? {} : { number: row.number };
  if (isPublicChain(row.kind, row.accessPaths))
    return { orgId: row.orgId, everyone: true, ...number };
  const people = [
    ...(row.ownerId !== null && isParticipant(row.owner) ? [row.ownerId] : []),
    ...row.members.map((member) => member.userId),
  ];
  if (row.kind === "STANDARD") {
    for (const { ancestor } of row.accessPaths) {
      if (ancestor.ownerId !== null && isParticipant(ancestor.owner)) {
        people.push(ancestor.ownerId);
      }
      for (const member of ancestor.members) people.push(member.userId);
    }
  }
  return {
    orgId: row.orgId,
    everyone: false,
    userIds: [
      ...new Set([...people, ...(row.kind === "STANDARD" ? admins : [])]),
    ],
    ...number,
  };
}

// NOTE: who holds the admin scope right now in each of these organizations, read inside the write's
// transaction (see `audienceOf`): the active owners and admins of each, never `users.role = ADMIN`,
// the instance operator, who sees nothing inside an organization (fazer-ai/projects#646).
async function activeAdminIds(
  tx: TransactionClient,
  orgIds: readonly bigint[],
): Promise<Map<bigint, bigint[]>> {
  if (orgIds.length === 0) return new Map();
  const rows = await tx.organizationMember.findMany({
    where: {
      orgId: { in: [...new Set(orgIds)] },
      role: { in: ["owner", "admin"] },
      user: { kind: "HUMAN", ...ACTIVE_USER_WHERE },
    },
    select: { orgId: true, userId: true },
  });
  const byOrg = new Map<bigint, bigint[]>();
  for (const row of rows) {
    byOrg.set(row.orgId, [...(byOrg.get(row.orgId) ?? []), row.userId]);
  }
  return byOrg;
}

const AUDIENCE_SELECT = {
  id: true,
  number: true,
  orgId: true,
  kind: true,
  isPrivate: true,
  ownerId: true,
  owner: PARTICIPANT_OWNER,
  members: PARTICIPANT_MEMBERS,
  accessPaths: { select: ACCESS_ANCESTOR_SELECT },
} as const;

// NOTE: who may hear about each of `projectIds`, by the same rule as `projects.changed`: a task's
// `tasks.changed` goes to whoever can see its project (fazer-ai/projects#141). Read inside the
// write's transaction, from the rows it leaves; deleted projects included, like `announce`.
export async function projectAudiences(
  tx: TransactionClient,
  projectIds: readonly bigint[],
): Promise<Map<bigint, ProjectAudience>> {
  if (projectIds.length === 0) return new Map();
  const rows = await tx.project.findMany({
    where: { id: { in: [...new Set(projectIds)] } },
    select: AUDIENCE_SELECT,
  });
  const restricted = rows.filter(
    (row) => !isPublicChain(row.kind, row.accessPaths),
  );
  const admins = await activeAdminIds(
    tx,
    restricted.map((row) => row.orgId),
  );
  return new Map(
    rows.map((row) => [row.id, audienceOf(row, admins.get(row.orgId) ?? [])]),
  );
}

function bothAudiences(
  a: ProjectAudience,
  b: ProjectAudience,
): ProjectAudience {
  // NOTE: the same project before and after a write, so one organization and one number.
  const number = a.number === undefined ? {} : { number: a.number };
  if (a.everyone || b.everyone)
    return { orgId: a.orgId, everyone: true, ...number };
  return {
    orgId: a.orgId,
    everyone: false,
    userIds: [...a.userIds, ...b.userIds],
    ...number,
  };
}

// NOTE: Who could see a project before a write that changes it (a move to another parent, a change
// of its privacy or members), admins left out because they see it either way. Recorded on that
// write's activities as `meta.audienceBefore`, which is what lets `/changes` hand the row to a
// reader who could see the project then and cannot now (see `registerVisibleEntities` below): the
// one line a client that cached the project needs to drop it. Ids as strings, like every id in an
// activity.
export interface AudienceSnapshot {
  everyone: boolean;
  userIds: string[];
}

function audienceSnapshot(row: AudienceRow): AudienceSnapshot {
  const audience = audienceOf(row, []);
  return audience.everyone
    ? { everyone: true, userIds: [] }
    : {
        everyone: false,
        userIds: audience.userIds.map((id) => id.toString()).sort(),
      };
}

function sameAudience(a: AudienceSnapshot, b: AudienceSnapshot): boolean {
  return (
    a.everyone === b.everyone &&
    a.userIds.length === b.userIds.length &&
    a.userIds.every((id, index) => id === b.userIds[index])
  );
}

// NOTE: The one path every write that can shrink who sees a project goes through (Codex r9 on
// #213): a move to another parent, a merge re-parenting the source's children, a change of access
// or members. Before the write, `audienceSnapshots` reads who sees each project it may affect (the
// project and every descendant that may inherit from it); after it, `changedAudiences` keeps those
// whose audience is another one now, with the audience they had. The written project's own activity
// carries its `audienceBefore`, and every other project in the map gets a `project.access_changed`
// of its own (`accessChangedActivities`), so a reader who lost a sub-project hears about that
// sub-project too.
// NOTE: Only under the tree lock, taken before any row lock, for a write that reads the audiences
// it may change: it has to read them after every other such write has committed (Codex r10 on #213).
// A deletion or a task move reads only the audience of the moment (`projectAudienceSnapshots`).
async function audienceSnapshots(
  tx: TransactionClient,
  ids: readonly bigint[],
): Promise<Map<bigint, AudienceSnapshot>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.project.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: AUDIENCE_SELECT,
  });
  return new Map(rows.map((row) => [row.id, audienceSnapshot(row)]));
}

interface AudienceChange {
  was: AudienceSnapshot;
  // NOTE: whether someone who saw the project before no longer does (not merely someone new in).
  shrank: boolean;
}

function lostSomeone(was: AudienceSnapshot, is: AudienceSnapshot): boolean {
  if (is.everyone) return false;
  if (was.everyone) return true;
  const now = new Set(is.userIds);
  return was.userIds.some((id) => !now.has(id));
}

// NOTE: For the tasks module: who sees each of `projectIds` now, by the participant rule, to record
// on a `task.deleted` or a `task.moved` as `audienceBefore` (see `audienceBeforeSql`).
export function projectAudienceSnapshots(
  tx: TransactionClient,
  projectIds: readonly bigint[],
): Promise<Map<bigint, AudienceSnapshot>> {
  return audienceSnapshots(tx, projectIds);
}

async function changedAudiences(
  tx: TransactionClient,
  before: ReadonlyMap<bigint, AudienceSnapshot>,
): Promise<Map<bigint, AudienceChange>> {
  const now = await audienceSnapshots(tx, [...before.keys()]);
  const changed = new Map<bigint, AudienceChange>();
  for (const [id, was] of before) {
    const is = now.get(id);
    if (!is) changed.set(id, { was, shrank: true });
    else if (!sameAudience(was, is)) {
      changed.set(id, { was, shrank: lostSomeone(was, is) });
    }
  }
  return changed;
}

function audienceMetaOf(
  changed: ReadonlyMap<bigint, AudienceChange>,
  id: bigint,
): { audienceBefore: AudienceSnapshot } | undefined {
  const change = changed.get(id);
  return change ? { audienceBefore: change.was } : undefined;
}

// NOTE: `project.access_changed` for every project in `changed` that lost someone and that this
// write does not already record an activity of its own for: a sub-project whose audience shrank
// because of a write on a project above it (one that only gained people needs no line: nobody has
// to drop it). `meta.causedBy` names that project by id.
function accessChangedActivities(
  changed: ReadonlyMap<bigint, AudienceChange>,
  recorded: ReadonlySet<bigint>,
  causedBy: bigint,
  actor: ProjectActor,
): RecordActivityInput[] {
  return [...changed]
    .filter(([id, change]) => change.shrank && !recorded.has(id))
    .map(([id, { was }]) => ({
      orgId: actor.viewer.orgId,
      entityType: "PROJECT" as const,
      entityId: id,
      actorId: actor.viewer.userId,
      actorVia: actor.via,
      action: "project.access_changed",
      meta: { causedBy: causedBy.toString(), audienceBefore: was },
    }));
}

// NOTE: Every live descendant of `roots` (the roots themselves left out), to the bottom of the
// tree: `UNION` drops a row it has already produced, so even a corrupted cycle ends, and no depth
// cap cuts off a descendant a move can legitimately leave more than `MAX_TREE_DEPTH` levels down
// (Codex r9 on #213). A move or a merge that gives a project a new parent changes the breadcrumb
// (`path`) and possibly the access of everything below it, for readers who may not see the project
// that moved: each descendant is announced to its own audience, and the event names only it (Codex
// r2 on #140).
async function descendantIds(
  tx: TransactionClient,
  roots: readonly bigint[],
): Promise<bigint[]> {
  if (roots.length === 0) return [];
  const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
    WITH RECURSIVE "below"("id") AS (
      SELECT "id" FROM "projects"
      WHERE "parent_id" = ANY(${[...roots]}::bigint[]) AND "deleted_at" IS NULL
      UNION
      SELECT p."id"
      FROM "projects" p JOIN "below" b ON p."parent_id" = b."id"
      WHERE p."deleted_at" IS NULL
    )
    SELECT "id" FROM "below"
  `;
  return rows.map((row) => row.id);
}

// NOTE: `formerly` is who could see a project before this write, for the writes that change it: a
// PATCH of privacy or members (one row, for every entry), and a move to another parent, which
// changes what the project and everything below it inherit (a map by project). Whoever just lost a
// project must reread too, or it stays in their tree.
type Announce = (
  entries: ReadonlyArray<{ projectId: bigint; action: ProjectChangeAction }>,
  formerly?: AudienceRow | ReadonlyMap<bigint, AudienceRow>,
) => Promise<void>;

// NOTE: The tasks a project write changed in a way their own tabs must hear, which today is the
// review requests it ended (`settleProjectReviews`): published as `tasks.changed` with the write's
// project announcements, by whoever owns the commit.
type AnnounceTasks = (events: readonly TaskEvent[]) => Promise<void>;

function inTransaction<T>(
  client: TransactionClient | undefined,
  changes: ProjectChange[] | undefined,
  run: (
    tx: TransactionClient,
    announce: Announce,
    announceTasks: AnnounceTasks,
  ) => Promise<T>,
): Promise<T> {
  const collectTasks =
    (tx: TransactionClient, into: ProjectChange[] | undefined): AnnounceTasks =>
    async (events) => {
      if (events.length === 0 || !into) return;
      for (const task of await withAudiences(tx, events)) into.push({ task });
    };
  const collect =
    (tx: TransactionClient, into: ProjectChange[] | undefined): Announce =>
    async (entries, formerly) => {
      if (entries.length === 0 || !into) return;
      // NOTE: deleted rows included: a deleted project is announced to whoever could see it.
      const rows = await tx.project.findMany({
        where: { id: { in: entries.map((entry) => entry.projectId) } },
        select: AUDIENCE_SELECT,
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      // NOTE: a `formerly` row is the same project before the write, so it names the same
      // organization; a write that hid it is why its admins are read too.
      const adminsByOrg = await activeAdminIds(
        tx,
        rows
          .filter((row) => !isPublicChain(row.kind, row.accessPaths))
          .map((row) => row.orgId),
      );
      for (const entry of entries) {
        const row = byId.get(entry.projectId);
        if (!row) continue;
        const admins = adminsByOrg.get(row.orgId) ?? [];
        const now = audienceOf(row, admins);
        const before =
          formerly instanceof Map ? formerly.get(entry.projectId) : formerly;
        into.push({
          ...entry,
          audience: before
            ? bothAudiences(audienceOf(before as AudienceRow, admins), now)
            : now,
        });
      }
    };
  // NOTE: every activity of a project write is held to its end and inserted in one batch
  // (`activitiesLast`). A write that trashes or moves tasks records theirs early (`task.deleted`,
  // `task.moved`) and then settles their review requests, which takes time whatever it waits on:
  // an activity already inserted would sit uncommitted past the `/changes` window (docs/api.md,
  // Codex r2 on fazer-ai/projects#262).
  const held = (tx: TransactionClient, into: ProjectChange[] | undefined) =>
    activitiesLast(tx, () =>
      run(tx, collect(tx, into), collectTasks(tx, into)),
    );
  if (client) return held(client, changes);
  const pending: ProjectChange[] = [];
  return prisma
    .$transaction((tx) => held(tx, pending))
    .then((result) => {
      for (const change of pending) publishChange(change);
      return result;
    });
}

export interface CreateProjectInput {
  title: string;
  parentId?: bigint | null;
  description?: string | null;
  color?: string | null;
  isPrivate?: boolean;
  access?: ProjectAccess;
  memberIds?: bigint[];
}

export async function createProject(
  input: CreateProjectInput,
  actor: ProjectActor,
  client?: TransactionClient,
  changes?: ProjectChange[],
): Promise<ProjectDetail> {
  const title = input.title.trim();
  if (!title) throw new ProjectRuleError("title_blank");
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, announce) => {
    await lockTree(tx);
    const parentId = input.parentId ?? null;
    const parent =
      parentId === null ? null : await requireParent(tx, viewer, parentId);
    const isPrivate =
      requestedPrivacy(
        input,
        parent === null ? null : visibilityOf(parent.kind, parent.accessPaths),
      ) ?? false;
    // NOTE: Creating a private project is making it private, so its author is a member.
    const members = resolveMembers({
      current: [],
      memberIds: dedupe(input.memberIds),
      enroll: isPrivate ? viewer.visibleAs : null,
    }).next;
    await requireActiveUsers(tx, members, viewer.orgId);
    const color = input.color ? normalizeColor(input.color) : null;
    const description = input.description ?? null;
    const { sortOrder, reindexed } = await reserveSiblingOrders(
      tx,
      parentId,
      1,
    );
    // NOTE: A child starts on its parent's workflow and is independent from then on: a later change
    // of the parent's workflow, or a move to another parent, never changes the child's. A root
    // project takes its organization's default workflow.
    const workflowId =
      parent === null
        ? (
            await tx.taskWorkflow.findFirstOrThrow({
              where: { orgId: viewer.orgId, isDefault: true },
              select: { id: true },
            })
          ).id
        : (
            await tx.project.findUniqueOrThrow({
              where: { id: parent.id },
              select: { workflowId: true },
            })
          ).workflowId;
    const created = await tx.project.create({
      data: {
        orgId: viewer.orgId,
        kind: "STANDARD",
        ownerId: viewer.visibleAs,
        parentId,
        workflowId,
        title,
        description,
        color,
        isPrivate,
        sortOrder,
        // NOTE: a member takes its project's organization through the composite key (S2b).
        members: { create: members.map((userId) => ({ userId })) },
      },
      select: { id: true },
    });
    const detail = await detailOrThrow(tx, viewer, created.id);
    await announce([
      { projectId: created.id, action: "created" },
      ...reindexed.map((sibling) => ({
        projectId: sibling.id,
        action: "moved" as const,
      })),
    ]);
    // NOTE: One batch insert, not `recordActivity` per row: see the note on `recordActivities`.
    // The overflow reindex above can renumber existing siblings even though nothing about THIS
    // create failed or was refused; each gets its own activity, see `reindexActivities`.
    await recordActivities(tx, [
      {
        orgId: viewer.orgId,
        entityType: "PROJECT" as const,
        entityId: created.id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "project.created",
        after: {
          title,
          kind: "STANDARD",
          parentId: idString(parentId),
          description,
          color,
          isPrivate,
          sortOrder: detail.sortOrder,
          memberIds: detail.memberIds,
        },
      },
      ...reindexActivities(reindexed, created.id, actor),
    ]);
    return detail;
  });
}

export interface ProjectPatch {
  title?: string;
  description?: string | null;
  color?: string | null;
  // NOTE: fazer-ai/projects#441. `color` goes back to the colored circle, `emoji` draws one; either
  // drops an uploaded image, which `setProjectIconImage` sets.
  icon?: ProjectIconInput;
  isPrivate?: boolean;
  access?: ProjectAccess;
  sortOrder?: number;
  memberIds?: bigint[];
  addMemberIds?: bigint[];
  removeMemberIds?: bigint[];
}

export async function updateProject(
  id: bigint,
  patch: ProjectPatch,
  actor: ProjectActor,
  client?: TransactionClient,
  changes?: ProjectChange[],
): Promise<ProjectDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, announce, announceTasks) => {
    // NOTE: A change of privacy rebuilds the access chains below the project, inside the trigger,
    // which takes the tree lock (fazer-ai/projects#204). Taking it here first, before the row lock,
    // keeps the order every structural write uses (tree, then rows): the other order deadlocks
    // with a create under this project, which holds the tree lock and needs a key-share lock on
    // this row for its foreign key.
    //
    // NOTE: A change of members takes it too, as every write that reads `audienceSnapshots` does
    // (moves and merges hold it already): the members of a project change who sees everything that
    // inherits from it, so two member edits on a project and on its child, each snapshotting before
    // the other commits, would both read the other's side as unchanged and neither would record the
    // child's `audienceBefore` (Codex r10 on #213). Serialized, the second reads after the first.
    if (
      patch.isPrivate !== undefined ||
      patch.access !== undefined ||
      patch.memberIds !== undefined ||
      patch.addMemberIds !== undefined ||
      patch.removeMemberIds !== undefined
    ) {
      await lockTree(tx);
    }
    const row = await lockVisible(tx, viewer, id);
    const isPrivate = requestedPrivacy(patch, parentVisibilityOf(row));

    // NOTE: Only what differs from the locked preimage is written. Omitted means untouched,
    // `null` clears, and a value equal to the current one is not a change.
    const data: {
      title?: string;
      description?: string | null;
      color?: string | null;
      iconEmoji?: string | null;
      iconId?: string | null;
      isPrivate?: boolean;
      sortOrder?: number;
    } = {};
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title) throw new ProjectRuleError("title_blank");
      if (title !== row.title) data.title = title;
    }
    if (
      patch.description !== undefined &&
      patch.description !== row.description
    ) {
      data.description = patch.description;
    }
    if (patch.color !== undefined) {
      const color = patch.color === null ? null : normalizeColor(patch.color);
      if (color !== row.color) data.color = color;
    }
    if (patch.icon !== undefined) {
      const emoji = patch.icon.kind === "emoji" ? patch.icon.emoji : null;
      if (emoji !== null && !isProjectEmoji(emoji)) {
        throw new ProjectRuleError("icon_emoji");
      }
      if (emoji !== row.iconEmoji) data.iconEmoji = emoji;
      if (row.iconId !== null) data.iconId = null;
    }
    if (patch.sortOrder !== undefined && patch.sortOrder !== row.sortOrder) {
      data.sortOrder = patch.sortOrder;
    }
    if (isPrivate !== undefined && isPrivate !== row.isPrivate) {
      data.isPrivate = isPrivate;
    }

    const becomingPrivate = data.isPrivate === true;
    const members = resolveMembers({
      current: row.members.map((m) => m.userId),
      memberIds: dedupe(patch.memberIds),
      addMemberIds: dedupe(patch.addMemberIds),
      removeMemberIds: dedupe(patch.removeMemberIds),
      enroll: becomingPrivate ? viewer.visibleAs : null,
    });
    const touchesAccess =
      data.isPrivate !== undefined ||
      members.added.length > 0 ||
      members.removed.length > 0;
    if (touchesAccess) {
      // NOTE: The Inbox is private by definition and has no members: the one change of access it
      // could take would expose it.
      if (row.kind === "PERSONAL") {
        throw new ProjectRuleError("inbox_locked");
      }
      if (!isOwnerOrAdmin(row, viewer)) {
        throw new ProjectForbiddenError("privacy");
      }
      await requireActiveUsers(tx, members.added, viewer.orgId);
    }

    const fields = Object.keys(data) as Array<keyof typeof data>;
    if (fields.length === 0 && !touchesAccess) {
      return detailOrThrow(tx, viewer, id);
    }
    // NOTE: who sees the project and everything below it, before the write (see
    // `audienceSnapshots`): a change of its access or members changes it for every sub-project
    // that inherits from it.
    const audienceBefore = touchesAccess
      ? await audienceSnapshots(tx, [id, ...(await descendantIds(tx, [id]))])
      : new Map<bigint, AudienceSnapshot>();
    const formerly = touchesAccess
      ? await tx.project.findUnique({ where: { id }, select: AUDIENCE_SELECT })
      : null;
    // NOTE: Prisma's `@updatedAt` only fires when `update()` changes at least one other field: an
    // update called with a genuinely empty `data` is a no-op for that column (measured, see the
    // same fix on tasks.service's assignment-/label-only PATCH). A member-only PATCH
    // (`touchesAccess` with no scalar field changed) leaves `data` empty, but the project itself
    // changed, since its membership did, so `updatedAt` is set explicitly for exactly that case,
    // without widening `data`'s own type (`fields` below is derived from it to build the activity).
    await tx.project.update({
      where: { id },
      data: fields.length === 0 ? { updatedAt: new Date() } : data,
    });
    // NOTE: the image the project no longer shows: its objects go with the sweep, as a replaced
    // profile photo's do when the delete after the commit is not reached.
    if (data.iconId === null) await retire(tx, row.iconId, new Date());
    if (members.removed.length > 0) {
      await tx.projectMember.deleteMany({
        where: { projectId: id, userId: { in: members.removed } },
      });
    }
    if (members.added.length > 0) {
      await tx.projectMember.createMany({
        data: members.added.map((userId) => ({
          projectId: id,
          userId,
          orgId: viewer.orgId,
        })),
      });
    }
    const detail = await detailOrThrow(tx, viewer, id);
    // NOTE: who could see the project before, on the activities of the change that can hide it
    // (`project.updated` for privacy, `project.member_removed`), so `/changes` reaches whoever lost
    // it. An added member only widens the audience, so their row carries nothing.
    const changedAccess = await changedAudiences(tx, audienceBefore);
    const audienceMeta = audienceMetaOf(changedAccess, id);

    await announce(
      [{ projectId: id, action: "updated" }],
      formerly ?? undefined,
    );
    // NOTE: fazer-ai/projects#259. An approver who just lost the project loses the review requests
    // on its tasks, and whoever asked hears of it. The same for every project below that inherits
    // from this one (fazer-ai/projects#204): the ones whose audience was read above.
    if (touchesAccess) {
      await announceTasks(
        await settleProjectReviews(
          tx,
          [...audienceBefore.keys()],
          reviewActor(actor),
        ),
      );
    }
    // NOTE: The activities come last, right before the commit (see docs/api.md on why the window
    // of `/changes` depends on it). `before`/`after` carry only the fields that changed.
    if (fields.length > 0) {
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const field of fields) {
        before[field] = row[field];
        after[field] = data[field];
      }
      await recordActivity(tx, {
        orgId: viewer.orgId,
        entityType: "PROJECT",
        entityId: id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "project.updated",
        before,
        after,
        meta: audienceMeta,
      });
    }
    // NOTE: One batch insert, not `recordActivity` per member: a patch touching many members would
    // otherwise hold the FIRST activity's row uncommitted for the whole loop, which can exceed
    // `CHANGES_VISIBILITY_DELAY_MS` well before this transaction commits (see the note on
    // `recordActivities`).
    const memberActivities: RecordActivityInput[] = [
      ...members.added.map((userId) => ({
        orgId: viewer.orgId,
        entityType: "PROJECT" as const,
        entityId: id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "project.member_added" as const,
        meta: { userId: userId.toString() },
      })),
      ...members.removed.map((userId) => ({
        orgId: viewer.orgId,
        entityType: "PROJECT" as const,
        entityId: id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "project.member_removed" as const,
        meta: { userId: userId.toString(), ...audienceMeta },
      })),
      ...accessChangedActivities(changedAccess, new Set([id]), id, actor),
    ];
    await recordActivities(tx, memberActivities);
    return detail;
  });
}

// NOTE: fazer-ai/projects#441. The project as the holder of an uploaded icon: whoever sees it may
// change it, as its color. The emoji it had, or the image it replaces, goes; the change is a
// `project.updated` and is announced like any other, through `changes`.
function iconHolder(
  id: bigint,
  actor: ProjectActor,
  changes: ProjectChange[],
): PhotoHolder<ProjectDetailRow> {
  const { viewer } = actor;
  return {
    owner: { projectId: id, orgId: viewer.orgId },
    lock: (tx) => lockVisible(tx, viewer, id),
    point: (tx, row, iconId, now) =>
      inTransaction(tx, changes, async (tx, announce) => {
        await tx.project.update({
          where: { id },
          data: { iconId, iconEmoji: null },
        });
        const replaced = await retire(tx, row.iconId, now);
        await announce([{ projectId: id, action: "updated" }]);
        await recordActivity(tx, {
          orgId: viewer.orgId,
          entityType: "PROJECT",
          entityId: id,
          actorId: viewer.userId,
          actorVia: actor.via,
          action: "project.updated",
          before: { iconEmoji: row.iconEmoji, iconId: row.iconId },
          after: { iconEmoji: null, iconId },
        });
        return { replaced };
      }),
  };
}

// NOTE: Makes `bytes` (JPEG, PNG or WebP, checked by decoding) the project's icon through the profile
// photo pipeline, under `project-icons/<id>/`, in a transaction of its own.
export async function setProjectIconImage(
  id: bigint,
  bytes: Uint8Array,
  actor: ProjectActor,
): Promise<ProjectDetail> {
  const changes: ProjectChange[] = [];
  await storePhoto(iconHolder(id, actor, changes), bytes);
  for (const change of changes) publishChange(change);
  const detail = await getProject(actor.viewer, id);
  if (!detail) throw new ProjectNotFoundError("project");
  return detail;
}

// NOTE: The same in two steps, for a caller that owns the transaction (the MCP's ledger): the image
// staged before it (the bucket I/O), then published inside it. A staged image never published is the
// sweep's. The icon it replaces is marked removed, and its objects go with the sweep.
export function stageProjectIcon(
  id: bigint,
  orgId: bigint,
  bytes: Uint8Array,
): Promise<StagedPhoto> {
  return stagePhoto({ projectId: id, orgId }, bytes);
}

export async function publishProjectIcon(
  id: bigint,
  staged: StagedPhoto,
  actor: ProjectActor,
  tx: TransactionClient,
  changes: ProjectChange[],
): Promise<ProjectDetail> {
  await publishStaged(tx, iconHolder(id, actor, changes), staged, new Date());
  return detailOrThrow(tx, actor.viewer, id);
}

// NOTE: `audienceChanged` says whether the set of people who can see the moved project is another
// one after the move (admins left out, they see it either way): an INHERIT project takes the
// branch it lands in, a PRIVATE or RESTRICTED one keeps its own people wherever it goes.
export interface MovedProject extends ProjectDetail {
  audienceChanged: boolean;
}

export async function moveProject(
  id: bigint,
  target: { parentId: bigint | null; beforeId: bigint | null },
  actor: ProjectActor,
  client?: TransactionClient,
  changes?: ProjectChange[],
): Promise<MovedProject> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, announce, announceTasks) => {
    await lockTree(tx);
    const row = await lockVisible(tx, viewer, id);
    if (row.kind === "PERSONAL") throw new ProjectRuleError("inbox_locked");
    const parentId = target.parentId;
    if (parentId !== null) {
      if (parentId === id) throw new ProjectRuleError("cycle");
      await requireParent(tx, viewer, parentId);
      if ((await ancestorChain(tx, parentId)).includes(id)) {
        throw new ProjectRuleError("cycle");
      }
    }

    // NOTE: `FOR UPDATE`, so a concurrent PATCH on one of these siblings cannot write a `sortOrder`
    // this loop then silently overwrites (or claims is unchanged) based on a stale read (see the
    // note on the merge's children read). Locked in ID order, which is stable (unlike `sort_order`,
    // the very thing the caller may be waiting to change).
    await tx.$queryRaw`
      SELECT "id" FROM "projects"
      WHERE "parent_id" IS NOT DISTINCT FROM ${parentId}
        AND "deleted_at" IS NULL AND "kind" = 'STANDARD' AND "id" != ${id}
      ORDER BY "id" ASC
      FOR UPDATE
    `;
    // NOTE: A second, unlocked read for the order itself: see the note on `reserveSiblingOrders`'s
    // own pair of queries for why this cannot be the locked rows sorted in application code
    // (PostgreSQL's title collation, not JavaScript's `localeCompare`, is what a listing agrees
    // with).
    const siblings = await tx.$queryRaw<
      Array<{ id: bigint; sortOrder: number }>
    >`
      SELECT "id", "sort_order" AS "sortOrder" FROM "projects"
      WHERE "parent_id" IS NOT DISTINCT FROM ${parentId}
        AND "deleted_at" IS NULL AND "kind" = 'STANDARD' AND "id" != ${id}
      ORDER BY "sort_order" ASC, "title" ASC, "id" ASC
    `;
    // NOTE: A position is named by a sibling the caller can SEE; an invisible one answers exactly
    // like one that does not exist.
    if (target.beforeId !== null) {
      const before = await tx.project.findFirst({
        where: { AND: [{ id: target.beforeId }, visibleWhere(viewer)] },
        select: { id: true },
      });
      if (!before) throw new ProjectRuleError("before_not_sibling");
    }
    const order = planSiblingOrder(
      siblings.map((s) => s.id),
      id,
      target.beforeId,
    );
    if (!order) throw new ProjectRuleError("before_not_sibling");

    const current = new Map(siblings.map((s) => [s.id, s.sortOrder]));
    let sortOrder = row.sortOrder;
    // NOTE: Every sibling this loop actually renumbers, with its own before/after sortOrder. Each
    // gets its OWN `project.moved` below, attributed to ITS OWN entityId: recording the reindex
    // signal only on the MOVED project (an earlier version did that, tracking just a boolean) means
    // a reader who cannot see the moved project — a private project reordering PUBLIC siblings on
    // its way past them, say — never learns those siblings changed, even though `/tree` already
    // shows them the new order. A reindexed sibling's own activity is the fix: that reader CAN see
    // the sibling, so its own entityId is what reaches their feed.
    const reindexed: Array<{ id: bigint; before: number; after: number }> = [];
    for (const [index, siblingId] of order.entries()) {
      const next = sortOrderAt(index);
      if (siblingId === id) {
        sortOrder = next;
        continue;
      }
      const before = current.get(siblingId);
      if (before !== next) {
        reindexed.push({ id: siblingId, before: before ?? next, after: next });
        await tx.project.update({
          where: { id: siblingId },
          data: { sortOrder: next },
        });
      }
    }
    const changed =
      parentId !== row.parentId ||
      sortOrder !== row.sortOrder ||
      reindexed.length > 0;
    // NOTE: Another parent is another branch to inherit from (fazer-ai/projects#204): who could see
    // the project and everything below it is read before the move, so whoever loses them hears it.
    const below =
      parentId !== row.parentId ? await descendantIds(tx, [id]) : [];
    const formerly =
      parentId !== row.parentId
        ? new Map(
            (
              await tx.project.findMany({
                where: { id: { in: [id, ...below] } },
                select: AUDIENCE_SELECT,
              })
            ).map((before) => [before.id, before] as const),
          )
        : undefined;
    if (parentId !== row.parentId || sortOrder !== row.sortOrder) {
      await tx.project.update({ where: { id }, data: { parentId, sortOrder } });
    }
    const detail = await detailOrThrow(tx, viewer, id);
    const changedAccess = formerly
      ? await changedAudiences(
          tx,
          new Map(
            [...formerly].map(([projectId, before]) => [
              projectId,
              audienceSnapshot(before),
            ]),
          ),
        )
      : new Map<bigint, AudienceChange>();
    // NOTE: A move that changes who sees the project, or any sub-project that inherits from it, is a
    // change of privacy, and needs the same authority (Codex r18 on #213): without it, a member of a
    // private parent could move an inheriting child to the root and open it to everyone. The throw
    // rolls the move back.
    if (changedAccess.size > 0 && !isOwnerOrAdmin(row, viewer)) {
      throw new ProjectForbiddenError("privacy");
    }
    const audienceMeta = audienceMetaOf(changedAccess, id);
    if (changed) {
      await announce(
        [id, ...reindexed.map((sibling) => sibling.id), ...below].map(
          (projectId) => ({ projectId, action: "moved" as const }),
        ),
        formerly,
      );
      // NOTE: fazer-ai/projects#259. Under another parent the project, and everything below that
      // inherits from it, may be seen by other people (fazer-ai/projects#204): an approver the
      // move left out loses the review requests there.
      await announceTasks(
        await settleProjectReviews(tx, [id, ...below], reviewActor(actor)),
      );
      // NOTE: One batch insert, not `recordActivity` per row: see the note on `recordActivities`.
      await recordActivities(tx, [
        {
          orgId: viewer.orgId,
          entityType: "PROJECT" as const,
          entityId: id,
          actorId: viewer.userId,
          actorVia: actor.via,
          action: "project.moved",
          before: {
            parentId: idString(row.parentId),
            sortOrder: row.sortOrder,
          },
          after: { parentId: idString(parentId), sortOrder },
          meta: audienceMeta,
        },
        ...reindexActivities(reindexed, id, actor),
        ...accessChangedActivities(changedAccess, new Set([id]), id, actor),
      ]);
    }
    return { ...detail, audienceChanged: audienceMeta !== undefined };
  });
}

export async function mergeProject(
  id: bigint,
  intoId: bigint,
  actor: ProjectActor,
  client?: TransactionClient,
  changes?: ProjectChange[],
): Promise<ProjectDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, announce, announceTasks) => {
    await lockTree(tx);
    // NOTE: Both rows are locked in id order, so two merges naming the same pair cannot deadlock.
    const [first, second] = id < intoId ? [id, intoId] : [intoId, id];
    await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${first} FOR UPDATE`;
    const source = await lockVisible(tx, viewer, id);
    if (intoId === id) throw new ProjectRuleError("merge_self");
    if (second !== id) {
      await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${second} FOR UPDATE`;
    }
    const target = (await tx.project.findFirst({
      where: { AND: [{ id: intoId }, visibleWhere(viewer)] },
      select: DETAIL_SELECT,
    })) as ProjectDetailRow | null;
    if (!target) throw new ProjectNotFoundError("target");
    if (source.kind === "PERSONAL") {
      throw new ProjectRuleError("inbox_locked");
    }
    if (target.kind === "PERSONAL") throw new ProjectRuleError("into_inbox");
    // NOTE: A merged project is a redirect, not a place: merging it again, or into it, would chain
    // redirects nobody follows.
    if (source.mergedIntoId !== null || target.mergedIntoId !== null) {
      throw new ProjectRuleError("merged");
    }
    // NOTE: Merging into a descendant would hand the source's subtree to a node inside it: the
    // re-parented children would close a cycle through the target.
    if ((await ancestorChain(tx, intoId)).includes(id)) {
      throw new ProjectRuleError("cycle");
    }

    const context = {
      tx,
      actorId: viewer.userId,
      actorVia: actor.via,
      orgId: viewer.orgId,
    };
    // NOTE: the source's tasks take the target's audience; each `task.moved` records who saw them
    // in the source, even when the target has the same audience, since the target can narrow before
    // that reader polls (Codex r13 and r15 on #213).
    const tasksAudienceBefore = (await audienceSnapshots(tx, [id])).get(id);
    const movedTasks = await moveAllFromProject(id, intoId, context);
    // NOTE: `task.moved` is computed into activity data below (`movedTaskActivities`) and batched
    // into this function's own final activity phase, after every blocking operation of THIS
    // transaction.

    // NOTE: `FOR UPDATE` here, not a plain `findMany`, for the same reason a PATCH reads its
    // preimage under a row lock: without it, a PATCH on one of these children (which takes no tree
    // lock, only this row's) can change its `sortOrder` after this read and before the update three
    // lines down, and the activity below would record a `before` that never preceded the PATCH's
    // own `before`/`after` pair in the audit trail. Locked in ID order (deadlock-safe: every OTHER
    // writer that locks more than one of these rows at once already serializes behind `lockTree`
    // above, and a PATCH locks one row).
    await tx.$queryRaw`
      SELECT "id" FROM "projects"
      WHERE "parent_id" = ${id} AND "deleted_at" IS NULL
      ORDER BY "id" ASC
      FOR UPDATE
    `;
    // NOTE: A second, unlocked read for the order itself: see the note on `reserveSiblingOrders`'s
    // own pair of queries for why this cannot be the locked rows sorted in application code
    // (PostgreSQL's title collation, not JavaScript's `localeCompare`, is what a listing agrees
    // with).
    const children = await tx.$queryRaw<
      Array<{ id: bigint; sortOrder: number }>
    >`
      SELECT "id", "sort_order" AS "sortOrder" FROM "projects"
      WHERE "parent_id" = ${id} AND "deleted_at" IS NULL
      ORDER BY "sort_order" ASC, "title" ASC, "id" ASC
    `;
    // NOTE: One reservation for every moved child up front, not one `reserveSiblingOrders` call per
    // child: reindexing the target's siblings partway through the loop would invalidate the plain
    // `sortOrder + SORT_STEP` increments already handed out below.
    // NOTE: the children change branch, so who sees them and every project below them is read before
    // they move (Codex r9 on #213): whoever loses one hears it, in realtime and in `/changes`.
    const below = await descendantIds(
      tx,
      children.map((child) => child.id),
    );
    const formerly = new Map(
      (
        await tx.project.findMany({
          where: {
            id: { in: [...children.map((child) => child.id), ...below] },
          },
          select: AUDIENCE_SELECT,
        })
      ).map((before) => [before.id, before] as const),
    );
    const reserved = await reserveSiblingOrders(tx, intoId, children.length);
    let sortOrder = reserved.sortOrder;
    const moved: Array<{ id: bigint; before: number; after: number }> = [];
    for (const child of children) {
      await tx.project.update({
        where: { id: child.id },
        data: { parentId: intoId, sortOrder },
      });
      moved.push({ id: child.id, before: child.sortOrder, after: sortOrder });
      sortOrder += SORT_STEP;
    }
    const archivedAt = source.archivedAt ?? new Date();
    await tx.project.update({
      where: { id },
      data: { mergedIntoId: intoId, archivedAt },
    });

    // NOTE: A project already redirecting to `id` (X merged into it earlier) would otherwise keep
    // pointing at `id` after `id` itself becomes a redirect, chaining two hops instead of one and
    // leaving X's `GET` broken the moment `id` (now an empty, archived husk) is deleted. Retargeting
    // here keeps the contract in docs/projects.md: `GET` on a merged project always answers in one
    // hop. Locked with the rest of this transaction's structural writes (behind `lockTree` above);
    // nothing else can be writing `mergedIntoId` concurrently.
    const incomingRedirects = await tx.project.findMany({
      where: { mergedIntoId: id },
      select: { id: true },
    });
    if (incomingRedirects.length > 0) {
      await tx.project.updateMany({
        where: { mergedIntoId: id },
        data: { mergedIntoId: intoId },
      });
    }

    const detail = await detailOrThrow(tx, viewer, id);
    const changedAccess = await changedAudiences(
      tx,
      new Map(
        [...formerly].map(([projectId, before]) => [
          projectId,
          audienceSnapshot(before),
        ]),
      ),
    );
    // NOTE: the children change branch, which changes who sees them and what inherits from them:
    // the same authority as a move that does (see `moveProject`), on the project being merged.
    if (changedAccess.size > 0 && !isOwnerOrAdmin(source, viewer)) {
      throw new ProjectForbiddenError("privacy");
    }

    // NOTE: the target is announced on its own: whoever sees it but not the source still has new
    // tasks and children under it.
    await announce(
      [
        { projectId: id, action: "merged" },
        { projectId: intoId, action: "updated" },
        ...[...moved, ...reserved.reindexed].map((sibling) => ({
          projectId: sibling.id,
          action: "moved" as const,
        })),
        ...below.map((projectId) => ({ projectId, action: "moved" as const })),
        ...incomingRedirects.map((redirect) => ({
          projectId: redirect.id,
          action: "merged" as const,
        })),
      ],
      formerly,
    );
    // NOTE: fazer-ai/projects#259. The tasks moved under the target's access rules, and so did
    // the re-parented children and everything that inherits from them (fazer-ai/projects#204).
    await announceTasks(
      await settleProjectReviews(
        tx,
        [intoId, ...moved.map((child) => child.id), ...below],
        reviewActor(actor),
      ),
    );
    // NOTE: One batch insert, not `recordActivity` per row: a merge carrying over many tasks,
    // re-parenting many children or retargeting many redirects would otherwise hold the FIRST
    // activity's row uncommitted for the whole loop. See the note on `recordActivities`, and on
    // `movedTaskActivities` for why the tasks' own `task.moved` is computed here rather than
    // recorded where `moveAllFromProject` moved them.
    await recordActivities(tx, [
      ...movedTaskActivities(
        movedTasks,
        id,
        intoId,
        context,
        tasksAudienceBefore,
      ),
      ...moved.map((child) => ({
        orgId: viewer.orgId,
        entityType: "PROJECT" as const,
        entityId: child.id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "project.moved" as const,
        before: { parentId: id.toString(), sortOrder: child.before },
        after: { parentId: intoId.toString(), sortOrder: child.after },
        meta: {
          mergedFromId: id.toString(),
          ...audienceMetaOf(changedAccess, child.id),
        },
      })),
      ...accessChangedActivities(
        changedAccess,
        new Set(moved.map((child) => child.id)),
        id,
        actor,
      ),
      ...incomingRedirects.map((redirect) => ({
        orgId: viewer.orgId,
        entityType: "PROJECT" as const,
        entityId: redirect.id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "project.merged" as const,
        before: { mergedIntoId: id.toString() },
        after: { mergedIntoId: intoId.toString() },
        meta: { retargetedFrom: id.toString() },
      })),
      ...reindexActivities(reserved.reindexed, intoId, actor),
    ]);
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "PROJECT",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "project.merged",
      before: {
        mergedIntoId: null,
        ...(source.archivedAt ? {} : { archivedAt: null }),
      },
      after: {
        mergedIntoId: intoId.toString(),
        ...(source.archivedAt ? {} : { archivedAt: iso(archivedAt) }),
      },
      meta: { intoId: intoId.toString(), movedTasks: movedTasks.length },
    });
    return detail;
  });
}

// NOTE: Idempotent both ways: archiving an archived project (or unarchiving an active one) answers
// with the current state and records nothing. Children are left alone either way; an archived
// parent's children stay in the tree, pointing at a node the default tree no longer returns.
export async function setArchived(
  id: bigint,
  archived: boolean,
  actor: ProjectActor,
  client?: TransactionClient,
  changes?: ProjectChange[],
): Promise<ProjectDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, announce) => {
    const row = await lockVisible(tx, viewer, id);
    if (row.kind === "PERSONAL") throw new ProjectRuleError("inbox_locked");
    // NOTE: Unarchiving a merge's source would put back a project whose children and tasks now
    // live in the target.
    if (!archived && row.mergedIntoId !== null) {
      throw new ProjectRuleError("merged");
    }
    if ((row.archivedAt !== null) === archived) {
      return detailOrThrow(tx, viewer, id);
    }
    const archivedAt = archived ? new Date() : null;
    await tx.project.update({ where: { id }, data: { archivedAt } });
    const detail = await detailOrThrow(tx, viewer, id);
    await announce([
      { projectId: id, action: archived ? "archived" : "unarchived" },
    ]);
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "PROJECT",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: archived ? "project.archived" : "project.unarchived",
      before: { archivedAt: iso(row.archivedAt) },
      after: { archivedAt: iso(archivedAt) },
    });
    return detail;
  });
}

export interface DeleteProjectOptions {
  // NOTE: the tree menu's own "Delete" only offers itself on a project `isDeletable` (client-side,
  // possibly stale) called empty; without this flag the server accepts the request as written and
  // cascades the trash to whatever tasks are there NOW, silently deleting one added after the menu
  // read the tree (round 8 review). A caller that means "this is a general delete, cascade
  // whatever it holds" (an API consumer, a future bulk action) omits the flag and keeps today's
  // behavior; the client's own "empty project" affordance always sets it.
  ifEmpty?: boolean;
}

export async function deleteProject(
  id: bigint,
  actor: ProjectActor,
  client?: TransactionClient,
  options: DeleteProjectOptions = {},
  changes?: ProjectChange[],
): Promise<void> {
  const { viewer } = actor;
  await inTransaction(client, changes, async (tx, announce, announceTasks) => {
    await lockTree(tx);
    const row = await lockVisible(tx, viewer, id);
    if (row.kind === "PERSONAL") throw new ProjectRuleError("inbox_locked");
    if (!isOwnerOrAdmin(row, viewer)) throw new ProjectForbiddenError("delete");
    const children = await tx.project.count({
      where: { parentId: id, deletedAt: null },
    });
    if (children > 0) throw new ProjectRuleError("has_children");
    if (options.ifEmpty) {
      // NOTE: same scope `deleteAllFromProject` itself trashes (`projectId`, `deletedAt: null`,
      // open and closed tasks alike) — checked inside this same transaction, right before it, so
      // nothing committed between the client's stale read and this request can slip through.
      const taskCount = await tx.task.count({
        where: { projectId: id, deletedAt: null },
      });
      if (taskCount > 0) throw new ProjectRuleError("not_empty");
    }
    await deleteAllFromProject(id, {
      tx,
      actorId: viewer.userId,
      actorVia: actor.via,
      orgId: viewer.orgId,
    });
    // NOTE: a deletion hides the project from everyone, so it always records who saw it then (see
    // `audienceBeforeSql`): those readers get the line even after the branch above narrows.
    const audienceBefore = (await audienceSnapshots(tx, [id])).get(id);
    const deletedAt = new Date();
    // NOTE: fazer-ai/projects#441. A deleted project's uploaded icon goes with it: retired here, its
    // objects are the sweep's, which only acts on a photo nobody shows (Codex r1 on #452).
    await tx.project.update({
      where: { id },
      data: { deletedAt, ...(row.iconId !== null && { iconId: null }) },
    });
    await retire(tx, row.iconId, deletedAt);
    await announce([{ projectId: id, action: "deleted" }]);
    // NOTE: fazer-ai/projects#259. Its tasks went to the trash, and their review requests with them.
    await announceTasks(
      await settleProjectReviews(tx, [id], reviewActor(actor)),
    );
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "PROJECT",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "project.deleted",
      before: { deletedAt: null },
      after: { deletedAt: deletedAt.toISOString() },
      meta: audienceBefore ? { audienceBefore } : undefined,
    });
  });
}
