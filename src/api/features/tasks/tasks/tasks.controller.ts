import { Elysia, t } from "elysia";
import { ActivitySchema } from "@/api/features/core/activity/activity.schemas";
import { activitiesLast } from "@/api/features/core/activity/activity.service";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import { LINK_KIND_INPUTS } from "@/api/features/tasks/links/links.rules";
import {
  linkCreatedTask,
  lockLinkTargets,
} from "@/api/features/tasks/links/links.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { RolledSchema } from "@/api/features/tasks/recurrence/recurrence.schemas";
import { setRecurrence } from "@/api/features/tasks/recurrence/recurrence.service";
import { SubscriberSchema } from "@/api/features/tasks/subscriptions/subscriptions.schemas";
import {
  listSubscribers,
  type Subscriber,
} from "@/api/features/tasks/subscriptions/subscriptions.store";
import {
  listTaskActivity,
  TASK_ACTIVITY_DEFAULT_LIMIT,
  TASK_ACTIVITY_MAX_LIMIT,
} from "@/api/features/tasks/tasks/tasks.activity";
import {
  CHECKLIST_TOGGLE,
  ID_LIST,
  Id,
  IdParam,
  mergedCode,
  parseRef,
  parseRefs,
  projectRef,
  ruleRefused,
  taskPathId,
  taskPathIds,
  taskRef,
  tasksRefusal,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import {
  mergeTask,
  previewMerge,
  unmergeTask,
  visibleSummary,
} from "@/api/features/tasks/tasks/tasks.merge";
import {
  CreatedTaskSchema,
  PatchedTaskSchema,
  TaskMergeSchema,
  TaskSchema,
  TrashPageSchema,
} from "@/api/features/tasks/tasks/tasks.schemas";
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
  listProjectTasks,
  listTrash,
  moveTask,
  purgeTask,
  reopenTask,
  reorderTasks,
  restoreTask,
  TASKS_DEFAULT_LIMIT,
  TASKS_MAX_LIMIT,
  type TaskActor,
  type TaskDetail,
  TaskNotFoundError,
  toggleTaskChecklistItem,
  updateTask,
} from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import {
  idOfNumber,
  idOfTrashedTask,
  NO_SUCH_ID,
} from "@/api/lib/entity-numbers";
import { translate } from "@/api/lib/i18n";
import {
  doc,
  docText,
  errors,
  fieldDescriptions,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import {
  extend,
  listSchema,
  offsetPageSchema,
  SuccessSchema,
} from "@/api/lib/response-schemas";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import {
  RECURRENCE_SPEC_MAX_LENGTH,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from "@/shared/text-limits";

// NOTE: the date grammar `startAt` and `dueAt` share, on create and on edit, where `null` also clears.
function dateInputText() {
  return docText(
    "openapi.tasks.dateInput",
    "Accepts an ISO timestamp with an offset, a `YYYY-MM-DD` date, or `hoje`, `amanhã`, `today`, `tomorrow`, which pick the day on the caller's calendar. A whole day is stored at noon in the task's timezone, so read it as a date in that zone. Use whole dates or exact times consistently across `startAt` and `dueAt`, since both share `allDay`.",
  );
}

function dateInputClearText() {
  return docText(
    "openapi.tasks.dateInputClear",
    "{{dateInput}} `null` clears the date.",
    {
      dateInput: dateInputText(),
    },
  );
}

const TITLE = t.String({ minLength: 1, maxLength: TASK_TITLE_MAX_LENGTH });
const DESCRIPTION = t.String({ maxLength: TASK_DESCRIPTION_MAX_LENGTH });
const PRIORITY = t.Integer({ minimum: 0, maximum: 5 });
// NOTE: A date is a string the service reads (an ISO instant with an offset, `YYYY-MM-DD`, or
// `hoje`/`amanhã`/`today`/`tomorrow`): its grammar is richer than a JSON Schema `format`, so the
// schema only bounds the length and the service answers anything else with a 422 that says what it
// takes.
const DATE_INPUT = t.String({ minLength: 1, maxLength: 64 });
const TIMEZONE = t.String({ minLength: 1, maxLength: 64 });
const LINK_KIND = literalUnion(LINK_KIND_INPUTS);

function notFound() {
  return translate("errors.taskNotFound", "Task not found");
}

// NOTE: The `prepare` of every route that names a task in its path: parsed, then reauthorized for
// the credential asking now (see `authorizeTasks`).
async function authorizedTask(actor: TaskActor, raw: string): Promise<bigint> {
  const id = await taskPathId(actor.viewer.orgId, raw);
  await authorizeTasks(actor.viewer, [id]);
  return id;
}

// NOTE: `taskWrite`'s `reauthorize`: rebuilds a `TaskDetail` from the CURRENT viewer rather than
// trusting the cached (or even the just-written) body, which is what keeps the embedded
// `project { id, title, kind }` from naming a project a narrower replaying credential must not see. See
// the note on `taskWrite`.
async function reauthorizedTask(
  actor: TaskActor,
  id: bigint,
): Promise<TaskDetail> {
  const fresh = await getTask(actor.viewer, id);
  if (!fresh) throw new TaskNotFoundError("task");
  return fresh;
}

// NOTE: fazer-ai/projects#1241. The 409 of a merge and of its undo names its rule in `code`.
function mergeConflict() {
  return t.Object(
    {
      error: t.String(),
      code: t.Optional(
        t.Union(
          [
            t.Literal("merged"),
            t.Literal("cycle"),
            t.Literal("not_merged"),
            t.Literal("target_merged"),
            t.Literal("undo_conflict"),
            t.Literal("undo_stale"),
            t.Literal("uploads_pending"),
            t.Literal("audience_unconfirmed"),
          ],
          {
            description: docText(
              "openapi.tasks.merge.conflictCode",
              "`merged`: one of the two tasks is already merged. `cycle`: the merge would make the target its own ancestor. `not_merged`: there is no merge to undo. `target_merged`: the target was merged into another task since. `undo_conflict`: a task or link the merge moved was merged, purged or unlinked since, or the task it went into was purged, so the undo writes nothing. `undo_stale`: the target named in `intoId` is not the task's last merge's. `uploads_pending`: a file is still uploading to the task that would lose it. `audience_unconfirmed`: the merge would show the task to more people and `confirmAudience` is missing or no longer matches them.",
            ),
          },
        ),
      ),
    },
    {
      description: docText(
        "openapi.tasks.merge.conflict",
        "Conflict, with the rule in `code`.",
      ),
    },
  );
}

// NOTE: fazer-ai/projects#1242. The 409 of a create: a task one of its `links` names was merged
// since (`merged`), a refusal a retry meets again, or the idempotency key still running, which has no
// `code`. The offline queue tells the two apart by `code`.
function createConflict() {
  return t.Object(
    {
      error: t.String(),
      code: t.Optional(
        t.Literal("merged", {
          description: docText(
            "openapi.tasks.createATask.mergedCode",
            "`merged`: a task named in `links` was merged into another one, and nothing new is linked to a merged task.",
          ),
        }),
      ),
    },
    {
      description: docText(
        "openapi.tasks.createATask.conflict",
        "Conflict: a task named in `links` was merged (`merged`), or the idempotency key is still running.",
      ),
    },
  );
}

// NOTE: Tasks, by screen and by agent. Visibility is the project's: a task in a project the caller
// cannot see answers 404 on every route, exactly like the project.
export const tasksController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .post(
    "/tasks",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        async () => {
          const projectId =
            body.projectId == null
              ? null
              : await projectRef(principal.orgId, body.projectId);
          if (body.projectId != null && projectId === null) {
            throw new TaskNotFoundError("project");
          }
          if (projectId !== null) {
            await authorizeDestination(actor.viewer, projectId);
          }
          // NOTE: fazer-ai/projects#1242. Every task a link names is reauthorized here, a replay
          // included, as `POST /tasks/:id/links` does: one the caller cannot see is a 404 and
          // nothing is created.
          const named = body.links ?? [];
          const taskIds = await taskPathIds(
            principal.orgId,
            named.map((link) => link.taskId),
          );
          await authorizeTasks(actor.viewer, taskIds);
          const links = named.map((link, index) => ({
            kind: link.kind,
            taskId: taskIds[index] ?? NO_SUCH_ID,
          }));
          return { projectId, links };
        },
        // NOTE: fazer-ai/projects#1242. One `activitiesLast` around the whole create, its links and
        // its rule: the task's activities wait with the links' for every lock the links take (the
        // tree's), so none is handed an id while the write still waits (Codex r2 on #1346). The
        // linked tasks are locked first, before the create's own locks (`lockLinkTargets`).
        async (tx, { projectId, links }, changes) =>
          activitiesLast(tx, async () => {
            const place = {
              projectId,
              statusId:
                body.statusId === undefined
                  ? undefined
                  : parseRef(body.statusId, "unknown_status"),
              labelIds: parseRefs(body.labelIds, "unknown_label"),
            };
            await lockLinkTargets(tx, actor.viewer, links, place);
            const created = await createTask(
              {
                ...place,
                title: body.title,
                description: body.description,
                priority: body.priority,
                startAt: body.startAt,
                dueAt: body.dueAt,
                timezone: body.timezone,
                assigneeIds: parseRefs(body.assigneeIds, "unknown_assignee"),
              },
              actor,
              tx,
              changes,
            );
            if (body.recurrence === undefined && links.length === 0) {
              return created;
            }
            const createdId =
              (await idOfNumber("task", principal.orgId, created.id, tx)) ??
              NO_SUCH_ID;
            // NOTE: fazer-ai/projects#1242. In the same transaction, so a link to a task the caller
            // cannot see or a SUBTASK_OF cycle rolls the task back too. The reread after the commit
            // shows the links.
            await linkCreatedTask(createdId, links, actor, tx, changes);
            if (body.recurrence === undefined) return created;
            // NOTE: fazer-ai/projects#1075. In the same transaction, as `task_create` on MCP does: a
            // spec that does not parse, or a task with no date to anchor it, rolls the task back too,
            // so a refused create leaves nothing half made. The reread after the commit shows the rule.
            await setRecurrence(
              createdId,
              { spec: body.recurrence },
              actor,
              tx,
              changes,
            );
            return created;
          }),
        // NOTE: `withoutAccess` is what this create did, so it comes from the recorded answer; one
        // recorded before fazer-ai/projects#1126 has none.
        async (_prepared, created) => ({
          ...(await reauthorizedTask(
            actor,
            await taskPathId(principal.orgId, created.id),
          )),
          withoutAccess: created.withoutAccess ?? [],
        }),
      );
    },
    {
      requireScope: "write",
      body: t.Object({
        title: TITLE,
        projectId: t.Optional(t.Nullable(Id)),
        statusId: t.Optional(Id),
        description: t.Optional(t.Nullable(DESCRIPTION)),
        priority: t.Optional(t.Nullable(PRIORITY)),
        startAt: t.Optional(
          t.Nullable(DATE_INPUT, { description: dateInputText() }),
        ),
        dueAt: t.Optional(
          t.Nullable(DATE_INPUT, { description: dateInputText() }),
        ),
        timezone: t.Optional(TIMEZONE),
        assigneeIds: t.Optional(ID_LIST),
        labelIds: t.Optional(ID_LIST),
        recurrence: t.Optional(
          t.String({
            minLength: 1,
            maxLength: RECURRENCE_SPEC_MAX_LENGTH,
            description: docText(
              "openapi.tasks.createATask.recurrence",
              "A recurrence spec, as in `PUT /tasks/{id}/recurrence`: `daily`, `weekly:sex`, `monthly:10`, `monthly-last`, `every:30d` or a raw RRULE. The task needs a date to anchor it.",
            ),
          }),
        ),
        links: t.Optional(
          t.Array(t.Object({ kind: LINK_KIND, taskId: Id }), {
            maxItems: 50,
            description: docText(
              "openapi.tasks.createATask.links",
              "Links the new task is created with, each `{ kind, taskId }` read from the new task's side, as in `POST /tasks/{id}/links`: kind `SUBTASK_OF` with taskId `12` makes it a subtask of task 12. A task the caller cannot see is a 404 and a `SUBTASK_OF` cycle a 422, and either way nothing is created.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText("openapi.tasks.createATask.summary", "Create a task"),
          docText(
            "openapi.tasks.createATask.description",
            "Creates a task in the selected project or defaults to the caller's personal project, already linked to the tasks in `links` when given. For an agent, the default is its owner's personal project and the agent remains the author.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.tasks.theNewTask",
              "The new task. Dates use ISO timestamps with the task's offset. `mentionUserIds` identifies existing users mentioned by `@handle` in the Markdown description, and `descriptionText` contains the description without markup. `withoutAccess` lists the assigned or mentioned people who cannot see the task, each as `{ id, handle, name, kind, as }`, with `assigned`, `mentioned` or both in `as`. They are not notified.",
            ),
            CreatedTaskSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        ...ruleRefused(),
        409: createConflict(),
      },
    },
  )
  .post(
    "/tasks/reorder",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const ids = await Promise.all(
            body.ids.map((raw) => taskPathId(principal.orgId, raw)),
          );
          await authorizeTasks(actor.viewer, ids);
          return ids;
        },
        async (tx, ids, changes) => ({
          data: await reorderTasks(
            ids,
            body.statusId === undefined
              ? undefined
              : parseRef(body.statusId, "unknown_status"),
            actor,
            tx,
            changes,
            // NOTE: round 40 review, team decision (see decisions[]): a key that fails to parse as
            // an id is dropped rather than a 422 -- this reorder's own `ids` (parsed and authorized
            // above) is the sole source of truth for WHICH tasks are being reordered, so an occurrence
            // keyed to something else answers nothing either way.
            body.occurrences === undefined
              ? undefined
              : new Map(
                  Object.entries(body.occurrences).flatMap(([key, value]) => {
                    // NOTE: the keys are the numbers `ids` named (S4b); a key that is not one of
                    // them answers nothing, as before.
                    const number = parseId(key);
                    const at =
                      number === null
                        ? -1
                        : body.ids.findIndex((raw) => parseId(raw) === number);
                    const taskId = at === -1 ? null : (ids[at] ?? null);
                    return taskId === null
                      ? []
                      : ([[taskId, value]] as [bigint, string | null][]);
                  }),
                ),
          ),
        }),
        // NOTE: `result.data` carries the `completionId` `reorderTasks` answered per task, for
        // whichever ones a `statusId` reorder rolled or closed (round 36 review, finding 3, the
        // reorder sibling of `/complete`'s own reauthorize below) -- `reauthorizedTask` rebuilds
        // only the task itself from the CURRENT viewer, so it is merged back in here rather than
        // dropped.
        async (_ids, result) => ({
          data: await Promise.all(
            result.data.map(async (task) => ({
              ...(await reauthorizedTask(
                actor,
                await taskPathId(principal.orgId, task.id),
              )),
              completionId: task.completionId,
            })),
          ),
        }),
      );
    },
    {
      requireScope: "write",
      body: t.Object({
        ids: t.Array(Id, { minItems: 1, maxItems: 1000 }),
        statusId: t.Optional(Id),
        occurrences: t.Optional(
          t.Record(t.String(), t.Nullable(t.String({ maxLength: 64 })), {
            description: docText(
              "openapi.tasks.reorderOccurrences",
              "For each listed task moving to DONE, use its task ID as the key and its displayed dueAt, or startAt if it has no due date, as the value. If the supplied occurrence no longer matches, the task is returned in its current state without advancing it again.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText("openapi.tasks.reorderTasks.summary", "Reorder tasks"),
          docText(
            "openapi.tasks.reorderTasks.description",
            "Reorders tasks within one project as a block, starting where the first listed task currently sits. The same request can move the tasks to another status, completing or reopening them as a PATCH would.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.theReorderedTasks",
              "Returns `{ data }` with the tasks in the requested order. A task that was advanced or closed by the requested status change may include `completionId`.",
            ),
            listSchema(
              extend(TaskSchema, { completionId: t.Optional(t.String()) }),
            ),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .get(
    "/tasks/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = await taskRef(principal.orgId, params.id);
      const task =
        id === null
          ? null
          : await getTaskWith(
              viewerOf(principal),
              id,
              // NOTE: fazer-ai/projects#736. Who follows it comes with the task a panel opens on, so an
              // open still costs one request (fazer-ai/projects#297). Only here: optional in the type,
              // since no row of a list and no answer of a write carries it.
              async (tx): Promise<{ followers?: Subscriber[] }> => ({
                followers: await listSubscribers(tx, { type: "TASK", id }),
              }),
              { news: true },
            );
      if (!task) {
        set.status = 404;
        return { error: notFound() };
      }
      return task;
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.tasks.getATask.summary", "Get a task"),
          docText(
            "openapi.tasks.getATask.description",
            "Retrieves a task by its number in the organization, such as `#<number>`. The same number continues to work after the task moves to another project.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.theTaskDetails",
              "Includes the project, status, assignees, labels, author and `createdVia`. A personal project has `kind: PERSONAL`, and `createdBy.owner` identifies an agent’s owner and is null for a person. `recurrence` is null without a rule. The link, comment and attachment counts reflect what the caller can see, and `completionsCount` includes recorded occurrences even after the rule is removed. `followers` lists who follows the task, as `GET /tasks/{id}/subscribers` does, and no other answer carries it.",
            ),
            extend(TaskSchema, { followers: t.Array(SubscriberSchema) }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/tasks/:id/activity",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = await taskRef(principal.orgId, params.id);
      const page =
        id === null
          ? null
          : await listTaskActivity(viewerOf(principal), id, {
              limit: query.limit ?? TASK_ACTIVITY_DEFAULT_LIMIT,
              offset: query.offset ?? 0,
            });
      if (!page) {
        set.status = 404;
        return { error: notFound() };
      }
      return page;
    },
    {
      requireScope: "read",
      params: IdParam,
      query: t.Object({
        limit: t.Optional(
          t.Numeric({
            minimum: 1,
            maximum: TASK_ACTIVITY_MAX_LIMIT,
            description: docText(
              "openapi.tasks.activityLimit",
              "Maximum number of results in the page. Defaults to 50 and accepts up to 200.",
            ),
            multipleOf: 1,
          }),
        ),
        offset: t.Optional(
          t.Numeric({
            minimum: 0,
            maximum: MAX_PAGINATION_OFFSET,
            multipleOf: 1,
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.tasks.listATaskSActivity.summary",
            "List a task's activity",
          ),
          docText(
            "openapi.tasks.listATaskSActivity.description",
            "Lists the task's activity newest first, including comments. Reactions are excluded, and so are subscriptions, except when someone adds or removes another person. `meta.person` names that person, an assignee added or removed, or whom a review was asked of.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.aPageOfTheTask",
              "Returns `{ data, total, limit, offset }`. Each activity uses the shape of `GET /changes` with `id`, `at`, `actor`, `via`, `action`, `before`, `after` and `meta`.",
            ),
            offsetPageSchema(ActivitySchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .patch(
    "/tasks/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          updateTask(
            id,
            {
              title: body.title,
              statusId:
                body.statusId === undefined
                  ? undefined
                  : parseRef(body.statusId, "unknown_status"),
              description: body.description,
              priority: body.priority,
              startAt: body.startAt,
              dueAt: body.dueAt,
              timezone: body.timezone,
              assigneeIds: parseRefs(body.assigneeIds, "unknown_assignee"),
              addAssigneeIds: parseRefs(
                body.addAssigneeIds,
                "unknown_assignee",
              ),
              removeAssigneeIds: parseRefs(
                body.removeAssigneeIds,
                "unknown_assignee",
              ),
              labelIds: parseRefs(body.labelIds, "unknown_label"),
              addLabelIds: parseRefs(body.addLabelIds, "unknown_label"),
              removeLabelIds: parseRefs(body.removeLabelIds, "unknown_label"),
              occurrence: body.occurrence,
              ifUpdatedAt: body.ifUpdatedAt,
            },
            actor,
            tx,
            changes,
          ),
        // NOTE: `result` carries the `completionId` `updateTask` answered for a `statusId` PATCH
        // that rolled or closed a recurring task (round 36 review, finding 3, the PATCH sibling of
        // `/complete`'s own reauthorize below) -- `reauthorizedTask` rebuilds only the task itself
        // from the CURRENT viewer, so it is merged back in here rather than dropped.
        async (id, result) => ({
          ...(await reauthorizedTask(actor, id)),
          withoutAccess: result.withoutAccess ?? [],
          completionId: result.completionId,
          ...(result.rolled ? { rolled: result.rolled } : {}),
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Partial(
        t.Object({
          title: TITLE,
          statusId: Id,
          description: t.Nullable(DESCRIPTION),
          priority: t.Nullable(PRIORITY),
          startAt: t.Nullable(DATE_INPUT, {
            description: dateInputClearText(),
          }),
          dueAt: t.Nullable(DATE_INPUT, { description: dateInputClearText() }),
          timezone: TIMEZONE,
          assigneeIds: {
            ...ID_LIST,
            description: docText(
              "openapi.tasks.updateAssigneeIds",
              "Replaces all assignees. To change individual assignees, use `addAssigneeIds`, `removeAssigneeIds`, or both, and omit `assigneeIds`.",
            ),
          },
          addAssigneeIds: ID_LIST,
          removeAssigneeIds: ID_LIST,
          labelIds: {
            ...ID_LIST,
            description: docText(
              "openapi.tasks.updateLabelIds",
              "Replaces all labels. To change individual labels, use `addLabelIds`, `removeLabelIds`, or both, and omit `labelIds`.",
            ),
          },
          addLabelIds: ID_LIST,
          removeLabelIds: ID_LIST,
          occurrence: t.Nullable(t.String({ maxLength: 64 }), {
            description: docText(
              "openapi.tasks.updateOccurrence",
              "When moving a recurring task to DONE, send the occurrence's dueAt, or its startAt if it has no due date. If the occurrence has changed, the request returns the current task without advancing it again.",
            ),
          }),
          ifUpdatedAt: t.String({
            format: "date-time",
            maxLength: 64,
            description: docText(
              "openapi.tasks.updateIfUpdatedAt",
              "Send the task's last observed `updatedAt` as an ISO instant to update it only if that timestamp still matches to the millisecond. If it differs, the request returns 409 with `current` and writes nothing, even if the patch would leave the task unchanged.",
            ),
          }),
        }),
      ),
      detail: {
        ...doc(
          docText("openapi.tasks.updateATask.summary", "Update a task"),
          docText(
            "openapi.tasks.updateATask.description",
            "Updates only the supplied fields. Moving a task into or out of DONE completes or reopens it, including recurrence behavior. Changing `timezone` preserves the calendar date of a whole-day task.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.thePatchedTask",
              "Dates use ISO timestamps with the task's offset. Completing a recurring task can include `completionId`. If the task advanced, `rolled` contains `{ previousDueAt, nextDueAt }`. `withoutAccess` lists the people this change assigned or mentioned who cannot see the task, each as `{ id, handle, name, kind, as }`, with `assigned`, `mentioned` or both in `as`. They are not notified.",
            ),
            PatchedTaskSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        ...ruleRefused(),
        409: t.Object(
          {
            error: t.String(),
            code: t.Optional(mergedCode()),
            current: t.Optional(
              t.Unknown({
                description: docText(
                  "openapi.tasks.withIfupdatedatWhenTheTask",
                  "With `ifUpdatedAt`, when the task changed since: the task as it is now, in the shape this route answers.",
                ),
              }),
            ),
          },
          {
            description: docText(
              "openapi.tasks.conflictTheTaskChangedSince",
              "Conflict: the task changed since `ifUpdatedAt` (then with `current`), or the idempotency key is still running.",
            ),
          },
        ),
      },
    },
  )
  .delete(
    "/tasks/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        async (tx, id, changes) => {
          await deleteTask(id, actor, tx, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.tasks.deleteATask.summary", "Delete a task"),
          docText(
            "openapi.tasks.deleteATask.description",
            "Moves the task to the trash and removes it from all task lists.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.tasks.theTaskIsDeleted", "The task is deleted."),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  // NOTE: fazer-ai/projects#387. The trash: what this caller may see and restore, newest deletion
  // first; restoring and purging take the write scope, like deleting.
  .get(
    "/tasks/trash",
    async ({ requirePrincipal, query }) => {
      const principal = await requirePrincipal();
      const limit = query.limit ?? TASKS_DEFAULT_LIMIT;
      const offset = query.offset ?? 0;
      const page = await listTrash(viewerOf(principal), { limit, offset });
      return { ...page, limit, offset };
    },
    {
      requireScope: "read",
      query: t.Object({
        limit: t.Optional(
          t.Numeric({
            minimum: 1,
            maximum: TASKS_MAX_LIMIT,
            description: docText(
              "openapi.tasks.trashLimit",
              "Maximum number of results in the page. Defaults to 50 and accepts up to 200.",
            ),
            multipleOf: 1,
          }),
        ),
        offset: t.Optional(
          t.Numeric({
            minimum: 0,
            maximum: MAX_PAGINATION_OFFSET,
            multipleOf: 1,
          }),
        ),
      }),
      detail: {
        ...doc(
          docText("openapi.tasks.listTheTrash.summary", "List the trash"),
          docText(
            "openapi.tasks.listTheTrash.description",
            "Lists deleted tasks the caller can see under each project's privacy rules, including tasks from deleted projects. The most recently deleted tasks appear first.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.aPageOfTheTrash",
              "Returns `{ data, total, limit, offset }`. Each item includes `id`, `title`, `project`, `deletedAt`, `deletedBy` and `purgeAt`. The project includes `id`, `title`, `kind`, `deleted` and `archived`. `purgeAt` is the scheduled permanent deletion date, 30 days after deletion.",
            ),
            TrashPageSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/tasks/:id/description/checkbox",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          toggleTaskChecklistItem(id, body, actor, tx, changes),
        (id) => reauthorizedTask(actor, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: CHECKLIST_TOGGLE,
      detail: {
        ...doc(
          docText(
            "openapi.tasks.tickABoxOfTheDescription.summary",
            "Tick a box of the description",
          ),
          docText(
            "openapi.tasks.tickABoxOfTheDescription.description",
            "Toggles a checkbox in the task's Markdown description. Anyone who can edit the task can toggle its checkboxes, and the edit does not notify existing mentions again.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.tasks.theUpdatedTask", "The updated task."),
            TaskSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        ...ruleRefused(),
        409: t.Object(
          {
            error: t.String(),
            code: t.Optional(mergedCode()),
            current: t.Optional(
              t.Unknown({
                description: docText(
                  "openapi.tasks.whenTheItemChangedSince",
                  "When the item changed since: the task as it is now, in the shape this route answers.",
                ),
              }),
            ),
          },
          {
            description: docText(
              "openapi.tasks.conflictTheItemIsNo",
              "Conflict. If the checklist item no longer matches what the caller saw, the response includes `current` and the description stays as it is. A request with the same idempotency key still in progress can also return 409.",
            ),
          },
        ),
      },
    },
  )
  .post(
    "/tasks/:id/restore",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => taskPathId(principal.orgId, params.id),
        (tx, id, changes) => restoreTask(id, actor, tx, changes),
        (id) => reauthorizedTask(actor, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.tasks.restoreATaskFromTheTrash.summary",
            "Restore a task from the trash",
          ),
          docText(
            "openapi.tasks.restoreATaskFromTheTrash.description",
            "Restores the task and its related content. If its project is deleted or archived, the task goes to the project it was merged into if visible, or to the caller's personal project. A restored subtask rejoins its parent when the parent is restored.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.theRestoredTask",
              "Returns the task after restoration or as it is if it is already outside the trash. Review requests ended by deletion stay ended.",
            ),
            TaskSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/tasks/:id/purge",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        // NOTE: authorized before the ledger, as MCP's purge: a narrower key of the same agent
        // replaying an admin key's purge would otherwise get its cached success (Codex r3 on #431).
        async () => {
          const id = await idOfTrashedTask(principal.orgId, params.id);
          if (id === null) throw new TaskNotFoundError("task");
          await authorizeTrashedTask(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) => {
          await purgeTask(id, actor, tx, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.tasks.deleteATaskInTheTrash.summary",
            "Delete a task in the trash for good",
          ),
          docText(
            "openapi.tasks.deleteATaskInTheTrash.description",
            "Permanently deletes a task in the trash and its related data without waiting for the scheduled purge.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.tasks.theTaskIsGone", "The task is gone."),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/tasks/:id/complete",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          completeTask(
            id,
            { note: body?.note, occurrence: body?.occurrence },
            actor,
            tx,
            changes,
          ),
        async (id, result) => ({
          ...result,
          task: await reauthorizedTask(actor, id),
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Optional(
        t.Object({
          note: t.Optional(t.String({ maxLength: 5000 })),
          occurrence: t.Optional(
            t.Nullable(t.String({ maxLength: 64 }), {
              description: docText(
                "openapi.tasks.completeOccurrence",
                "Send the displayed dueAt, or startAt if there is no due date, to bind the request to that occurrence. Reuse that value when retrying so that, if the task has advanced, the request returns its current state without completing the next occurrence.",
              ),
            }),
          ),
        }),
      ),
      detail: {
        ...doc(
          docText("openapi.tasks.completeATask.summary", "Complete a task"),
          docText(
            "openapi.tasks.completeATask.description",
            "Completes a task. If the task recurs and has a next occurrence, it records the current occurrence as complete and advances the task while keeping it open. If the task is already done, it returns the task as it is.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.theCompletedTask",
              "Returns `{ task, rolled }`. `rolled` contains `{ previousDueAt, nextDueAt }` when the task advances and is null otherwise. For a recurring task, `completionId` identifies the completion recorded or found by this call and can be sent as `undoCompletionId` to `/reopen`.",
            ),
            t.Object({
              task: TaskSchema,
              rolled: RolledSchema,
              completionId: t.Optional(t.String()),
            }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/tasks/:id/reopen",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      // NOTE: An id past the shape/range `parseId` accepts can never be a real completion's id, so
      // it is turned into a value that can never match one (`-1n`) rather than dropped: dropping it
      // would silently fall back to "undo whatever is last", the exact guess-based behavior
      // `undoCompletionId` exists to remove (round 35 review, finding 2).
      const undoCompletionId =
        body?.undoCompletionId !== undefined
          ? (parseId(body.undoCompletionId) ?? -1n)
          : undefined;
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          reopenTask(id, actor, tx, changes, undoCompletionId),
        (id) => reauthorizedTask(actor, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Optional(
        t.Object({
          undoCompletionId: t.Optional({
            ...Id,
            description: docText(
              "openapi.tasks.reopenUndoCompletionId",
              "Pass the `completionId` returned by completion to undo that specific completion. If a later completion superseded it, the request returns 422.",
            ),
          }),
        }),
      ),
      detail: {
        ...doc(
          docText("openapi.tasks.reopenATask.summary", "Reopen a task"),
          docText(
            "openapi.tasks.reopenATask.description",
            "Returns a completed or canceled task to its default status. For an open recurring task, it reverses the last advance if the task still has the date set by that advance, restoring the previous dates and removing that completion.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.theReopenedTask",
              "Returns the reopened task. An already open task without a recurrence rule is returned unchanged.",
            ),
            TaskSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  // NOTE: fazer-ai/projects#1241 (docs/collaboration.md "Merging tasks"). A dry run writes nothing,
  // so it skips the idempotency ledger, and still needs the write scope: it answers what the merge
  // would do to two tasks the caller may change.
  .post(
    "/tasks/:id/merge",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      const pair = async () => {
        const id = await authorizedTask(actor, params.id);
        const intoId = await taskPathId(principal.orgId, body.intoId);
        await authorizeTasks(actor.viewer, [intoId]);
        return { id, intoId };
      };
      if (body.dryRun) {
        try {
          const { id, intoId } = await pair();
          return await previewMerge(id, intoId, actor);
        } catch (error) {
          const refusal = tasksRefusal(error);
          if (!refusal) throw error;
          set.status = refusal.status;
          return { ...refusal.extra, error: refusal.error } as {
            error: string;
          };
        }
      }
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        pair,
        (tx, { id, intoId }, changes) =>
          mergeTask(id, intoId, actor, tx, changes, {
            confirmAudience: body.confirmAudience,
          }),
        async ({ intoId }, result) => ({
          ...result,
          moved: await visibleSummary(actor.viewer, result.moved),
          task: await reauthorizedTask(actor, intoId),
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({
        intoId: Id,
        dryRun: t.Optional(
          t.Boolean({
            description: docText(
              "openapi.tasks.merge.dryRun",
              "When true, writes nothing and answers what the merge would move and end, whether it would show the task to more people, and the refusal it would get.",
            ),
          }),
        ),
        confirmAudience: t.Optional(
          t.String({
            maxLength: 64,
            description: docText(
              "openapi.tasks.merge.confirmAudience",
              "The dry run's `audienceKey`, sent once the person confirmed that the merge shows the task to people who cannot see it now. A merge that widens the audience is refused with 409 `audience_unconfirmed`, writing nothing, when it is missing or the readers changed since that dry run.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.tasks.mergeATask.summary",
            "Merge a task into another",
          ),
          docText(
            "openapi.tasks.mergeATask.description",
            "The task in the path is absorbed by `intoId`: its comments, files, subtasks, links and people move there, and its pending review, recurrence and relative reminders end. It becomes a redirect, out of every list, readable with `mergedInto` and closed to writes. Widening who sees it needs the owner of its project or an admin.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.theMergedTask",
              "The target task as it is now, with what moved and what ended; with `dryRun`, the preview.",
            ),
            TaskMergeSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        ...ruleRefused(),
        409: mergeConflict(),
      },
    },
  )
  .post(
    "/tasks/:id/unmerge",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          unmergeTask(id, actor, tx, changes, {
            intoNumber:
              body?.intoId === undefined
                ? undefined
                : (parseId(body.intoId)?.toString() ?? ""),
          }),
        async (id, result) => ({
          ...result,
          task: await reauthorizedTask(actor, id),
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Optional(
        t.Object({
          intoId: t.Optional(
            t.String({
              pattern: ID_PATTERN,
              description: docText(
                "openapi.tasks.unmerge.intoId",
                "The task the caller saw this one merged into. When given, the undo is refused (409 `undo_stale`) unless the task's last merge went there.",
              ),
            }),
          ),
        }),
      ),
      detail: {
        ...doc(
          docText("openapi.tasks.unmergeATask.summary", "Undo a task's merge"),
          docText(
            "openapi.tasks.unmergeATask.description",
            "Called on the merged task: what its merge moved goes back, and the target loses what the merge added only where it is still as the merge left it. What changed since stays and is named in `kept`. Widening who reads what was written on the target needs its project's owner or an admin.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.tasks.theUnmergedTask",
              "`{ task, kept }`: the task back on its own, and what the undo left on the target because it changed since the merge (`priority`, `dates`, `description`, `assignees`, `labels`, `subscribers`).",
            ),
            t.Object({
              task: TaskSchema,
              kept: t.Array(
                literalUnion([
                  "description",
                  "priority",
                  "dates",
                  "assignees",
                  "labels",
                  "subscribers",
                ]),
              ),
            }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 503), 409: mergeConflict() },
    },
  )
  .post(
    "/tasks/:id/move",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await authorizedTask(actor, params.id);
          const projectId = await projectRef(principal.orgId, body.projectId);
          if (projectId === null) throw new TaskNotFoundError("project");
          await authorizeDestination(actor.viewer, projectId);
          return { id, projectId };
        },
        (tx, { id, projectId }, changes) =>
          moveTask(id, projectId, actor, tx, changes),
        ({ id }) => reauthorizedTask(actor, id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({ projectId: Id }),
      detail: {
        ...doc(
          docText(
            "openapi.tasks.moveATaskToAnotherProject.summary",
            "Move a task to another project",
          ),
          docText(
            "openapi.tasks.moveATaskToAnotherProject.description",
            "Moves the task to the last position in the destination project. Existing references such as `#<number>` continue to work.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.tasks.theMovedTask", "The moved task."),
            TaskSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .get(
    "/projects/:id/tasks",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = await projectRef(principal.orgId, params.id);
      const page =
        id === null
          ? null
          : await listProjectTasks(viewerOf(principal), id, {
              done: query.done,
              limit: query.limit ?? TASKS_DEFAULT_LIMIT,
              offset: query.offset ?? 0,
            });
      if (!page) {
        set.status = 404;
        return {
          error: translate("errors.projectNotFound", "Project not found"),
        };
      }
      return page;
    },
    {
      requireScope: "read",
      params: IdParam,
      query: t.Object({
        done: t.Optional(t.BooleanString()),
        limit: t.Optional(
          t.Numeric({ minimum: 1, maximum: TASKS_MAX_LIMIT, multipleOf: 1 }),
        ),
        offset: t.Optional(
          t.Numeric({
            minimum: 0,
            maximum: MAX_PAGINATION_OFFSET,
            multipleOf: 1,
          }),
        ),
      }),
      detail: {
        ...fieldDescriptions({
          query: {
            done: docText(
              "openapi.tasks.listAProjectSTasks.done",
              "`false` lists the open tasks, `true` the closed ones (completed, or in a CANCELED status). Without it, both.",
            ),
            limit: docText(
              "openapi.common.limit",
              "Rows per page, {{default}} by default and at most {{max}}.",
              { default: TASKS_DEFAULT_LIMIT, max: TASKS_MAX_LIMIT },
            ),
          },
        }),
        ...doc(
          docText(
            "openapi.tasks.listAProjectSTasks.summary",
            "List a project's tasks",
          ),
          docText(
            "openapi.tasks.listAProjectSTasks.description",
            "Lists one project's tasks in manual order (`sortOrder`, then id), as `{ data, total, limit, offset }`. Deleted tasks never appear.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.tasks.aPageOfTasks", "A page of tasks."),
            offsetPageSchema(TaskSchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );
