import { Elysia, t } from "elysia";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { ReminderSchema } from "@/api/features/tasks/reminders/reminders.schemas";
import {
  addReminder,
  listReminders,
  removeReminder,
  updateReminder,
} from "@/api/features/tasks/reminders/reminders.service";
import {
  Id,
  IdParam,
  taskPathId,
  taskRef,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import {
  actorOf,
  authorizeTasks,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import { clock } from "@/api/lib/clock";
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
import { listSchema, SuccessSchema } from "@/api/lib/response-schemas";
import { parseId } from "@/shared/ids";

const now = () => new Date(clock.now().epochMilliseconds);

const CREATE_REMINDER_BODY = t.Object(
  {
    remindAt: t.Optional(
      t.String({
        maxLength: 40,
        description: docText(
          "openapi.reminders.createReminderAt",
          "For a one-time reminder, send a future ISO instant with its offset. For a relative reminder, send `relativeTo` and `relativeSeconds` instead.",
        ),
      }),
    ),
    relativeTo: t.Optional(t.Union([t.Literal("DUE"), t.Literal("START")])),
    relativeSeconds: t.Optional(t.Integer()),
    userId: t.Optional({
      ...Id,
      description: docText(
        "openapi.reminders.createReminderRecipient",
        "Active person who receives the reminder and can view the task. Defaults to the caller, or the caller's owner if the caller is an agent.",
      ),
    }),
  },
  { additionalProperties: false },
);

const UPDATE_REMINDER_BODY = t.Object(
  {
    remindAt: t.Optional(
      t.String({
        maxLength: 40,
        description: docText(
          "openapi.reminders.updateReminderAt",
          "A future instant that switches the reminder to a one-time schedule and clears its relative settings.",
        ),
      }),
    ),
    relativeTo: t.Optional(t.Union([t.Literal("DUE"), t.Literal("START")])),
    relativeSeconds: t.Optional(t.Integer()),
    userId: t.Optional(Id),
  },
  { additionalProperties: false },
);

// NOTE: fazer-ai/projects#738. A rule a write breaks names itself in `code`, so a screen can word
// each one where it belongs.
const REMINDER_RULE_REFUSAL = t.Object(
  {
    error: t.String(),
    code: t.Optional(
      t.Union(
        [
          t.Literal("reminder_shape"),
          t.Literal("reminder_in_past"),
          t.Literal("reminder_offset"),
          t.Literal("reminder_recipient"),
          t.Literal("reminder_not_a_member"),
          t.Literal("reminder_limit"),
        ],
        {
          description: docText(
            "openapi.reminders.theReminderRuleTheBody",
            "The reminder rule the body breaks.",
          ),
        },
      ),
    ),
  },
  {
    description: docText(
      "openapi.reminders.aReminderRuleRefusedThe",
      "A reminder rule refused the body (`code` names it), or the body failed the schema.",
    ),
  },
);

export const remindersController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/tasks/:id/reminders",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = await taskRef(principal.orgId, params.id);
      const reminders =
        id === null
          ? null
          : await listReminders(viewerOf(principal), id, now());
      if (!reminders) {
        set.status = 404;
        return { error: translate("errors.taskNotFound", "Task not found") };
      }
      return { data: reminders };
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.reminders.listATaskSReminders.summary",
            "List a task's reminders",
          ),
          docText(
            "openapi.reminders.listATaskSReminders.description",
            "Lists the task's reminders, oldest first, including the next scheduled time for reminders that will fire.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.reminders.theTaskSReminders",
              "Returns `{ data }` with the task's reminders, each with `{ id, taskId, user, kind, remindAt, relativeTo, relativeSeconds, nextFireAt, notFiringBecause, createdById, createdAt }`. `ABSOLUTE` fires once at `remindAt`. `RELATIVE` uses the due (`DUE`) or start (`START`) date plus `relativeSeconds`, with negative offsets firing before that date. `nextFireAt` is the next scheduled instant or `null` when there is no scheduled firing. `notFiringBecause` then says why: `closed` (the task is closed), `no_date` (the task lacks the date), `past` (the time has passed) or `already_fired` (the time is ahead, but the reminder already fired for this date). It is `null` when the reminder will fire.",
            ),
            listSchema(ReminderSchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/tasks/:id/reminders",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        async () => {
          const id = await taskPathId(principal.orgId, params.id);
          await authorizeTasks(actor.viewer, [id]);
          return id;
        },
        (tx, id, changes) =>
          addReminder(
            id,
            {
              remindAt: body.remindAt,
              relativeTo: body.relativeTo,
              relativeSeconds: body.relativeSeconds,
              userId:
                body.userId === undefined
                  ? undefined
                  : (parseId(body.userId) ?? -1n),
            },
            actor,
            tx,
            now(),
            changes,
          ),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: CREATE_REMINDER_BODY,
      detail: {
        ...doc(
          docText(
            "openapi.reminders.addAReminderToATask.summary",
            "Add a reminder to a task",
          ),
          docText(
            "openapi.reminders.addAReminderToATask.description",
            "Schedules a one-time reminder or a reminder tied to the task's start or due date. A relative reminder can fire once per occurrence of a recurring task.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.reminders.theReminder",
              "Returns the created reminder. `nextFireAt` is the next scheduled instant or `null` if the reminder will not fire for the current occurrence, and `notFiringBecause` says why, as in the list.",
            ),
            ReminderSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...taskWriteErrors(401, 403, 404, 503),
        422: REMINDER_RULE_REFUSAL,
      },
    },
  )
  .patch(
    "/tasks/:id/reminders/:reminderId",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await taskPathId(principal.orgId, params.id);
          const reminderId = parseId(params.reminderId);
          if (reminderId === null) throw new TaskNotFoundError("task");
          await authorizeTasks(actor.viewer, [id]);
          return { id, reminderId };
        },
        (tx, { id, reminderId }, changes) =>
          updateReminder(
            id,
            reminderId,
            {
              remindAt: body.remindAt,
              relativeTo: body.relativeTo,
              relativeSeconds: body.relativeSeconds,
              userId:
                body.userId === undefined
                  ? undefined
                  : (parseId(body.userId) ?? -1n),
            },
            actor,
            tx,
            now(),
            changes,
          ),
      );
    },
    {
      requireScope: "write",
      params: t.Object({ id: Id, reminderId: Id }),
      body: UPDATE_REMINDER_BODY,
      detail: {
        ...fieldDescriptions({
          body: {
            relativeTo: docText(
              "openapi.reminders.updateReminderRelativeTo",
              "The date used as the reference for a relative reminder. To switch a one-time reminder to a relative schedule, supply both `relativeTo` and `relativeSeconds`. For an existing relative reminder, either can be changed independently.",
            ),
          },
        }),
        ...doc(
          docText(
            "openapi.reminders.changeAReminder.summary",
            "Change a reminder",
          ),
          docText(
            "openapi.reminders.changeAReminder.description",
            "Updates or reschedules an existing reminder. Rescheduling replaces its previous schedule and skips occurrences that already fired. Anyone who can remove the reminder can update it.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.reminders.theReminderAfterTheChange",
              "Returns the updated reminder with the same `id`. `nextFireAt` is the next scheduled instant or `null` if the reminder will not fire for the current occurrence, and `notFiringBecause` says why, as in the list.",
            ),
            ReminderSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...taskWriteErrors(401, 403, 404, 503),
        422: REMINDER_RULE_REFUSAL,
      },
    },
  )
  .delete(
    "/tasks/:id/reminders/:reminderId",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await taskPathId(principal.orgId, params.id);
          const reminderId = parseId(params.reminderId);
          if (reminderId === null) throw new TaskNotFoundError("task");
          await authorizeTasks(actor.viewer, [id]);
          return { id, reminderId };
        },
        async (tx, { id, reminderId }, changes) => {
          await removeReminder(id, reminderId, actor, tx, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: t.Object({ id: Id, reminderId: Id }),
      detail: {
        ...doc(
          docText(
            "openapi.reminders.removeAReminder.summary",
            "Remove a reminder",
          ),
          docText(
            "openapi.reminders.removeAReminder.description",
            "Removes the reminder and cancels any delivery still scheduled for it.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.reminders.theReminderIsGone",
              "The reminder is gone.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  );
