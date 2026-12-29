import { Type } from "@sinclair/typebox";
import { listOfCheckedTask } from "@/api/features/attachments/attachments.service";
import { activitiesLast } from "@/api/features/core/activity/activity.service";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import {
  HandleListArg,
  IdArg,
  IdListArg,
  idsOfHandles,
  idsOfLabelTitles,
  mergeIdSets,
  Nullable,
  oneOf,
  requireProjectToolId,
  requireTaskToolId,
  requireTaskToolIds,
  requireToolId,
  TitleListArg,
  toolId,
  toolIds,
} from "@/api/features/mcp/tools/args";
import {
  compactTask,
  TASK_WRITE_ANSWER,
  taskForModel,
  taskWriteAnswer,
  WITHOUT_ACCESS_NOTE,
} from "@/api/features/mcp/tools/compact-task";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import {
  createLabel,
  deleteLabel,
  LabelNotFoundError,
  listLabels,
  lockedLabel,
  updateLabel,
} from "@/api/features/tasks/labels/labels.service";
import { linksOfTasks } from "@/api/features/tasks/links/links.read";
import { LINK_KIND_INPUTS } from "@/api/features/tasks/links/links.rules";
import {
  linkCreatedTask,
  lockLinkTargets,
} from "@/api/features/tasks/links/links.service";
import { COLOR_PATTERN } from "@/api/features/tasks/projects/projects.rules";
import {
  isProjectVisible,
  type ProjectViewer,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import { setRecurrence } from "@/api/features/tasks/recurrence/recurrence.service";
import {
  listTaskActivity,
  TASK_ACTIVITY_DEFAULT_LIMIT,
  TASK_ACTIVITY_MAX_LIMIT,
} from "@/api/features/tasks/tasks/tasks.activity";
import {
  type MergeSummary,
  mergeTask,
  previewMerge,
  unmergeTask,
  visibleSummary,
} from "@/api/features/tasks/tasks/tasks.merge";
import {
  actorOf,
  authorizeDestination,
  authorizeTasks,
  authorizeTrashedTask,
  completeTask,
  createTask,
  deleteTask,
  getTask,
  getTaskWith,
  listTrash,
  moveTask,
  purgeTask,
  reopenTask,
  restoreTask,
  TASKS_DEFAULT_LIMIT,
  TASKS_MAX_LIMIT,
  type TaskDetail,
  TaskNotFoundError,
  TaskRuleError,
  TRASH_RETENTION_DAYS,
  taskVisibleWhere,
  toggleTaskChecklistItem,
  updateTask,
} from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import {
  idOfNumber,
  idOfTrashedTask,
  NO_SUCH_ID,
} from "@/api/lib/entity-numbers";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { literalUnion } from "@/shared/literal-union";
import {
  LABEL_TITLE_MAX_LENGTH,
  RECURRENCE_SPEC_MAX_LENGTH,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from "@/shared/text-limits";

// NOTE: Tasks, over the same service calls as `tasks.controller.ts` and in the same phases: the ids
// the call names parsed and reauthorized for the key asking now on every call (a replay included),
// `before` read there too, and the write in the ledger's transaction with its realtime changes
// published after the commit. On top of the REST shapes, a model can name people by handle, labels
// by title and a task as `#123`; the names are resolved in the write's transaction.

export const TaskIdArg = IdArg('The task\'s id: 123, "123" or "#123".');
const TITLE = { minLength: 1, maxLength: TASK_TITLE_MAX_LENGTH } as const;
const DESCRIPTION = { maxLength: TASK_DESCRIPTION_MAX_LENGTH } as const;
const DATE = { minLength: 1, maxLength: 64 } as const;

const DATES_NOTE =
  "A date is an ISO timestamp with an offset (that exact time), a YYYY-MM-DD date (that whole day, stored as 12:00 in the task's timezone), or hoje, amanhã, today or tomorrow (your today or tomorrow, whole); both dates of a task must be whole days or both exact times. Output dates are ISO with the task's offset.";

const taskNotFound = () => new TaskNotFoundError("task");
const projectNotFound = () => new TaskNotFoundError("project");

const DateArg = (what: string) =>
  Nullable(Type.String(DATE), `${what} null clears it.`);

// NOTE: The date arguments: the issue's `due`/`start`, and the REST spellings `dueAt`/`startAt`
// that a model copies from any task it has read. One of each pair.
const DateArgs = {
  due: Type.Optional(DateArg("The due date.")),
  dueAt: Type.Optional(DateArg("Same as due, in the REST spelling.")),
  start: Type.Optional(DateArg("The start date.")),
  startAt: Type.Optional(DateArg("Same as start, in the REST spelling.")),
};

function datesOf(args: {
  due?: string | null;
  dueAt?: string | null;
  start?: string | null;
  startAt?: string | null;
}) {
  return {
    dueAt: oneOf(["due", "dueAt"], args.due, args.dueAt),
    startAt: oneOf(["start", "startAt"], args.start, args.startAt),
  };
}

async function assigneesOf(
  ids: ReadonlyArray<string | number> | undefined,
  handles: readonly string[] | undefined,
  client: TransactionClient | undefined,
) {
  return mergeIdSets(
    toolIds(ids, () => new TaskRuleError("unknown_assignee")),
    await idsOfHandles(handles, client),
  );
}

async function labelsOf(
  ids: ReadonlyArray<string | number> | undefined,
  titles: readonly string[] | undefined,
  client: TransactionClient | undefined,
  orgId: bigint,
) {
  return mergeIdSets(
    toolIds(ids, () => new TaskRuleError("unknown_label")),
    await idsOfLabelTitles(titles, orgId, client),
  );
}

function statusOf(raw: string | number | undefined) {
  return raw === undefined
    ? undefined
    : requireToolId(raw, () => new TaskRuleError("unknown_status"));
}

// NOTE: The `prepare` of every write on an existing task, and its `before`. `authorizeTasks` is the
// REST routes' own check (privacy only, not the trash), so a replay of a delete still passes; the
// snapshot is then null, and a fresh execution refuses it in the service like REST does.
export async function existingTask(principal: Principal, raw: string | number) {
  const id = await requireTaskToolId(principal.orgId, raw, taskNotFound);
  const viewer = viewerOf(principal);
  await authorizeTasks(viewer, [id]);
  const before: TaskDetail | null = await getTask(viewer, id);
  return { id, before };
}

// NOTE: Two fields of a task snapshot depend on who reads them, not on when the write ran: `links`
// (`linksOfTasks` leaves out a partner in a project the reader cannot see) and, for `task_move`'s
// `before` alone, `project` (the source project a later read may no longer be entitled to, once the
// task itself has moved into one it CAN see). Both are computed for whoever calls FIRST; a replay
// must not still hand a narrower key of the same principal the wider key's partner or its former
// project's name. Every task-write tool below recomputes both for the CURRENT key in `present`,
// fresh or replayed, the same way projects reread `path` in theirs. `projectId` itself is left
// alone, same as a project's own `parentId`: the opaque id still says where it was.
async function withCurrentSnapshotFields(
  detail: unknown,
  viewer: ProjectViewer,
): Promise<unknown> {
  if (!detail || typeof detail !== "object") return detail;
  const row = detail as {
    id: string;
    projectId: string;
    project: { id: string; title: string; kind: string };
  };
  // NOTE: the snapshot names the task and its project by number (S4b).
  const id = (await idOfNumber("task", viewer.orgId, row.id)) ?? NO_SUCH_ID;
  const links =
    (await linksOfTasks(prisma, [id], taskVisibleWhere(viewer))).get(id) ?? [];
  const projectId =
    (await idOfNumber("project", viewer.orgId, row.projectId)) ?? NO_SUCH_ID;
  const project = (await isProjectVisible(viewer, projectId))
    ? row.project
    : { ...row.project, title: "" };
  return { ...detail, links, linksCount: links.length, project };
}

export async function reauthorizeTaskSnapshot(
  recorded: Record<string, unknown>,
  principal: Principal,
): Promise<object> {
  const viewer = viewerOf(principal);
  return taskWriteAnswer({
    ...recorded,
    before: await withCurrentSnapshotFields(recorded.before, viewer),
    after: await withCurrentSnapshotFields(recorded.after, viewer),
  });
}

const TASK_GET = defineTool({
  name: "task_get",
  description:
    "One task by its id, which never changes (not even when the task moves): title, description (markdown), status, priority 0 to 5, startAt/dueAt/allDay/timezone, doneAt, project { id, title, kind } (kind PERSONAL is the personal project), assignees, labels, recurrence (the rule, or null), review (the open review request { id, approver, requestedBy, requestedAt, note, onApprove, approverToldToday, nudgeAvailableAt }, or null: the task is waiting on approver, onApprove is what approving does (complete: completes the task; return: leaves it open, back with requestedBy, or requestedBy.owner for an agent), and approverToldToday means task_review_nudge would be refused until nudgeAvailableAt, the start of the approver's next day), links (each linked task carries news when other people changed it after this task last changed: its newest comments, inline up to 400 characters, and the names of the fields that moved; read it before acting, it may change what this task asks), createdBy and createdVia, mergedInto ({ id, title } of the task it was merged into, or null: a merged task is a redirect, read that one instead), plus attachmentsCount and attachments (the task's files, as task_attachments_list shows them; empty when attachments are not configured). Same answer as GET /api/v1/tasks/:id plus the attachments, without the people's avatarUrl and the plain-text copy of the description (descriptionText). A task in a project you cannot see is not_found.",
  mode: "read",
  scope: "read",
  input: Type.Object({ taskId: TaskIdArg }),
  handler: async (args, { principal }) => {
    const id = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    // NOTE: the attachments in the same snapshot as the visibility check (Codex r1 on #234).
    const task = await getTaskWith(
      viewerOf(principal),
      id,
      async (tx) => ({
        attachments: config.attachments ? await listOfCheckedTask(tx, id) : [],
      }),
      { news: true },
    );
    if (!task) throw taskNotFound();
    return taskForModel(task);
  },
});

const TASK_CREATE = defineTool({
  name: "task_create",
  description: `Create a task. Without projectId the task lands in the personal project of your owner (the person this key works for), authored by you. statusId must be a status of the project's workflow (GET /api/v1/statuses?projectId=) and defaults to its default status. Assignees by id and/or handle (@ana or ana), labels by id and/or title (existing labels only; labels_list shows them). recurrence is a spec such as daily, weekly:sex, monthly-last, every:30d or a raw RRULE (it needs a date on the task). links creates it already linked, all or nothing. ${DATES_NOTE} Pass idempotencyKey if you might retry. Returns { task, withoutAccess }: the task as a list row shows it (task_get reads it whole). ${WITHOUT_ACCESS_NOTE}`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    title: Type.String(TITLE),
    projectId: Type.Optional(
      Nullable(
        IdArg("A project you can see."),
        "Omit for the personal project.",
      ),
    ),
    statusId: Type.Optional(IdArg("A status id.")),
    description: Type.Optional(
      Nullable(Type.String(DESCRIPTION), "Markdown; @handles become mentions."),
    ),
    priority: Type.Optional(
      Nullable(Type.Integer({ minimum: 0, maximum: 5 }), "0 to 5."),
    ),
    ...DateArgs,
    timezone: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        description: "IANA timezone of the task; defaults to yours.",
      }),
    ),
    assigneeIds: Type.Optional(IdListArg("Assignees by user id.")),
    assigneeHandles: Type.Optional(HandleListArg("Assignees by handle.")),
    labelIds: Type.Optional(IdListArg("Labels by id.")),
    labels: Type.Optional(TitleListArg("Labels by title.")),
    recurrence: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: RECURRENCE_SPEC_MAX_LENGTH,
        description:
          "A recurrence spec (daily, weekly:sex, monthly:10, monthly-last, yearly, every:30d, every:2w, a trailing ! to count from the completion, or a raw RRULE).",
      }),
    ),
    links: Type.Optional(
      Type.Array(
        Type.Object({
          kind: literalUnion(LINK_KIND_INPUTS),
          taskId: TaskIdArg,
        }),
        {
          maxItems: 50,
          description:
            "Links the new task is born with, each read from the new task's side as in task_link: { kind: SUBTASK_OF, taskId: 12 } makes it a subtask of #12, { kind: BLOCKS, taskId: 12 } makes it block #12. A task you cannot see is not_found and a SUBTASK_OF cycle is refused, and either way no task is created.",
        },
      ),
    ),
  }),
  prepare: async (args, { principal }) => {
    const viewer = viewerOf(principal);
    const projectId =
      args.projectId == null
        ? null
        : await requireProjectToolId(
            principal.orgId,
            args.projectId,
            projectNotFound,
          );
    if (projectId !== null) {
      await authorizeDestination(viewer, projectId);
    }
    // NOTE: fazer-ai/projects#1242. Every task a link names is reauthorized here, a replay included,
    // as task_link does.
    const named = args.links ?? [];
    const taskIds = await requireTaskToolIds(
      principal.orgId,
      named.map((link) => link.taskId),
      taskNotFound,
    );
    await authorizeTasks(viewer, taskIds);
    const links = named.map((link, index) => ({
      kind: link.kind,
      taskId: taskIds[index] ?? NO_SUCH_ID,
    }));
    return { projectId, links };
  },
  handler: async (args, { principal, client, changes, prepared }) => {
    // NOTE: fazer-ai/projects#1242. One `activitiesLast` around the create, its links and its
    // rule, and the linked tasks locked first, as on the REST route (Codex r2 on #1346).
    const tx = writeClient({ client });
    return activitiesLast(tx, async () => {
      await lockLinkTargets(
        tx,
        viewerOf(principal),
        prepared.links,
        prepared.projectId,
      );
      const actor = actorOf(principal);
      const { withoutAccess, ...task } = await createTask(
        {
          title: args.title,
          projectId: prepared.projectId,
          statusId: statusOf(args.statusId),
          description: args.description,
          priority: args.priority,
          ...datesOf(args),
          timezone: args.timezone,
          assigneeIds: await assigneesOf(
            args.assigneeIds,
            args.assigneeHandles,
            client,
          ),
          labelIds: await labelsOf(
            args.labelIds,
            args.labels,
            client,
            principal.orgId,
          ),
        },
        actor,
        client,
        changes,
      );
      if (args.recurrence === undefined && prepared.links.length === 0) {
        return { created: task, withoutAccess };
      }
      const createdId =
        (await idOfNumber("task", principal.orgId, task.id, client)) ??
        NO_SUCH_ID;
      // NOTE: fazer-ai/projects#1242. In the same transaction, so a refused link rolls the task back.
      await linkCreatedTask(
        createdId,
        prepared.links,
        actor,
        writeClient({ client }),
        changes,
      );
      if (args.recurrence === undefined)
        return { created: task, withoutAccess };
      // NOTE: In the same transaction: a spec that does not parse, or a task with no date to anchor
      // it, rolls the task back too, so a refused call leaves nothing half made. `next` is dropped;
      // `present` below rereads the task (and its rule) fresh, so the merge here never has to be
      // right on its own.
      await setRecurrence(
        createdId,
        { spec: args.recurrence },
        actor,
        client,
        changes,
      );
      return { created: task, withoutAccess };
    });
  },
  // NOTE: The REST twin's own last step (`reauthorizedTask` in tasks.controller.ts): reread the
  // created task for the CURRENT key, after the commit. Two things depend on it, fresh or replayed.
  // First, visibility: `prepare` only ever authorized the DESTINATION project against the key
  // asking now; if the task later moved somewhere that key can no longer see (or a replay comes
  // from a narrower key of the same principal), returning the recorded snapshot as is would hand
  // out a task this call has no business showing, unlike every other read here. Second, freshness:
  // `setRecurrence` bumps the task's own `updatedAt` by hand once it returns (a rule lives in a
  // child row Prisma does not propagate from), so the object `handler` built is stale by exactly
  // that write the moment a spec was given; a plain re-read is simpler than patching one field.
  present: async (recorded, { principal }) => {
    const { id } = recorded.created as { id: string };
    const fresh = await getTask(
      viewerOf(principal),
      (await idOfNumber("task", principal.orgId, id)) ?? NO_SUCH_ID,
    );
    if (!fresh) throw taskNotFound();
    return {
      task: compactTask(fresh),
      withoutAccess: recorded.withoutAccess ?? [],
    };
  },
});

const TASK_UPDATE = defineTool({
  name: "task_update",
  description: `Change a task, partially like the REST PATCH: an omitted field never changes; null clears description and the dates and sets priority back to 0. assigneeIds/assigneeHandles replace the assignees and addAssignee*/removeAssignee* edit them (not both kinds in one call); the same for labels (labelIds/labels, addLabel*/removeLabel*). Moving statusId into a DONE status completes the task and out of it reopens it. ${DATES_NOTE} A call that changes nothing records nothing. ifUpdatedAt makes it conditional (conflict, with current, when the task changed since). Returns ${TASK_WRITE_ANSWER}, plus withoutAccess. ${WITHOUT_ACCESS_NOTE} Here only of the people this call added.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    title: Type.Optional(Type.String(TITLE)),
    statusId: Type.Optional(IdArg("A status id.")),
    description: Type.Optional(
      Nullable(Type.String(DESCRIPTION), "Markdown; null clears it."),
    ),
    priority: Type.Optional(
      Nullable(Type.Integer({ minimum: 0, maximum: 5 }), "0 to 5; null is 0."),
    ),
    ...DateArgs,
    timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    assigneeIds: Type.Optional(IdListArg("Replaces the assignees.")),
    assigneeHandles: Type.Optional(HandleListArg("Replaces the assignees.")),
    addAssigneeIds: Type.Optional(IdListArg("Assignees to add.")),
    addAssigneeHandles: Type.Optional(HandleListArg("Assignees to add.")),
    removeAssigneeIds: Type.Optional(IdListArg("Assignees to remove.")),
    removeAssigneeHandles: Type.Optional(HandleListArg("Assignees to remove.")),
    labelIds: Type.Optional(IdListArg("Replaces the labels.")),
    labels: Type.Optional(TitleListArg("Replaces the labels, by title.")),
    addLabelIds: Type.Optional(IdListArg("Labels to add.")),
    addLabels: Type.Optional(TitleListArg("Labels to add, by title.")),
    removeLabelIds: Type.Optional(IdListArg("Labels to remove.")),
    removeLabels: Type.Optional(TitleListArg("Labels to remove, by title.")),
    ifUpdatedAt: Type.Optional(
      Type.String({
        maxLength: 64,
        description:
          "The task's updatedAt as you saw it: when it changed since, nothing is written and the refusal is conflict, with current (the task as it is now).",
      }),
    ),
  }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => {
    const { withoutAccess, ...after } = await updateTask(
      prepared.id,
      {
        title: args.title,
        statusId: statusOf(args.statusId),
        description: args.description,
        priority: args.priority,
        ...datesOf(args),
        timezone: args.timezone,
        assigneeIds: await assigneesOf(
          args.assigneeIds,
          args.assigneeHandles,
          client,
        ),
        addAssigneeIds: await assigneesOf(
          args.addAssigneeIds,
          args.addAssigneeHandles,
          client,
        ),
        removeAssigneeIds: await assigneesOf(
          args.removeAssigneeIds,
          args.removeAssigneeHandles,
          client,
        ),
        labelIds: await labelsOf(
          args.labelIds,
          args.labels,
          client,
          principal.orgId,
        ),
        addLabelIds: await labelsOf(
          args.addLabelIds,
          args.addLabels,
          client,
          principal.orgId,
        ),
        removeLabelIds: await labelsOf(
          args.removeLabelIds,
          args.removeLabels,
          client,
          principal.orgId,
        ),
        ifUpdatedAt: args.ifUpdatedAt,
      },
      actorOf(principal),
      client,
      changes,
    );
    return { before: prepared.before, after, withoutAccess };
  },
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_COMPLETE = defineTool({
  name: "task_complete",
  description: `Complete a task: doneAt is stamped and it moves to the first DONE status. Idempotent: an already done task comes back unchanged. A recurring task rolls instead: the occurrence goes to its completions, the task moves to its next date and stays open, and rolled is { previousDueAt, nextDueAt } (null for a plain task). note is kept on the activity. Returns ${TASK_WRITE_ANSWER}, plus rolled.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    note: Type.Optional(Type.String({ maxLength: 5000 })),
  }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => {
    const { task, rolled } = await completeTask(
      prepared.id,
      { note: args.note },
      actorOf(principal),
      client,
      changes,
    );
    return { before: prepared.before, after: task, rolled };
  },
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_REOPEN = defineTool({
  name: "task_reopen",
  description: `Reopen a completed or cancelled task: doneAt is cleared and it goes back to the default status. An open task comes back unchanged, except a recurring one, where reopen undoes its last roll (its dates go back and that completion is removed) or is refused when there is none to undo. Returns ${TASK_WRITE_ANSWER}.`,
  mode: "write",
  scope: "write",
  input: Type.Object({ taskId: TaskIdArg }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (_args, { principal, client, changes, prepared }) => ({
    before: prepared.before,
    after: await reopenTask(prepared.id, actorOf(principal), client, changes),
  }),
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_MOVE = defineTool({
  name: "task_move",
  description: `Move a task to another project; its id stays the same and it goes last there. The project must be one you can see, and cannot be someone else's personal project or a merged project. Returns ${TASK_WRITE_ANSWER}.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    projectId: IdArg("The destination project."),
  }),
  prepare: async (args, { principal }) => {
    const target = await existingTask(principal, args.taskId);
    const projectId = await requireProjectToolId(
      principal.orgId,
      args.projectId,
      projectNotFound,
    );
    await authorizeDestination(viewerOf(principal), projectId);
    return { ...target, projectId };
  },
  handler: async (_args, { principal, client, changes, prepared }) => ({
    before: prepared.before,
    after: await moveTask(
      prepared.id,
      prepared.projectId,
      actorOf(principal),
      client,
      changes,
    ),
  }),
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_DELETE = defineTool({
  name: "task_delete",
  description: `Delete a task (to the trash): from then on it is not_found and leaves every list and view. Needs confirm: true. Returns { task, deleted: true }, the task as it was.`,
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "The task goes to the trash, where task_restore brings it back for 30 days.",
  },
  input: Type.Object({ taskId: TaskIdArg }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (_args, { principal, client, changes, prepared }) => {
    await deleteTask(prepared.id, actorOf(principal), client, changes);
    return { before: prepared.before, after: null };
  },
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

// NOTE: fazer-ai/projects#387. The trash, as REST has it: what this caller may see, restore and purge.
const TASKS_TRASH = defineTool({
  name: "tasks_trash",
  description: `The deleted tasks you may see and restore, newest deletion first: { data: [{ id, title, project: { id, title, kind, deleted, archived }, deletedAt, deletedBy, purgeAt }], total, limit, offset }. purgeAt is when the task is removed for good, ${TRASH_RETENTION_DAYS} days after its deletion. Same answer as GET /api/v1/tasks/trash.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: TASKS_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async (args, { principal }) => {
    const limit = args.limit ?? TASKS_DEFAULT_LIMIT;
    const offset = args.offset ?? 0;
    const page = await listTrash(viewerOf(principal), { limit, offset });
    return { ...page, limit, offset };
  },
});

const TASK_RESTORE = defineTool({
  name: "task_restore",
  description: `Bring a task back from the trash (tasks_trash lists it) as it was, with its comments, links, files, labels, assignees and dates. A task of a deleted or archived project goes to the project it was merged into when you see it, otherwise to your personal project. A task not in the trash comes back as it is. Returns { task, restored: true }.`,
  mode: "write",
  scope: "write",
  input: Type.Object({ taskId: TaskIdArg }),
  prepare: async (args, { principal }) => {
    const id =
      (await idOfTrashedTask(
        principal.orgId,
        requireToolId(args.taskId, taskNotFound).toString(),
      )) ?? NO_SUCH_ID;
    await authorizeTrashedTask(viewerOf(principal), id);
    return { id };
  },
  handler: async (_args, { principal, client, changes, prepared }) => ({
    before: null,
    after: await restoreTask(prepared.id, actorOf(principal), client, changes),
  }),
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_PURGE = defineTool({
  name: "task_purge",
  description:
    "Delete a task in the trash for good, now: its comments, links, activity, notifications, reminders and files go with it. Irreversible; needs confirm: true. A task outside the trash is not_found. Returns { before: null, after: null }.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: the task and everything on it are gone for good.",
  },
  input: Type.Object({ taskId: TaskIdArg }),
  prepare: async (args, { principal }) => {
    const id =
      (await idOfTrashedTask(
        principal.orgId,
        requireToolId(args.taskId, taskNotFound).toString(),
      )) ?? NO_SUCH_ID;
    await authorizeTrashedTask(viewerOf(principal), id);
    return { id };
  },
  handler: async (_args, { principal, client, changes, prepared }) => {
    await purgeTask(prepared.id, actorOf(principal), client, changes);
    return { before: null, after: null };
  },
});

const LABELS_LIST = defineTool({
  name: "labels_list",
  description:
    "Every label of the organization, ordered by title without regard to case: { data: [{ id, title, color }] }. task_create and task_update take labels by these titles or ids. Same answer as GET /api/v1/labels.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, context) => ({
    data: await listLabels(context.principal.orgId),
  }),
});

const LabelIdArg = IdArg("The label's id, as labels_list shows it.");
const LabelTitleArg = Type.String({
  minLength: 1,
  maxLength: LABEL_TITLE_MAX_LENGTH,
  description:
    "Unique without regard to case: Bug next to an existing bug is a conflict. Kept in the case it was written in.",
});
const LabelColorArg = Nullable(
  Type.String({ pattern: COLOR_PATTERN }),
  "#rrggbb, stored lowercase; null for no color.",
);

const labelNotFound = () => new LabelNotFoundError();

const LABEL_CREATE = defineTool({
  name: "label_create",
  description:
    "Create a label, which every task can then take by its title (task_create, task_update). Labels are one list for everybody, so check labels_list first. Returns { created: { id, title, color } }. Same as POST /api/v1/labels.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    title: LabelTitleArg,
    color: Type.Optional(LabelColorArg),
  }),
  handler: async (args, context) => ({
    created: await createLabel(
      { title: args.title, color: args.color },
      actorOf(context.principal),
      writeClient(context),
    ),
  }),
});

const LABEL_UPDATE = defineTool({
  name: "label_update",
  description:
    "Rename or recolor a label, on every task that has it. Partial: an omitted field never changes, and color: null clears the color. A title another label has (without regard to case) is a conflict. Returns { before, after }. Same as PATCH /api/v1/labels/:id.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    labelId: LabelIdArg,
    title: Type.Optional(LabelTitleArg),
    color: Type.Optional(LabelColorArg),
  }),
  // NOTE: `before` is read by the handler, which a replay never runs: a replay after the label was
  // deleted still answers its recorded result (Codex r1 on #585).
  prepare: async (args) => ({ id: requireToolId(args.labelId, labelNotFound) }),
  handler: async (args, context) => ({
    // NOTE: read under the label's lock, in the ledger's transaction (a read on the global client
    // waits for a second connection), so a concurrent update cannot slip between this before and
    // the update's own write (Codex r2 and r4 on #585).
    before: await lockedLabel(
      writeClient(context),
      context.prepared.id,
      context.principal.orgId,
    ),
    after: await updateLabel(
      context.prepared.id,
      { title: args.title, color: args.color },
      actorOf(context.principal),
      writeClient(context),
    ),
  }),
});

const LABEL_DELETE = defineTool({
  name: "label_delete",
  description:
    "Delete a label: it leaves every task that had it, and each of those tasks records the change. Returns { before, after: null }. Same as DELETE /api/v1/labels/:id.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: label_create makes a new label, which no task has.",
  },
  input: Type.Object({ labelId: LabelIdArg }),
  // NOTE: only the id here: prepare runs on a replay too, after the delete, when no label is left
  // to find; `before` is the label deleteLabel locked (Codex r1 on #585).
  prepare: async (args) => ({ id: requireToolId(args.labelId, labelNotFound) }),
  handler: async (_args, context) => ({
    before: await deleteLabel(
      context.prepared.id,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    ),
    after: null,
  }),
});

// NOTE: fazer-ai/projects#454. The arguments of a box of a task list, shared with the comment tool.
export const ChecklistArgs = {
  index: Type.Integer({
    minimum: 0,
    maximum: 50_000,
    description:
      "The box's position among the task list items (`- [ ]`, `- [x]`) of the markdown, from 0, in document order as the markdown parser reads them: a `[ ]` inside code is not an item, one in a quote or a nested list is.",
  }),
  checked: Type.Boolean({
    description: "The state you saw the box in; the call flips it.",
  }),
  text: Type.String({
    maxLength: 50_000,
    description:
      "The item's text as you saw it, without the markup (`- [ ] Ship **it**` is `Ship it`).",
  }),
};

export const CHECKLIST_TOOL_NOTE =
  "The markdown is read again as it is now and only the character between that item's brackets changes, so ticking a box never rewrites anything else. When that item is no longer there as you saw it (someone edited in between), nothing is written and the refusal is conflict, with current.";

const TASK_CHECKLIST_TOGGLE = defineTool({
  name: "task_checklist_toggle",
  description: `Tick or untick one box of a task's description, without rewriting the description. ${CHECKLIST_TOOL_NOTE} It is a description edit (task.updated, the same notifications; mentions already there are not notified again). Returns ${TASK_WRITE_ANSWER}. Same rules as POST /api/v1/tasks/:id/description/checkbox.`,
  mode: "write",
  scope: "write",
  input: Type.Object({ taskId: TaskIdArg, ...ChecklistArgs }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => ({
    before: prepared.before,
    after: await toggleTaskChecklistItem(
      prepared.id,
      { index: args.index, checked: args.checked, text: args.text },
      actorOf(principal),
      writeClient({ client }),
      changes,
    ),
  }),
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_ACTIVITY = defineTool({
  name: "task_activity",
  description: `A task's own history, newest first, in the shape of changes_since (id, at, actor, via, action, before, after, meta): every activity whose entity is the task, its comments included, except reactions and who subscribed or unsubscribed; when someone added or removed another person, it is there. meta.person ({ handle, name }, null once the account is gone) says whom, as it does for an assignee added or removed and for whom a review was asked of. { data, total, limit, offset }; limit defaults to ${TASK_ACTIVITY_DEFAULT_LIMIT}, at most ${TASK_ACTIVITY_MAX_LIMIT}. Same answer as GET /api/v1/tasks/:id/activity; a task you cannot see is not_found.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    taskId: TaskIdArg,
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: TASK_ACTIVITY_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async (args, { principal }) => {
    const page = await listTaskActivity(
      viewerOf(principal),
      await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
      {
        limit: args.limit ?? TASK_ACTIVITY_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      },
    );
    if (!page) throw taskNotFound();
    return page;
  },
});

// NOTE: fazer-ai/projects#1241 (docs/collaboration.md "Merging tasks").
const TASK_MERGE = defineTool({
  name: "task_merge",
  description:
    "Merge a task into another (intoId), for a duplicate: its comments (marked with mergedFrom), attachments, subtasks, links, agent sessions and absolute reminders move to intoId, its assignees, labels and followers are added there, and intoId's empty fields (priority, dates) take its values; intoId keeps its title and status and gets its description under a heading. Its pending review, recurrence and relative reminders end. It keeps its history and answers task_get with mergedInto, out of every list and closed to writes (conflict). With dryRun: true nothing is written and the answer is { dryRun, source, target, widensAudience, audienceKey, allowed, refusal, moves, ends }: run it first. A merge that would show the task to people who cannot see it now (widensAudience) needs its project's owner or an admin (forbidden), and confirmAudience set to the dry run's audienceKey once you told the person and they agreed; without it, or when the readers changed since that dry run, that merge is a conflict (audience_unconfirmed) and nothing is written. Returns { task, moved, ends }: intoId as a list row shows it, what moved and what ended. task_unmerge undoes it.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: IdArg("The task to merge away (the duplicate)."),
    intoId: IdArg("The task that absorbs it."),
    dryRun: Type.Optional(
      Type.Boolean({
        description: "true answers what the merge would do and writes nothing.",
      }),
    ),
    confirmAudience: Type.Optional(
      Type.String({
        maxLength: 64,
        description:
          "The dry run's audienceKey, once the person agreed that the merge shows the task to people who cannot see it now. Required for such a merge.",
      }),
    ),
  }),
  prepare: async (args, { principal }) => {
    const source = await existingTask(principal, args.taskId);
    const into = await existingTask(principal, args.intoId);
    return { id: source.id, intoId: into.id };
  },
  handler: async (args, { principal, client, changes, prepared }) => {
    const actor = actorOf(principal);
    if (args.dryRun) return previewMerge(prepared.id, prepared.intoId, actor);
    const result = await mergeTask(
      prepared.id,
      prepared.intoId,
      actor,
      client,
      changes,
      { confirmAudience: args.confirmAudience },
    );
    return { ...result, task: compactTask(result.task) };
  },
  present: async (recorded, { principal, prepared }) => {
    const viewer = viewerOf(principal);
    if ("moves" in recorded)
      return {
        ...recorded,
        moves: await visibleSummary(viewer, recorded.moves as MergeSummary),
      };
    if (!("moved" in recorded)) return recorded;
    const task = await getTask(viewer, prepared.intoId);
    return {
      ...recorded,
      moved: await visibleSummary(viewer, recorded.moved as MergeSummary),
      task: task ? compactTask(task) : null,
    };
  },
});

const TASK_UNMERGE = defineTool({
  name: "task_unmerge",
  description: `Undo a task's merge, called on the merged task: everything the merge moved goes back, and the task it went into loses the assignees, labels, followers and field values the merge added, but only where they are still as the merge left them: what someone changed since stays, and kept names it (priority, dates, description, assignees, labels, subscribers). What was written there since stays, except replies to a thread that goes back; carrying those to people who cannot see the target needs its project's owner or an admin (forbidden). A review the merge ended stays ended. A task that is not merged, whose target was merged into another task since, whose linked tasks or links changed since (merged, purged or unlinked), or whose last merge's target was purged is a conflict, and nothing is written. Pass intoId, the task you saw it merged into, to be refused (conflict, undo_stale) when its last merge went elsewhere since. A file still uploading to the task that would lose it is a conflict too (uploads_pending). Returns ${TASK_WRITE_ANSWER}, plus kept.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    intoId: Type.Optional(
      IdArg(
        "The task you saw this one merged into: the undo goes on only while its last merge went there.",
      ),
    ),
  }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => {
    const { task, kept } = await unmergeTask(
      prepared.id,
      actorOf(principal),
      client,
      changes,
      {
        intoNumber:
          args.intoId === undefined
            ? undefined
            : (toolId(args.intoId)?.toString() ?? ""),
      },
    );
    return { before: prepared.before, after: task, kept };
  },
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

export const TASK_TOOLS = [
  TASK_GET,
  TASK_ACTIVITY,
  TASK_CREATE,
  TASK_UPDATE,
  TASK_CHECKLIST_TOGGLE,
  TASK_COMPLETE,
  TASK_REOPEN,
  TASK_MOVE,
  TASK_MERGE,
  TASK_UNMERGE,
  TASK_DELETE,
  TASKS_TRASH,
  TASK_RESTORE,
  TASK_PURGE,
];

export const LABEL_TOOLS = [
  LABELS_LIST,
  LABEL_CREATE,
  LABEL_UPDATE,
  LABEL_DELETE,
];
