import { type Context, Elysia, t } from "elysia";
import {
  BodyTooLarge,
  photoRuleMessage,
  readBounded,
} from "@/api/features/core/principals/photos.controller";
import {
  PHOTO_CONTENT_TYPE,
  PHOTO_MAX_BYTES,
  PHOTO_SIZES,
  PhotoRuleError,
} from "@/api/features/core/principals/photos.service";
import {
  PEOPLE_QUERY,
  serializePeopleOfProject,
} from "@/api/features/core/principals/principals.http";
import { ProjectPeoplePageSchema } from "@/api/features/core/principals/principals.schemas";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { searchPeopleOfProject } from "@/api/features/tasks/projects/access.service";
import { servedProjectIcon } from "@/api/features/tasks/projects/projects.icon";
import {
  COLOR_PATTERN,
  MembersConflictError,
} from "@/api/features/tasks/projects/projects.rules";
import {
  ProjectAudienceSchema,
  ProjectSchema,
  ProjectTreeSchema,
} from "@/api/features/tasks/projects/projects.schemas";
import {
  createProject,
  deleteProject,
  ensurePersonalInbox,
  getProject,
  getProjectAudience,
  isProjectAuthorized,
  isProjectVisible,
  listTree,
  type MovedProject,
  mergeProject,
  moveProject,
  PROJECT_ACCESS,
  type ProjectChange,
  type ProjectDetail,
  ProjectForbiddenError,
  ProjectNotFoundError,
  ProjectRuleError,
  type ProjectViewer,
  publishChange,
  setArchived,
  setProjectIconImage,
  updateProject,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import { REFUSAL_CODES } from "@/api/features/tasks/tasks/refusal-codes";
import { ruleRefused } from "@/api/features/tasks/tasks/tasks.http";
import { withActorCredential } from "@/api/lib/actor-key";
import { presentCommitted } from "@/api/lib/after-commit";
import { authPlugin, type Principal } from "@/api/lib/auth";
import { idOfNumber } from "@/api/lib/entity-numbers";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  binaryResponse,
  doc,
  docText,
  errors,
  fieldDescriptions,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { extend, SuccessSchema } from "@/api/lib/response-schemas";
import type { TransactionClient } from "@/api/lib/tx";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import { PROJECT_EMOJI_MAX_LENGTH } from "@/shared/project-icon";
import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_TITLE_MAX_LENGTH,
} from "@/shared/text-limits";

const Id = t.String({ pattern: ID_PATTERN });
const IdParam = t.Object({ id: Id });
const TITLE = { minLength: 1, maxLength: PROJECT_TITLE_MAX_LENGTH } as const;
const DESCRIPTION = { maxLength: PROJECT_DESCRIPTION_MAX_LENGTH } as const;
const MEMBER_LIST = t.Array(Id, { maxItems: 200 });
const ACCESS = literalUnion(PROJECT_ACCESS);
// NOTE: `sortOrder` is a PostgreSQL `integer`; past it the write would fail as a 500.
const SORT_ORDER = t.Integer({
  minimum: -2_147_483_648,
  maximum: 2_147_483_647,
});

// NOTE: fazer-ai/projects#441. The two forms a write sends; an image goes up on `PUT /:id/icon`.
const ICON_INPUT = t.Union([
  t.Object({ kind: t.Literal("color") }),
  t.Object({
    kind: t.Literal("emoji"),
    emoji: t.String({ minLength: 1, maxLength: PROJECT_EMOJI_MAX_LENGTH }),
  }),
]);
const ICON_ID = t.String({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
});

// NOTE: One answer per refusal the service can raise. 404 for anything the caller cannot see
// (including a referenced parent or merge target), never 403, so a probe learns nothing; 403 only
// for a project the caller does see but may not change that way; 422 for a rule of the tree.
export function projectError(
  error: unknown,
): { status: number; error: string; extra?: { code: string } } | null {
  if (error instanceof ProjectNotFoundError) {
    if (error.which === "parent") {
      return {
        status: 404,
        error: translate(
          "errors.projectParentNotFound",
          "Parent project not found",
        ),
      };
    }
    if (error.which === "target") {
      return {
        status: 404,
        error: translate(
          "errors.projectMergeTargetNotFound",
          "Target project not found",
        ),
      };
    }
    return notFound();
  }
  if (error instanceof ProjectForbiddenError) {
    return {
      status: 403,
      error:
        error.reason === "delete"
          ? translate(
              "errors.projectDeleteForbidden",
              "Only the project owner or an admin can delete a project",
            )
          : translate(
              "errors.projectAccessForbidden",
              "Only the project owner or an admin can change its privacy or members",
            ),
    };
  }
  if (error instanceof MembersConflictError) {
    return {
      status: 422,
      error: translate(
        "errors.projectMembersConflict",
        "memberIds cannot be combined with addMemberIds or removeMemberIds, and a user cannot be both added and removed",
      ),
      extra: { code: REFUSAL_CODES.projectSet.membersConflict },
    };
  }
  if (error instanceof ProjectRuleError) {
    return {
      status: 422,
      error: ruleMessage(error.rule),
      extra: { code: REFUSAL_CODES.project[error.rule] },
    };
  }
  // NOTE: fazer-ai/projects#441. An uploaded icon is checked as a profile photo is.
  if (error instanceof PhotoRuleError) {
    const code = REFUSAL_CODES.projectIcon[error.rule];
    return {
      status: code === null ? 413 : 422,
      error: photoRuleMessage(error.rule),
      ...(code !== null && { extra: { code } }),
    };
  }
  return null;
}

function ruleMessage(rule: ProjectRuleError["rule"]): string {
  switch (rule) {
    case "cycle":
      return translate(
        "errors.projectCycle",
        "A project cannot be placed under itself or one of its descendants",
      );
    case "tree_too_deep":
      return translate(
        "errors.projectTreeTooDeep",
        "The tree is too deep here to verify safely; move a project closer to the root first",
      );
    case "inbox_locked":
      return translate(
        "errors.projectInboxLocked",
        "The personal project cannot be moved, merged, archived, deleted or shared",
      );
    case "into_inbox":
      return translate(
        "errors.projectIntoInbox",
        "A personal project cannot contain projects or be a merge target",
      );
    case "merge_self":
      return translate(
        "errors.projectMergeSelf",
        "A project cannot be merged into itself",
      );
    case "merged":
      return translate(
        "errors.projectMerged",
        "A merged project is a redirect: it cannot be merged, unarchived or receive projects",
      );
    case "has_children":
      return translate(
        "errors.projectHasChildren",
        "A project with sub-projects cannot be deleted",
      );
    case "not_empty":
      return translate(
        "errors.projectNotEmpty",
        "A task was added to this project since it was last read; refresh and try again",
      );
    case "before_not_sibling":
      return translate(
        "errors.projectBeforeNotSibling",
        "beforeId must be a sibling under the target parent",
      );
    case "not_a_member":
      return translate(
        "errors.notAMember",
        "Everyone named must be a member of the organization, or an agent of one",
      );
    case "unknown_member":
      return translate(
        "errors.projectUnknownMember",
        "Every member must be an existing, active user",
      );
    case "title_blank":
      return translate("errors.projectTitleBlank", "Title cannot be blank");
    case "access_at_root":
      return translate(
        "errors.projectAccessAtRoot",
        "A project at the root is PUBLIC or PRIVATE; INHERIT and RESTRICTED need a parent",
      );
    case "access_public_below_private":
      return translate(
        "errors.projectAccessPublicBelowPrivate",
        "A project under a parent that is not public cannot be PUBLIC; add members to widen it instead",
      );
    case "access_conflict":
      return translate(
        "errors.projectAccessConflict",
        "access and isPrivate ask for different things; send one of them",
      );
    case "icon_emoji":
      return translate(
        "errors.projectIconEmoji",
        "The icon must be a single emoji",
      );
    case "icon_image_alone":
      return translate(
        "errors.projectIconImageAlone",
        "An image icon is sent on its own, with no other field to change",
      );
  }
}

function notFoundAnswer(set: { status?: number | string }) {
  set.status = 404;
  return { error: notFound().error };
}

function notFound() {
  return {
    status: 404,
    error: translate("errors.projectNotFound", "Project not found"),
  };
}

// NOTE: Ids in a body that no row can have (past the signed-bigint ceiling) are answered like ids
// that exist nowhere: a parent or a target is a 404, a member is a 422.
function parseIds(raw: readonly string[] | undefined): bigint[] | undefined {
  if (raw === undefined) return undefined;
  return raw.map((value) => {
    const id = parseId(value);
    if (id === null) throw new ProjectRuleError("unknown_member");
    return id;
  });
}

// NOTE: a project named on the wire is named by its number in the caller's organization (S4b,
// docs/organizations.md section 4.2); a number nobody there has is the same refusal as an id nobody
// has.
async function parseReference(
  orgId: bigint,
  raw: string,
  which: ProjectNotFoundError["which"],
): Promise<bigint> {
  const id = await idOfNumber("project", orgId, raw);
  if (id === null) throw new ProjectNotFoundError(which);
  return id;
}

interface WriteContext {
  principal: Principal;
  request: Request;
  headers: Record<string, string | undefined>;
  body: unknown;
  set: Context["set"];
}

// NOTE: `prepare` runs on EVERY call, replay included, before the idempotency ledger is even
// consulted: it is where a route parses `params.id` and the ids its body references (so a bad id
// throws INSIDE this function's try/catch, never before it) and reauthorizes them for the
// credential asking NOW. A replay must not be authorized by the credential that happened to record
// it; see the note on `isProjectVisible`. `run` (which builds the ledger's cached response) is
// only ever invoked on a fresh execution, with what `prepare` produced.
type Prepare<P> = () => Promise<P>;

// NOTE: Every write under /projects goes through the idempotency ledger, and the service call runs
// in the ledger's transaction, so the mutation, its activities and the recorded response commit
// together. A refusal throws, which rolls everything back and releases the key: a retry is judged
// again against the tree as it is then.
//
// `reauthorize`, when given, runs on a SUCCESSFUL result only (fresh or replayed alike) and gets
// to replace the body before it reaches the client. It exists because a cached `ProjectDetail`
// can carry more than "is this project visible": `path` names ancestors, and those are computed
// for the credential that ran the original request, not the one replaying it. Recomputing the
// body from the current viewer (see `reauthorizedDetail`) is the only way to keep every
// visibility-dependent field honest on a replay, not just the top-level id `prepare` already
// checked. It throwing is deliberate: the same catch below turns that into the right refusal.
async function write<T, P = undefined>(
  ctx: WriteContext,
  status: number,
  prepare: Prepare<P>,
  run: (
    tx: TransactionClient,
    prepared: P,
    changes: ProjectChange[],
  ) => Promise<T>,
  reauthorize?: (prepared: P, body: T) => Promise<T>,
) {
  const changes: ProjectChange[] = [];
  try {
    const prepared = await prepare();
    const result = await withRequestIdempotency({
      principalUserId: ctx.principal.user.id,
      orgId: ctx.principal.orgId,
      actorKeyId: ctx.principal.keyId,
      actorOAuthClientId: ctx.principal.oauthClientId ?? null,
      method: ctx.request.method,
      path: new URL(ctx.request.url).pathname,
      idempotencyKey: ctx.headers["idempotency-key"] ?? null,
      body: ctx.body ?? null,
      translate,
      run: async (tx) => {
        changes.length = 0;
        return { status, body: await run(tx, prepared, changes) };
      },
    });
    // NOTE: After the commit, only for the request that did the work, and before `reauthorize`,
    // which can throw: as in `taskWrite`, a refusal there costs the caller a 404, never every other
    // tab the news of a change that did happen (fazer-ai/projects#59).
    if (!result.replayed && result.status === status) {
      for (const change of changes) publishChange(change);
    }
    // NOTE: `result.body` is `T | { error: string }`, but `run` above only ever returns `T` (a
    // refusal throws instead), so a status matching the success code we passed in guarantees the
    // narrower type; the cast is that guarantee, not an assumption.
    const body =
      result.status === status && reauthorize
        ? await presentCommitted({
            replayed: result.replayed,
            reread: () => reauthorize(prepared, result.body as T),
          })
        : result.body;
    ctx.set.status = result.status;
    if (result.replayed) ctx.set.headers["idempotent-replayed"] = "true";
    return body;
  } catch (error) {
    const refusal = projectError(error);
    if (!refusal) throw error;
    ctx.set.status = refusal.status;
    return { error: refusal.error, ...refusal.extra };
  }
}

function pathId(orgId: bigint, raw: string): Promise<bigint> {
  return parseReference(orgId, raw, "project");
}

// NOTE: Called from every write route's `prepare`, so it runs for a replay too. See the note on
// `isProjectVisible`.
async function requireVisibleNow(
  viewer: ProjectViewer,
  id: bigint,
  which: ProjectNotFoundError["which"],
): Promise<void> {
  if (!(await isProjectVisible(viewer, id))) {
    throw new ProjectNotFoundError(which);
  }
}

// NOTE: DELETE's own `prepare` uses this instead of `requireVisibleNow`. See the note on
// `isProjectAuthorized`.
async function requireAuthorizedNow(
  viewer: ProjectViewer,
  id: bigint,
): Promise<void> {
  if (!(await isProjectAuthorized(viewer, id))) {
    throw new ProjectNotFoundError("project");
  }
}

// NOTE: The `reauthorize` every route returning a `ProjectDetail` passes to `write`. Re-reads the
// project for the CURRENT viewer rather than trusting the cached (or even the just-written) body,
// which is what keeps `path` from naming an ancestor a narrower replaying credential must not see.
async function reauthorizedDetail(
  viewer: ProjectViewer,
  id: bigint,
): Promise<ProjectDetail> {
  const fresh = await getProject(viewer, id);
  if (!fresh) throw new ProjectNotFoundError("project");
  return fresh;
}

// NOTE: The tree of projects, by screen and by agent. Every route answers 404 for a project the
// caller cannot see, whatever the route; a child inherits who sees it unless it is restricted.
export const projectsController = new Elysia({
  prefix: "/v1/projects",
  tags: ["Projects"],
})
  .use(authPlugin)
  .get(
    "/tree",
    async ({ requirePrincipal, query }) => {
      const principal = await requirePrincipal();
      // NOTE: A person's Inbox is created by the first read of the tree, theirs or one of their
      // agents' (an agent has no Inbox of its own and sees its owner's, fazer-ai/projects#80).
      await ensurePersonalInbox(visibilityUserIdOf(principal), principal.orgId);
      return {
        data: await listTree(viewerOf(principal), {
          includeArchived: query.includeArchived ?? false,
        }),
      };
    },
    {
      requireScope: "read",
      query: t.Object({ includeArchived: t.Optional(t.BooleanString()) }),
      detail: {
        ...doc(
          docText(
            "openapi.projects.theProjectTree.summary",
            "The project tree",
          ),
          docText(
            "openapi.projects.theProjectTree.description",
            "Lists the projects visible to the caller as a flat tree. Display a project at the root if its `parentId` points to a project missing from the response. The first read creates the caller's personal project.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.theVisibleProjects",
              "Returns `{ data }`, ordered by `parentId` (roots first), `sortOrder` and `title`. Root `access` is `PUBLIC` or `PRIVATE`, and subproject `access` is `INHERIT` or `RESTRICTED`. Effective `visibility` is `public` or `members`, and for inherited access `accessFromId` identifies the nearest private ancestor or the root of a public branch, if visible. `openCount` counts visible open tasks in the project, `subtreeOpenCount` includes only descendants in this response, `hasClosedTasks` flags completed or canceled tasks, and `canManage` indicates permission to delete the project or change its access or members.",
            ),
            ProjectTreeSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return write(
        { principal, request, headers, body, set },
        201,
        async () => {
          const parentId =
            body.parentId == null
              ? null
              : await parseReference(principal.orgId, body.parentId, "parent");
          if (parentId !== null) {
            await requireVisibleNow(viewer, parentId, "parent");
          }
          return parentId;
        },
        (tx, parentId, changes) =>
          createProject(
            {
              title: body.title,
              parentId,
              description: body.description,
              color: body.color,
              isPrivate: body.isPrivate,
              access: body.access,
              memberIds: parseIds(body.memberIds),
            },
            { viewer, via: principal.via },
            tx,
            changes,
          ),
        async (_parentId, created) =>
          reauthorizedDetail(viewer, await pathId(principal.orgId, created.id)),
      );
    },
    {
      requireScope: "write",
      body: t.Object({
        title: t.String(TITLE),
        parentId: t.Optional(t.Nullable(Id)),
        description: t.Optional(t.Nullable(t.String(DESCRIPTION))),
        color: t.Optional(t.Nullable(t.String({ pattern: COLOR_PATTERN }))),
        isPrivate: t.Optional(t.Boolean()),
        access: t.Optional(ACCESS),
        memberIds: t.Optional(MEMBER_LIST),
      }),
      detail: {
        ...fieldDescriptions({
          body: {
            access: docText(
              "openapi.projects.createAProject.access",
              "At the root, use `PUBLIC` (default) or `PRIVATE`. Under a parent, use `INHERIT` (default), which grants access to everyone who can see the parent and the project's own members, or `RESTRICTED`, which limits access to the project's own people. Under a parent, `PRIVATE` means `RESTRICTED`, and `PUBLIC` is accepted as `INHERIT` only if every ancestor is public. If you also send `isPrivate`, both values must agree.",
            ),
          },
        }),
        ...doc(
          docText(
            "openapi.projects.createAProject.summary",
            "Create a project",
          ),
          docText(
            "openapi.projects.createAProject.description",
            "Creates a root project or a subproject owned by the caller and places it after its siblings. A private project always includes its creator as a member.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText("openapi.projects.theNewProject", "The new project."),
            ProjectSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 409, 503),
        ...ruleRefused(),
      },
    },
  )
  .get(
    "/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = await idOfNumber("project", principal.orgId, params.id);
      // NOTE: Unlike every write route, this one is not wrapped by `write()`'s own try/catch, so
      // a genuine cycle (only ever reachable by writing `parentId` directly, never through the
      // API) surfacing from the breadcrumb walk needs its OWN translation to 422 here, or it
      // reaches Elysia's generic handler as an uncaught `Error` and answers 500 for what
      // `projectError` already knows how to name. A merely deep (not cyclic) tree never reaches
      // this catch at all: `ancestorChainForPath` only throws on an actual repeat.
      let project: Awaited<ReturnType<typeof getProject>>;
      try {
        project =
          id === null ? null : await getProject(viewerOf(principal), id);
      } catch (error) {
        const refusal = projectError(error);
        if (!refusal) throw error;
        set.status = refusal.status;
        return { error: refusal.error, ...refusal.extra };
      }
      if (!project) {
        const { status, error } = notFound();
        set.status = status;
        return { error };
      }
      return project;
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.projects.getAProject.summary", "Get a project"),
          docText(
            "openapi.projects.getAProject.description",
            "The node plus `description` (markdown), `ownerId` and `path`: the ancestors the caller can see, from the root down to the parent. A merged project still answers, with `mergedIntoId` naming where it went.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.projects.theProject", "The project."),
            ProjectSchema,
          ),
        }),
      },
      response: { ...errors(401, 403, 404, 503), ...ruleRefused() },
    },
  )
  .get(
    "/:id/audience",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = await idOfNumber("project", principal.orgId, params.id);
      const audience =
        id === null ? null : await getProjectAudience(viewerOf(principal), id);
      if (!audience) {
        const { status, error } = notFound();
        set.status = status;
        return { error };
      }
      return audience;
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.projects.whoCanSeeAProject.summary",
            "Who can see a project",
          ),
          docText(
            "openapi.projects.whoCanSeeAProject.description",
            "Shows who can see a project and where that access comes from, including inherited access. Agents see what their owners see, and only people appear in the audience list.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.theProjectSAudience",
              "Returns `{ everyone, admins, people }`. `everyone` indicates public access for every active user, and `admins` is true except for personal projects. Each active person is listed as `{ id, handle, name, kind, sources }`, with sources of `owner`, `member`, `ancestorOwner` or `ancestorMember`. An inaccessible ancestor has null `projectId` and `title`.",
            ),
            ProjectAudienceSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/:id/people",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = await idOfNumber("project", principal.orgId, params.id);
      const page =
        id === null
          ? null
          : await searchPeopleOfProject(viewerOf(principal), id, query);
      if (!page) {
        const { status, error } = notFound();
        set.status = status;
        return { error };
      }
      return serializePeopleOfProject(page);
    },
    {
      requireScope: "read",
      params: IdParam,
      query: PEOPLE_QUERY,
      detail: {
        ...doc(
          docText(
            "openapi.projects.searchPeopleOfAProject.summary",
            "Search people, with their access to a project",
          ),
          docText(
            "openapi.projects.searchPeopleOfAProject.description",
            "Lists the same people and agents as `GET /people`, each with `hasAccess`. People without access can still be assigned or mentioned, but they are not notified.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.aPageOfPeopleWithAccess",
              "A page of people and agents in the shape of `GET /people`. `hasAccess` tells whether the person can see the project and its tasks. An agent has the access of its owner.",
            ),
            ProjectPeoplePageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .patch(
    "/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return write(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await pathId(principal.orgId, params.id);
          await requireVisibleNow(viewer, id, "project");
          return id;
        },
        (tx, id, changes) =>
          updateProject(
            id,
            {
              title: body.title,
              description: body.description,
              color: body.color,
              icon: body.icon,
              isPrivate: body.isPrivate,
              access: body.access,
              sortOrder: body.sortOrder,
              memberIds: parseIds(body.memberIds),
              addMemberIds: parseIds(body.addMemberIds),
              removeMemberIds: parseIds(body.removeMemberIds),
            },
            { viewer, via: principal.via },
            tx,
            changes,
          ),
        (id) => reauthorizedDetail(viewer, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({
        title: t.Optional(t.String(TITLE)),
        description: t.Optional(t.Nullable(t.String(DESCRIPTION))),
        color: t.Optional(t.Nullable(t.String({ pattern: COLOR_PATTERN }))),
        icon: t.Optional(ICON_INPUT),
        isPrivate: t.Optional(t.Boolean()),
        access: t.Optional(ACCESS),
        sortOrder: t.Optional(SORT_ORDER),
        memberIds: t.Optional({
          ...MEMBER_LIST,
          description: docText(
            "openapi.projects.updateAProject.memberIds",
            "Replaces the project's membership list. To edit the list incrementally, use `addMemberIds` or `removeMemberIds` without sending `memberIds`.",
          ),
        }),
        addMemberIds: t.Optional(MEMBER_LIST),
        removeMemberIds: t.Optional(MEMBER_LIST),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.projects.updateAProject.summary",
            "Update a project",
          ),
          docText(
            "openapi.projects.updateAProject.description",
            "Partially updates a project, preserving omitted fields. Changes to access or membership require the owner or an admin and apply to all subprojects that inherit access from it. Making a project private adds its creator as a member.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.theUpdatedProject",
              "The updated project.",
            ),
            ProjectSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 409, 503),
        ...ruleRefused(),
      },
    },
  )
  .post(
    "/:id/move",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return write(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await pathId(principal.orgId, params.id);
          await requireVisibleNow(viewer, id, "project");
          const parentId =
            body.parentId === null
              ? null
              : await parseReference(principal.orgId, body.parentId, "parent");
          if (parentId !== null) {
            await requireVisibleNow(viewer, parentId, "parent");
          }
          const beforeId =
            body.beforeId == null
              ? null
              : await idOfNumber("project", principal.orgId, body.beforeId);
          if (body.beforeId != null && beforeId === null) {
            throw new ProjectRuleError("before_not_sibling");
          }
          return { id, parentId, beforeId };
        },
        (tx, { id, parentId, beforeId }, changes) =>
          moveProject(
            id,
            { parentId, beforeId },
            { viewer, via: principal.via },
            tx,
            changes,
          ),
        async ({ id }, moved: MovedProject) => ({
          ...(await reauthorizedDetail(viewer, id)),
          audienceChanged: moved.audienceChanged,
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({
        parentId: {
          ...t.Nullable(Id),
          description: docText(
            "openapi.projects.moveAProject.parentId",
            "Destination parent. Send `null` to move the project to the root.",
          ),
        },
        beforeId: t.Optional({
          ...t.Nullable(Id),
          description: docText(
            "openapi.projects.moveAProject.beforeId",
            "Sibling to place the project before. Omit this field to place the project last among its siblings.",
          ),
        }),
      }),
      detail: {
        ...doc(
          docText("openapi.projects.moveAProject.summary", "Move a project"),
          docText(
            "openapi.projects.moveAProject.description",
            "Moves or reorders a project in the tree. A project with `INHERIT` takes the access rules of its destination branch. Only the owner or an admin can make a move that changes who can see the project or any project that inherits from it.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.theMovedProject",
              "Returns the moved project with `audienceChanged`, which is true if the move changes who can see it.",
            ),
            extend(ProjectSchema, { audienceChanged: t.Boolean() }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 409, 503),
        ...ruleRefused(),
      },
    },
  )
  .post(
    "/:id/merge",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return write(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await pathId(principal.orgId, params.id);
          await requireVisibleNow(viewer, id, "project");
          const intoId = await parseReference(
            principal.orgId,
            body.intoId,
            "target",
          );
          await requireVisibleNow(viewer, intoId, "target");
          return { id, intoId };
        },
        (tx, { id, intoId }, changes) =>
          mergeProject(id, intoId, { viewer, via: principal.via }, tx, changes),
        ({ id }) => reauthorizedDetail(viewer, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({ intoId: Id }),
      detail: {
        ...doc(
          docText(
            "openapi.projects.mergeAProjectIntoAnother.summary",
            "Merge a project into another",
          ),
          docText(
            "openapi.projects.mergeAProjectIntoAnother.description",
            "Moves the source project's tasks and subprojects into the target project and archives the source. The source still responds to GET so clients can follow `mergedIntoId`. Only the source owner or an admin can merge when the move changes inherited access or who can see a moved subproject.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.projects.theMergedSource", "The merged source."),
            ProjectSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 409, 503),
        ...ruleRefused(
          docText(
            "openapi.projects.mergeAProjectIntoAnother.response422",
            "Unprocessable: syntactically valid but semantically rejected. The source and target must be distinct, neither can be a personal or already merged project, and the target cannot be a descendant of the source.",
          ),
        ),
      },
    },
  )
  .post(
    "/:id/archive",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return write(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await pathId(principal.orgId, params.id);
          await requireVisibleNow(viewer, id, "project");
          return id;
        },
        (tx, id, changes) =>
          setArchived(id, true, { viewer, via: principal.via }, tx, changes),
        (id) => reauthorizedDetail(viewer, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.projects.archiveAProject.summary",
            "Archive a project",
          ),
          docText(
            "openapi.projects.archiveAProject.description",
            "Archives the selected project and leaves its subprojects in their current state.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.theArchivedProject",
              "The archived project.",
            ),
            ProjectSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 409, 503),
        ...ruleRefused(),
      },
    },
  )
  .post(
    "/:id/unarchive",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return write(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await pathId(principal.orgId, params.id);
          await requireVisibleNow(viewer, id, "project");
          return id;
        },
        (tx, id, changes) =>
          setArchived(id, false, { viewer, via: principal.via }, tx, changes),
        (id) => reauthorizedDetail(viewer, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.projects.unarchiveAProject.summary",
            "Unarchive a project",
          ),
          docText(
            "openapi.projects.unarchiveAProject.description",
            "Restores an archived project to the project tree.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.theProjectBackInThe",
              "The project, back in the tree.",
            ),
            ProjectSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 409, 503),
        ...ruleRefused(),
      },
    },
  )
  .delete(
    "/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return write(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await pathId(principal.orgId, params.id);
          // NOTE: `isProjectAuthorized`, not `isProjectVisible`: the DELETE this replays is what
          // made the row invisible (`deletedAt`), and a retry of an already-committed delete must
          // still see its own success. Privacy is still enforced in full.
          await requireAuthorizedNow(viewer, id);
          return id;
        },
        async (tx, id, changes) => {
          await deleteProject(
            id,
            { viewer, via: principal.via },
            tx,
            { ifEmpty: body?.ifEmpty },
            changes,
          );
          return { success: true as const };
        },
        // NOTE: No `reauthorize`: the body carries no visibility-dependent field to recompute.
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Optional(
        t.Object({
          // NOTE: part of the idempotency ledger's own fingerprint (method + path + body), unlike
          // a query string, which the ledger never hashes (`requestHashOf` in idempotency.ts) — a
          // flag that changes behavior belongs here, not on the query string, or two requests
          // differing only by it could be judged "the same request" under one Idempotency-Key.
          ifEmpty: t.Optional(
            t.Boolean({
              description: docText(
                "openapi.projects.deleteAProject.ifEmpty",
                "Send `ifEmpty: true` to delete the project only if it contains no tasks, including tasks added since your last read.",
              ),
            }),
          ),
        }),
      ),
      detail: {
        ...doc(
          docText(
            "openapi.projects.deleteAProject.summary",
            "Delete a project",
          ),
          docText(
            "openapi.projects.deleteAProject.description",
            "Soft-deletes a project and sends its tasks to the trash. Only the owner or an admin can delete a project.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.theProjectIsDeleted",
              "The project is deleted.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 409, 503),
        ...ruleRefused(),
      },
    },
  )
  .put(
    "/:id/icon",
    async ({ requirePrincipal, params, request, set }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      try {
        const id = await pathId(principal.orgId, params.id);
        await requireVisibleNow(viewer, id, "project");
        const bytes = await readBounded(request, PHOTO_MAX_BYTES);
        // NOTE: the activity names the key or OAuth client that asked, as every write's does
        // through the idempotency ledger, which a body that is the image itself does not go through
        // (Codex r2 on #452).
        return await withActorCredential(
          { keyId: principal.keyId, oauthClientId: principal.oauthClientId },
          () => setProjectIconImage(id, bytes, { viewer, via: principal.via }),
        );
      } catch (error) {
        if (error instanceof BodyTooLarge) {
          set.status = 413;
          return { error: photoRuleMessage("photo_too_large") };
        }
        const refusal = projectError(error);
        if (!refusal) throw error;
        set.status = refusal.status;
        return { error: refusal.error, ...refusal.extra };
      }
    },
    {
      requireScope: "write",
      parse: "none",
      params: IdParam,
      detail: {
        requestBody: {
          required: true,
          description: docText(
            "openapi.projects.uploadAProjectSIcon.imageBody",
            "Send the image itself as JPEG, PNG or WebP, up to 5 MB.",
          ),
          content: {
            "image/jpeg": { schema: { type: "string", format: "binary" } },
            "image/png": { schema: { type: "string", format: "binary" } },
            "image/webp": { schema: { type: "string", format: "binary" } },
          },
        },
        ...doc(
          docText(
            "openapi.projects.uploadAProjectSIcon.summary",
            "Upload a project's icon",
          ),
          docText(
            "openapi.projects.uploadAProjectSIcon.description",
            'Replaces the project icon with an uploaded image while preserving the project color. Crop the image to a square before uploading it. To restore the colored circle, send a `PATCH` with `icon: { kind: "color" }`.',
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.projects.uploadAProjectSIcon.updatedProject",
              "Returns the updated project. Its `icon.url` serves the image to callers who can see the project.",
            ),
            ProjectSchema,
          ),
        }),
      },
      response: {
        ...errors(401, 403, 404, 413, 503),
        ...ruleRefused(),
      },
    },
  )
  .get(
    "/:id/icon/:iconId",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = await idOfNumber("project", principal.orgId, params.id);
      const bytes =
        id === null
          ? null
          : await servedProjectIcon(
              viewerOf(principal),
              id,
              params.iconId,
              query.size === `${PHOTO_SIZES.small}` ? "small" : "large",
            );
      if (!bytes) return notFoundAnswer(set);
      // NOTE: never kept: who may see the bytes depends on the session asking, and a browser cache
      // shared by two sessions (a sign-out and another sign-in) would hand a private project's logo
      // to the second without asking again (Codex r2 on #452).
      return new Response(bytes, {
        headers: {
          "content-type": PHOTO_CONTENT_TYPE,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    },
    {
      requireScope: "read",
      params: t.Object({ id: Id, iconId: ICON_ID }),
      query: t.Object({
        size: t.Optional(
          literalUnion(Object.values(PHOTO_SIZES).map((side) => `${side}`)),
        ),
      }),
      detail: {
        ...doc(
          docText("openapi.projects.aProjectSIcon.summary", "A project's icon"),
          docText(
            "openapi.projects.aProjectSIcon.description",
            "The image behind a project's `icon.url`: 256 px, or 64 with `?size=64`, WebP. Served by the app itself, from the bucket or the database, and only to whoever sees the project: anyone else, and an icon that was replaced or removed, gets a 404.",
          ),
        ),
        ...successResponses({
          200: binaryResponse(
            docText("openapi.projects.theImage", "The image."),
            "image/webp",
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );
