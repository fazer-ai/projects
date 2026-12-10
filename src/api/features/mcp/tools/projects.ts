import { Type } from "@sinclair/typebox";
import { base64DecodedSize } from "@/api/features/attachments/attachments.rules";
import {
  PHOTO_MAX_BYTES,
  PhotoRuleError,
} from "@/api/features/core/principals/photos.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import {
  IdArg,
  IdListArg,
  Nullable,
  requireProjectToolId,
  toolIds,
} from "@/api/features/mcp/tools/args";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import { COLOR_PATTERN } from "@/api/features/tasks/projects/projects.rules";
import {
  createProject,
  deleteProject,
  ensurePersonalInbox,
  getProject,
  getProjectAudience,
  isProjectAuthorized,
  isProjectVisible,
  listTree,
  mergeProject,
  moveProject,
  PROJECT_ACCESS,
  type ProjectDetail,
  ProjectNotFoundError,
  ProjectRuleError,
  type ProjectViewer,
  publishProjectIcon,
  setArchived,
  stageProjectIcon,
  updateProject,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import type { Principal } from "@/api/lib/auth";
import { idOfNumber, NO_SUCH_ID } from "@/api/lib/entity-numbers";
import { literalUnion } from "@/shared/literal-union";
import { PROJECT_EMOJI_MAX_LENGTH } from "@/shared/project-icon";
import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_TITLE_MAX_LENGTH,
} from "@/shared/text-limits";

// NOTE: The project tree, over the same service calls as `projects.controller.ts`, with the same
// three phases: ids parsed and authorized for the key asking now (every call, a replay included),
// the write in the ledger's transaction, and the detail re-read for the current key on the way
// out. That last step is what REST calls `reauthorizedDetail`: a project's `path` names the
// ancestors the READER can see, so a recorded detail cannot be handed to a narrower key as is.

const ProjectIdArg = IdArg("The project's id.");
const TITLE = { minLength: 1, maxLength: PROJECT_TITLE_MAX_LENGTH } as const;
const DESCRIPTION = { maxLength: PROJECT_DESCRIPTION_MAX_LENGTH } as const;
const MemberIdsArg = (what: string) =>
  IdListArg(`${what} User ids; people_search turns a name into one.`);

const AccessArg = (description: string) =>
  Type.Optional(Object.assign(literalUnion(PROJECT_ACCESS), { description }));

// NOTE: fazer-ai/projects#441. The three forms of a project's icon, as `PATCH /projects/:id` and
// `PUT /projects/:id/icon` take them; the image travels as base64 inside the call.
const IconArg = Type.Optional(
  Type.Union(
    [
      Type.Object({ kind: Type.Literal("color") }),
      Type.Object({
        kind: Type.Literal("emoji"),
        emoji: Type.String({
          minLength: 1,
          maxLength: PROJECT_EMOJI_MAX_LENGTH,
          description: "Exactly one emoji, fully qualified (❤️, not ❤).",
        }),
      }),
      Type.Object({
        kind: Type.Literal("image"),
        imageBase64: Type.String({
          maxLength: 20_000_000,
          description:
            "A JPEG, PNG or WebP image, at most 5 MB, base64 encoded. Square is best: the app draws it in a square, and the server keeps the proportions of anything else.",
        }),
      }),
    ],
    {
      description:
        'What the project is drawn as in place of its colored circle: { kind: "color" } for the circle, { kind: "emoji", emoji } or { kind: "image", imageBase64 } (a client\'s or a product\'s logo), which goes on its own, with no other field in the same call. The color is kept either way, and an image or emoji it replaces goes.',
    },
  ),
);

const projectNotFound = () => new ProjectNotFoundError("project");
const unknownMember = () => new ProjectRuleError("unknown_member");

async function requireVisible(
  viewer: ProjectViewer,
  id: bigint,
  which: ProjectNotFoundError["which"],
) {
  if (!(await isProjectVisible(viewer, id))) {
    throw new ProjectNotFoundError(which);
  }
}

async function detailFor(
  principal: Principal,
  id: bigint,
): Promise<ProjectDetail> {
  const detail = await getProject(viewerOf(principal), id);
  if (!detail) throw projectNotFound();
  return detail;
}

// NOTE: `before` is the project as the write found it, minus every field computed for whoever
// reads it: this snapshot is recorded once and replayed to whoever retries with the same key, which
// may be a narrower key of the same agent. `path` names the ancestors the reader sees, `children`
// the sub-projects they see (fazer-ai/projects#475), `accessFromId` an ancestor only when the
// reader sees it (Codex r7 on #213: an admin key's snapshot handed a narrower key a private
// ancestor's id), and `canManage` what this reader may do.
// `parentId` still says where it was, and is checked again for the key asking now in
// `beforeAndAfter` (fazer-ai/projects#264); `after` is read again for that key.
function snapshotOf(detail: ProjectDetail) {
  const {
    path: _path,
    children: _children,
    accessFromId: _accessFromId,
    canManage: _canManage,
    ...rest
  } = detail;
  return rest;
}

// NOTE: The `prepare` of every write on an existing project: the id, reauthorized for the key
// asking now, and its state before the write.
async function existing(principal: Principal, raw: string | number) {
  const id = await requireProjectToolId(principal.orgId, raw, projectNotFound);
  return { id, before: snapshotOf(await detailFor(principal, id)) };
}

// NOTE: What a write on an existing project returns: the recorded `before`, and `after` read again
// for the current key, like the REST route's response.
async function beforeAndAfter(
  recorded: Record<string, unknown>,
  principal: Principal,
  id: bigint,
) {
  return {
    before: await withSeenParent(recorded.before, principal),
    after: await detailFor(principal, id),
  };
}

// NOTE: a recorded `before` names the parent and the merge target the writing key saw, and a replay
// may come from a narrower key of the same agent: each goes back to null when this key cannot see
// it, as `getProject` does for them (fazer-ai/projects#264 and #371; the merge target, Codex r2 on
// #589).
async function withSeenParent(
  before: unknown,
  principal: Principal,
): Promise<unknown> {
  if (before === null || typeof before !== "object") return before;
  let seen = before as Record<string, unknown>;
  for (const field of ["parentId", "mergedIntoId"] as const) {
    const value = seen[field];
    if (typeof value !== "string") continue;
    // NOTE: the recorded body names projects by number (S4b).
    const id =
      (await idOfNumber("project", principal.orgId, value)) ?? NO_SUCH_ID;
    if (!(await isProjectVisible(viewerOf(principal), id))) {
      seen = { ...seen, [field]: null };
    }
  }
  return seen;
}

const PROJECTS_TREE = defineTool({
  name: "projects_tree",
  description:
    'Every project you can see, as a flat list ordered by parentId (roots first), sortOrder and title: { data: [{ id, title, kind, parentId, color, icon, isPrivate, access, visibility, parentVisibility, accessFromId, archivedAt, mergedIntoId, merged, sortOrder, openCount, subtreeOpenCount, memberIds }] }. A sub-project inherits who sees it from its parent (access INHERIT, plus its own members) unless it is restricted to its own people (access RESTRICTED, isPrivate true); a root is PUBLIC or PRIVATE. visibility says who that lets in: everyone (public) or only the people of the branch (members). For an INHERIT project, accessFromId is the ancestor its access comes from (the nearest private one, or the root when everything above is public), null when you cannot see it or for any other access. parentId is null at the root and also when you cannot see the parent; parentVisibility is set for any sub-project, so such a project is a sub-project shown to you as a root. merged says the project was merged; mergedIntoId names the target only when you can see it. A parentId you did not receive is an archived parent: treat that project as a root too, or pass includeArchived. icon is what the project is drawn as in place of its colored circle: { kind: "color" }, { kind: "emoji", emoji } or { kind: "image", url }, the url serving the image to whoever sees the project. openCount is the number of open tasks you can see in it; subtreeOpenCount adds those of every sub-project in this same answer, at any depth (a sub-project you do not receive, or an archived one while archived projects are left out, never counts). Archived (and merged) projects are left out unless includeArchived is true. A person\'s first read creates their personal project. Same answer as GET /api/v1/projects/tree.',
  mode: "read",
  scope: "read",
  input: Type.Object({
    includeArchived: Type.Optional(
      Type.Boolean({ description: "Include archived and merged projects." }),
    ),
  }),
  handler: async (args, { principal }) => {
    await ensurePersonalInbox(visibilityUserIdOf(principal), principal.orgId);
    return {
      data: await listTree(viewerOf(principal), {
        includeArchived: args.includeArchived ?? false,
      }),
    };
  },
});

const PROJECT_CREATE = defineTool({
  name: "project_create",
  description:
    "Create a project, owned by you, last among its siblings. parentId must be a project you can see that is neither a personal project nor merged; omit it for a root. access sets who sees it: PUBLIC (default) or PRIVATE at the root; INHERIT (default) or RESTRICTED under a parent, where PRIVATE means RESTRICTED, and PUBLIC means INHERIT only when every ancestor is public (otherwise it is refused). isPrivate is the older spelling of the same choice; send one. A private or restricted project always has you among its members. Returns { created }, the project as projects_tree lists it plus description, ownerId and path (the ancestors you can see).",
  mode: "write",
  scope: "write",
  input: Type.Object({
    title: Type.String(TITLE),
    parentId: Type.Optional(
      Nullable(ProjectIdArg, "The parent project; null or omitted for a root."),
    ),
    description: Type.Optional(Nullable(Type.String(DESCRIPTION), "Markdown.")),
    color: Type.Optional(
      Nullable(Type.String({ pattern: COLOR_PATTERN }), "#rrggbb."),
    ),
    isPrivate: Type.Optional(
      Type.Boolean({
        description:
          "At the root: visible only to its owner, its members and admins. Under a parent: restricted to its own owner, members and admins instead of inheriting who sees the parent.",
      }),
    ),
    access: AccessArg(
      "PUBLIC or PRIVATE at the root; INHERIT or RESTRICTED under a parent.",
    ),
    memberIds: Type.Optional(MemberIdsArg("Members of a private project.")),
  }),
  prepare: async (args, { principal }) => {
    const parentId =
      args.parentId == null
        ? null
        : await requireProjectToolId(
            principal.orgId,
            args.parentId,
            () => new ProjectNotFoundError("parent"),
          );
    if (parentId !== null) {
      await requireVisible(viewerOf(principal), parentId, "parent");
    }
    return { parentId, memberIds: toolIds(args.memberIds, unknownMember) };
  },
  handler: async (args, { principal, client, projectChanges, prepared }) => ({
    created: await createProject(
      {
        title: args.title,
        parentId: prepared.parentId,
        description: args.description,
        color: args.color,
        isPrivate: args.isPrivate,
        access: args.access,
        memberIds: prepared.memberIds,
      },
      { viewer: viewerOf(principal), via: principal.via },
      client,
      projectChanges,
    ),
  }),
  present: async (recorded, { principal }) => ({
    created: await detailFor(
      principal,
      (await idOfNumber(
        "project",
        principal.orgId,
        (recorded.created as { id: string }).id,
      )) ?? NO_SUCH_ID,
    ),
  }),
});

const PROJECT_UPDATE = defineTool({
  name: "project_update",
  description:
    "Change a project's fields, partially: an omitted field is untouched and null clears description or color. icon sets what the project is drawn as (its colored circle, an emoji or an uploaded image) and keeps its color. memberIds replaces the members; addMemberIds and removeMemberIds edit them and cannot be combined with memberIds. access follows the rules of project_create, read at the project's current place; isPrivate is its older spelling. Changing either, or the members, needs the owner or an admin, and the personal project refuses it. A call that changes nothing records nothing. Returns { before, after }.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    projectId: ProjectIdArg,
    title: Type.Optional(Type.String(TITLE)),
    description: Type.Optional(
      Nullable(Type.String(DESCRIPTION), "Markdown; null clears it."),
    ),
    color: Type.Optional(
      Nullable(
        Type.String({ pattern: COLOR_PATTERN }),
        "#rrggbb; null clears it.",
      ),
    ),
    isPrivate: Type.Optional(
      Type.Boolean({
        description:
          "At the root, private (true) or public (false). Under a parent, restricted to its own people (true) or inheriting the parent's (false). Every sub-project that inherits from this one follows the change.",
      }),
    ),
    access: AccessArg(
      "PUBLIC or PRIVATE at the root; INHERIT or RESTRICTED under a parent. Every sub-project that inherits from this one follows the change.",
    ),
    sortOrder: Type.Optional(
      Type.Integer({ minimum: -2_147_483_648, maximum: 2_147_483_647 }),
    ),
    memberIds: Type.Optional(MemberIdsArg("Replaces the members.")),
    addMemberIds: Type.Optional(MemberIdsArg("Members to add.")),
    removeMemberIds: Type.Optional(MemberIdsArg("Members to remove.")),
    icon: IconArg,
  }),
  prepare: async (args, { principal }) => {
    const target = await existing(principal, args.projectId);
    if (args.icon?.kind === "image") {
      // NOTE: the image goes alone: its upload is staged before the ledger's transaction and
      // published inside it, and keeping the call to that one change keeps its refusals to the
      // image's own (Codex r1 on #452).
      const {
        projectId: _id,
        icon: _icon,
        idempotencyKey: _key,
        ...rest
      } = args as typeof args & { idempotencyKey?: unknown };
      if (Object.values(rest).some((value) => value !== undefined)) {
        throw new ProjectRuleError("icon_image_alone");
      }
      // NOTE: refused here, before the ledger, from the length alone: nothing is decoded or written.
      if (base64DecodedSize(args.icon.imageBase64) > PHOTO_MAX_BYTES) {
        throw new PhotoRuleError("photo_too_large");
      }
    }
    return {
      ...target,
      memberIds: toolIds(args.memberIds, unknownMember),
      addMemberIds: toolIds(args.addMemberIds, unknownMember),
      removeMemberIds: toolIds(args.removeMemberIds, unknownMember),
    };
  },
  // NOTE: an image is staged here, through the profile photo pipeline (renditions, and the bucket's
  // unpublished row and objects): after the key is reserved (a replay never uploads again) and before
  // the ledger's transaction opens, as `attachment_upload` does. The handler publishes it inside that
  // transaction, so a call that fails changes nothing and a retry replays (Codex r2 on #452).
  stage: async (args, { prepared, principal }) => {
    if (args.icon?.kind !== "image") return null;
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.fromBase64(args.icon.imageBase64);
    } catch {
      // NOTE: not base64 at all is the same refusal as bytes that are not an image.
      throw new PhotoRuleError("photo_type");
    }
    return stageProjectIcon(prepared.id, principal.orgId, bytes);
  },
  handler: async (
    args,
    { principal, client, projectChanges, prepared, staged },
  ) => ({
    before: prepared.before,
    after: staged
      ? await publishProjectIcon(
          prepared.id,
          staged,
          { viewer: viewerOf(principal), via: principal.via },
          writeClient({ client }),
          projectChanges,
        )
      : await updateProject(
          prepared.id,
          {
            title: args.title,
            description: args.description,
            color: args.color,
            icon: args.icon?.kind === "image" ? undefined : args.icon,
            isPrivate: args.isPrivate,
            access: args.access,
            sortOrder: args.sortOrder,
            memberIds: prepared.memberIds,
            addMemberIds: prepared.addMemberIds,
            removeMemberIds: prepared.removeMemberIds,
          },
          { viewer: viewerOf(principal), via: principal.via },
          client,
          projectChanges,
        ),
  }),
  present: (recorded, { principal, prepared }) =>
    beforeAndAfter(recorded, principal, prepared.id),
});

const PROJECT_MOVE = defineTool({
  name: "project_move",
  description:
    "Move a project under parentId (null for the root), before the sibling beforeId or last without it. A move under the project itself or one of its descendants is refused, and so is a move of or into a personal project. Returns { before, after, audienceChanged }: audienceChanged is true when the people who can see the project are not the same after the move (an INHERIT project takes the access of the branch it lands in). Such a move, or one that changes who sees a project inheriting from it, is a change of privacy: only the project's owner or an admin may make it, forbidden otherwise.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    projectId: ProjectIdArg,
    parentId: Nullable(ProjectIdArg, "The new parent; null for the root."),
    beforeId: Type.Optional(
      Nullable(ProjectIdArg, "A sibling under the new parent to go before."),
    ),
  }),
  prepare: async (args, { principal }) => {
    const target = await existing(principal, args.projectId);
    const parentId =
      args.parentId === null
        ? null
        : await requireProjectToolId(
            principal.orgId,
            args.parentId,
            () => new ProjectNotFoundError("parent"),
          );
    if (parentId !== null) {
      await requireVisible(viewerOf(principal), parentId, "parent");
    }
    const beforeId =
      args.beforeId == null
        ? null
        : await requireProjectToolId(
            principal.orgId,
            args.beforeId,
            () => new ProjectRuleError("before_not_sibling"),
          );
    return { ...target, parentId, beforeId };
  },
  handler: async (_args, { principal, client, projectChanges, prepared }) => {
    const { audienceChanged, ...after } = await moveProject(
      prepared.id,
      { parentId: prepared.parentId, beforeId: prepared.beforeId },
      { viewer: viewerOf(principal), via: principal.via },
      client,
      projectChanges,
    );
    return { before: prepared.before, after, audienceChanged };
  },
  present: async (recorded, { principal, prepared }) => ({
    ...(await beforeAndAfter(recorded, principal, prepared.id)),
    audienceChanged: recorded.audienceChanged === true,
  }),
});

const PROJECT_ARCHIVE = defineTool({
  name: "project_archive",
  description:
    "Archive a project: it leaves projects_tree (unless includeArchived) and keeps its tasks. Its sub-projects are not archived. Idempotent. The personal project cannot be archived. Needs confirm: true. Returns { before, after }.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "A person can unarchive the project in the app.",
  },
  input: Type.Object({ projectId: ProjectIdArg }),
  prepare: (args, { principal }) => existing(principal, args.projectId),
  handler: async (_args, { principal, client, projectChanges, prepared }) => ({
    before: prepared.before,
    after: await setArchived(
      prepared.id,
      true,
      { viewer: viewerOf(principal), via: principal.via },
      client,
      projectChanges,
    ),
  }),
  present: (recorded, { principal, prepared }) =>
    beforeAndAfter(recorded, principal, prepared.id),
});

const PROJECT_MERGE = defineTool({
  name: "project_merge",
  description:
    "Merge a project into another: its tasks and sub-projects move into intoId, and it is archived with mergedIntoId set, still answering as a redirect. Both must be visible to you; neither may be a personal project, the same project or already merged, and the target cannot be a descendant of the source. When it changes who sees a moved sub-project or what inherits from it, only the source's owner or an admin may merge (forbidden otherwise). Needs confirm: true. Returns { before, after } of the merged (source) project.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: the project stays merged.",
  },
  input: Type.Object({
    projectId: IdArg("The project to merge away (the source)."),
    intoId: IdArg("The project that receives its tasks (the target)."),
  }),
  prepare: async (args, { principal }) => {
    const target = await existing(principal, args.projectId);
    const intoId = await requireProjectToolId(
      principal.orgId,
      args.intoId,
      () => new ProjectNotFoundError("target"),
    );
    await requireVisible(viewerOf(principal), intoId, "target");
    return { ...target, intoId };
  },
  handler: async (_args, { principal, client, projectChanges, prepared }) => ({
    before: prepared.before,
    after: await mergeProject(
      prepared.id,
      prepared.intoId,
      { viewer: viewerOf(principal), via: principal.via },
      client,
      projectChanges,
    ),
  }),
  present: (recorded, { principal, prepared }) =>
    beforeAndAfter(recorded, principal, prepared.id),
});

const PROJECT_GET = defineTool({
  name: "project_get",
  description:
    "One project in full: the projects_tree node plus description (markdown), ownerId, workflowId and path, the ancestors you can see from the root down to the parent. A merged project still answers, with mergedIntoId naming where it went. Same answer as GET /api/v1/projects/:id; a project you cannot see is not_found.",
  mode: "read",
  scope: "read",
  input: Type.Object({ projectId: ProjectIdArg }),
  handler: async (args, { principal }) =>
    detailFor(
      principal,
      await requireProjectToolId(
        principal.orgId,
        args.projectId,
        projectNotFound,
      ),
    ),
});

const PROJECT_AUDIENCE = defineTool({
  name: "project_audience",
  description:
    "Who can see a project: { everyone, admins, people }. everyone is true when every active user sees it (its access chain is public); admins is true for every project but a personal one. people lists the active humans with a role in the branch, each { id, handle, name, kind, sources }, a source saying where the access comes from: owner or member of the project itself, or ancestorOwner / ancestorMember of an ancestor it inherits from (projectId and title only when you can see that ancestor). An agent sees what its owner sees, so it is never listed. Read it before assigning or mentioning someone on the project's tasks. Same answer as GET /api/v1/projects/:id/audience.",
  mode: "read",
  scope: "read",
  input: Type.Object({ projectId: ProjectIdArg }),
  handler: async (args, { principal }) => {
    const audience = await getProjectAudience(
      viewerOf(principal),
      await requireProjectToolId(
        principal.orgId,
        args.projectId,
        projectNotFound,
      ),
    );
    if (!audience) throw projectNotFound();
    return audience;
  },
});

const PROJECT_UNARCHIVE = defineTool({
  name: "project_unarchive",
  description:
    "Unarchive a project: it is back in projects_tree, and its open tasks back in the views. Idempotent. The personal project and a merged project are unprocessable. Returns { before, after }.",
  mode: "write",
  scope: "write",
  input: Type.Object({ projectId: ProjectIdArg }),
  prepare: (args, { principal }) => existing(principal, args.projectId),
  handler: async (_args, { principal, client, projectChanges, prepared }) => ({
    before: prepared.before,
    after: await setArchived(
      prepared.id,
      false,
      { viewer: viewerOf(principal), via: principal.via },
      client,
      projectChanges,
    ),
  }),
  present: (recorded, { principal, prepared }) =>
    beforeAndAfter(recorded, principal, prepared.id),
});

const PROJECT_DELETE = defineTool({
  name: "project_delete",
  description:
    "Delete a project: it answers not_found from then on, and its tasks go to the trash (tasks_trash, task_restore for 30 days). Only the owner or an admin (forbidden otherwise), only without sub-projects that are not deleted, never the personal project (unprocessable). ifEmpty: true refuses instead of trashing when a task is still in the project (one added since you last read it). To keep the project and stop seeing it, project_archive. Returns { before, after: null }.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: the project is gone, though task_restore brings each of its tasks back from the trash for 30 days.",
  },
  input: Type.Object({
    projectId: ProjectIdArg,
    ifEmpty: Type.Optional(
      Type.Boolean({
        description:
          "Refuse (unprocessable) instead of trashing when the project still has a task.",
      }),
    ),
  }),
  // NOTE: `isProjectAuthorized`, not visible, as the REST DELETE: a replay comes after the delete
  // that made the project invisible and must still answer its recorded success.
  prepare: async (args, { principal }) => {
    const id = await requireProjectToolId(
      principal.orgId,
      args.projectId,
      projectNotFound,
    );
    if (!(await isProjectAuthorized(viewerOf(principal), id))) {
      throw projectNotFound();
    }
    const detail = await getProject(viewerOf(principal), id);
    return { id, before: detail ? snapshotOf(detail) : null };
  },
  handler: async (args, { principal, client, projectChanges, prepared }) => {
    await deleteProject(
      prepared.id,
      { viewer: viewerOf(principal), via: principal.via },
      client,
      { ifEmpty: args.ifEmpty },
      projectChanges,
    );
    return { before: prepared.before, after: null };
  },
  // NOTE: `before` is narrowed for the credential asking now, as every project write's: a replay by
  // a narrower key never names a parent it cannot see (Codex r1 on #589).
  present: async (recorded, { principal }) => ({
    before: await withSeenParent(recorded.before, principal),
    after: null,
  }),
});

export const PROJECT_TOOLS = [
  PROJECTS_TREE,
  PROJECT_GET,
  PROJECT_AUDIENCE,
  PROJECT_CREATE,
  PROJECT_UPDATE,
  PROJECT_MOVE,
  PROJECT_ARCHIVE,
  PROJECT_UNARCHIVE,
  PROJECT_MERGE,
  PROJECT_DELETE,
];
