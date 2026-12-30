import { Elysia, t } from "elysia";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { DEFAULT_PREVIEW_COUNT } from "@/api/features/tasks/recurrence/engine";
import { RecurrenceRuleError } from "@/api/features/tasks/recurrence/recurrence.rules";
import {
  CompletionsPageSchema,
  RecurrencePreviewSchema,
  RecurrenceWithNextSchema,
} from "@/api/features/tasks/recurrence/recurrence.schemas";
import {
  COMPLETIONS_DEFAULT_LIMIT,
  COMPLETIONS_MAX_LIMIT,
  listCompletions,
  OFFSET_DAYS_LIMIT,
  PREVIEW_MAX_COUNT,
  previewSpec,
  previewTaskRecurrence,
  removeRecurrence,
  setRecurrence,
} from "@/api/features/tasks/recurrence/recurrence.service";
import {
  IdParam,
  ruleRefused,
  taskPathId,
  tasksRefusal,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import {
  actorOf,
  authorizeTasks,
} from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { SuccessSchema } from "@/api/lib/response-schemas";
import { RECURRENCE_SPEC_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: what a rule's fields mean, shared by setting a task's rule and previewing one.
function offsetDaysText() {
  return docText(
    "openapi.recurrence.offsetDays",
    "Moves every date of the series by this many days, in the rule's own calendar: `FREQ=MONTHLY;BYDAY=-1TH` with `-2` is the Tuesday before the last Thursday.",
  );
}

const SPEC = t.String({
  minLength: 1,
  maxLength: RECURRENCE_SPEC_MAX_LENGTH,
});
const OFFSET_DAYS = t.Integer({
  minimum: -OFFSET_DAYS_LIMIT,
  maximum: OFFSET_DAYS_LIMIT,
});
const MODE = t.Union([t.Literal("CALENDAR"), t.Literal("FROM_COMPLETION")]);
const DTSTART = t.String({ minLength: 1, maxLength: 32 });
const TIMEZONE = t.String({ minLength: 1, maxLength: 64 });
const COUNT = t.Numeric({
  minimum: 1,
  maximum: PREVIEW_MAX_COUNT,
  multipleOf: 1,
});

// NOTE: Errors of the read routes, which do not go through `taskWrite`: the same refusals, 404 for a
// task the caller cannot see and 422 for a rule that does not parse.
async function refusing<T>(
  set: { status?: number | string },
  run: () => Promise<T>,
): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    const refusal = tasksRefusal(error);
    if (!refusal) throw error;
    set.status = refusal.status;
    return { ...refusal.extra, error: refusal.error } as { error: string };
  }
}

// NOTE: A task's recurrence rule, its preview and its history. Visibility is the task's, which is its
// project's: a task the caller cannot see is a 404 on every route.
export const recurrenceController = new Elysia({
  prefix: "/v1",
  tags: ["Recurrence"],
})
  .use(authPlugin)
  .put(
    "/tasks/:id/recurrence",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await taskPathId(principal.orgId, params.id);
          await authorizeTasks(actor.viewer, [id]);
          return id;
        },
        (tx, id, changes) =>
          setRecurrence(
            id,
            {
              spec: body.spec,
              rrule: body.rrule,
              offsetDays: body.offsetDays,
              mode: body.mode,
              dtstart: body.dtstart,
              timezone: body.timezone,
            },
            actor,
            tx,
            changes,
          ),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({
        spec: t.Optional({
          ...SPEC,
          description: docText(
            "openapi.recurrence.setATaskSRecurrence.spec",
            "Send exactly one of `spec` and `rrule`. `spec` accepts a raw RRULE or shorthand such as `daily`, `weekly:sex`, `monthly-last` or `every:30d`. A trailing `!` on a plain interval, as in `every:30d!`, counts the next date from completion.",
          ),
        }),
        rrule: t.Optional(SPEC),
        offsetDays: t.Optional({
          ...OFFSET_DAYS,
          description: offsetDaysText(),
        }),
        mode: t.Optional(MODE),
        dtstart: t.Optional({
          ...DTSTART,
          description: docText(
            "openapi.recurrence.setATaskSRecurrence.dtstart",
            "Anchors the series in `YYYY-MM-DD` format. Defaults to the local date of the task's due date, or its start date if it has no due date.",
          ),
        }),
        timezone: t.Optional({
          ...TIMEZONE,
          description: docText(
            "openapi.recurrence.setATaskSRecurrence.timezone",
            "The rule's IANA zone. Defaults to the task's.",
          ),
        }),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.recurrence.setATaskSRecurrence.summary",
            "Set a task's recurrence",
          ),
          docText(
            "openapi.recurrence.setATaskSRecurrence.description",
            "Replaces the recurrence rule for a dated task and leaves its current dates in place. Completing the task advances it to the next date in the series. Editing the task dates later leaves the rule in place.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.recurrence.setATaskSRecurrence.response",
              "Returns the recurrence rule and `next`, up to five future dates calculated as if each occurrence were completed on its scheduled date.",
            ),
            RecurrenceWithNextSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/tasks/:id/recurrence",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await taskPathId(principal.orgId, params.id);
          await authorizeTasks(actor.viewer, [id]);
          return id;
        },
        async (tx, id, changes) => {
          await removeRecurrence(id, actor, tx, changes);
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
            "openapi.recurrence.removeATaskSRecurrence.summary",
            "Remove a task's recurrence",
          ),
          docText(
            "openapi.recurrence.removeATaskSRecurrence.description",
            "Removes the task's recurrence so it stops rolling forward. Its completion history is preserved.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.recurrence.theRuleIsRemoved",
              "The rule is removed.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .get(
    "/tasks/:id/recurrence/preview",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return refusing(set, async () =>
        previewTaskRecurrence(
          viewerOf(principal),
          await taskPathId(principal.orgId, params.id),
          query.count ?? DEFAULT_PREVIEW_COUNT,
        ),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      query: t.Object({ count: t.Optional(COUNT) }),
      detail: {
        ...doc(
          docText(
            "openapi.recurrence.previewATaskSRecurrence.summary",
            "Preview a task's recurrence",
          ),
          docText(
            "openapi.recurrence.previewATaskSRecurrence.description",
            "The task's rule and `next`: the dates of its next `count` rolls (5 by default, {{previewMaxCount}} at most) if each occurrence is completed on its own date, in the task's zone. An overdue task starts from the future, like the roll does. A task without a rule is a 404.",
            { previewMaxCount: PREVIEW_MAX_COUNT },
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.recurrence.theRuleAndItsNext",
              "The rule and its next dates.",
            ),
            RecurrenceWithNextSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/recurrence/preview",
    async ({ requirePrincipal, body, set }) => {
      const principal = await requirePrincipal();
      return refusing(set, async () => {
        if (
          body.tz !== undefined &&
          body.timezone !== undefined &&
          body.tz !== body.timezone
        ) {
          throw new RecurrenceRuleError("timezone_conflict");
        }
        return previewSpec(
          {
            spec: body.spec,
            rrule: body.rrule,
            offsetDays: body.offsetDays,
            mode: body.mode,
            dtstart: body.dtstart,
            timezone: body.tz ?? body.timezone,
            count: body.count ?? DEFAULT_PREVIEW_COUNT,
          },
          principal.user.timezone,
        );
      });
    },
    {
      requireScope: "read",
      body: t.Object({
        spec: t.Optional({
          ...SPEC,
          description: docText(
            "openapi.recurrence.previewARecurrenceSpec.spec",
            "Send exactly one of `spec` and `rrule`. `spec` accepts shorthand or a raw RRULE. For a plain interval, a trailing `!` calculates the next date from completion, as in `every:30d!`.",
          ),
        }),
        rrule: t.Optional(SPEC),
        offsetDays: t.Optional({
          ...OFFSET_DAYS,
          description: offsetDaysText(),
        }),
        mode: t.Optional(MODE),
        dtstart: t.Optional({
          ...DTSTART,
          description: docText(
            "openapi.recurrence.previewARecurrenceSpec.dtstart",
            "The first day of the preview, `YYYY-MM-DD`, included. Defaults to today in the rule's zone.",
          ),
        }),
        tz: t.Optional({
          ...TIMEZONE,
          description: docText(
            "openapi.recurrence.previewARecurrenceSpec.tz",
            "The rule's IANA zone, under either name. Defaults to the caller's, and `tz` and `timezone` sent together must agree.",
          ),
        }),
        timezone: t.Optional({
          ...TIMEZONE,
          description: docText(
            "openapi.recurrence.previewARecurrenceSpec.tz",
            "The rule's IANA zone, under either name. Defaults to the caller's, and `tz` and `timezone` sent together must agree.",
          ),
        }),
        count: t.Optional(
          t.Integer({ minimum: 1, maximum: PREVIEW_MAX_COUNT }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.recurrence.previewARecurrenceSpec.summary",
            "Preview a recurrence spec",
          ),
          docText(
            "openapi.recurrence.previewARecurrenceSpec.description",
            "Previews how a recurrence rule would be stored and which dates it would produce, without saving it or changing a task.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.recurrence.theRuleAndItsDates",
              "Returns the normalized rule, including `rrule`, `shorthand` and `mode`, plus `next` with up to `count` dates at 12:00 in the rule’s timezone, starting at `dtstart` inclusive. The default count is 5 and the maximum is 366.",
            ),
            RecurrencePreviewSchema,
          ),
        }),
      },
      response: { ...errors(401, 403, 422, 503), ...ruleRefused() },
    },
  )
  .get(
    "/tasks/:id/completions",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return refusing(set, async () =>
        listCompletions(
          viewerOf(principal),
          await taskPathId(principal.orgId, params.id),
          {
            limit: query.limit ?? COMPLETIONS_DEFAULT_LIMIT,
            offset: query.offset ?? 0,
          },
        ),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      query: t.Object({
        limit: t.Optional(
          t.Numeric({
            minimum: 1,
            maximum: COMPLETIONS_MAX_LIMIT,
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
            "openapi.recurrence.listATaskSCompletions.summary",
            "List a task's completions",
          ),
          docText(
            "openapi.recurrence.listATaskSCompletions.description",
            "Lists completed occurrences of the task, newest first. The history remains available after the recurrence rule is removed.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.recurrence.aPageOfCompletions",
              "Returns `{ data, total, limit, offset }`. Each entry includes `occurrenceDueAt`, the due date when the occurrence was completed, and `nextDueAt`, the rolled due date or `null` if the series ended. It also includes `completedAt`, `completedBy`, `via` and `note`.",
            ),
            CompletionsPageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );
