import { Type } from "@sinclair/typebox";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import { requireTaskToolId } from "@/api/features/mcp/tools/args";
import { defineTool, McpToolError } from "@/api/features/mcp/tools/define";
import { TaskIdArg } from "@/api/features/mcp/tools/tasks";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { DEFAULT_PREVIEW_COUNT } from "@/api/features/tasks/recurrence/engine";
import { RecurrenceRuleError } from "@/api/features/tasks/recurrence/recurrence.rules";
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
  actorOf,
  authorizeTasks,
  getTask,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { RECURRENCE_SPEC_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: A task's recurrence rule, its preview and its history, over `recurrence.controller.ts`'s
// service calls. For the two writes, `before` and `after` are the RULE (null when there is none):
// the task's own dates do not move when a rule is set or removed.

const taskNotFound = () => new TaskNotFoundError("task");

const SPEC_NOTE =
  "spec is a shorthand (daily, weekly, weekly:sex, monthly, monthly:10, monthly:-1, monthly-last, yearly, every:30d, every:2w) or a raw RRULE (FREQ=MONTHLY;BYDAY=-1TH); a trailing ! counts the next date from the completion (every:30d!, only on a plain interval). rrule takes a raw RRULE only. Send exactly one of the two. offsetDays moves every date of the series in the rule's own space.";

const RuleArgs = {
  spec: Type.Optional(
    Type.String({ minLength: 1, maxLength: RECURRENCE_SPEC_MAX_LENGTH }),
  ),
  rrule: Type.Optional(
    Type.String({ minLength: 1, maxLength: RECURRENCE_SPEC_MAX_LENGTH }),
  ),
  offsetDays: Type.Optional(
    Type.Integer({ minimum: -OFFSET_DAYS_LIMIT, maximum: OFFSET_DAYS_LIMIT }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("CALENDAR"), Type.Literal("FROM_COMPLETION")]),
  ),
  dtstart: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 32,
      description: "YYYY-MM-DD, the first date of the series.",
    }),
  ),
};

const CountArg = Type.Integer({
  minimum: 1,
  maximum: PREVIEW_MAX_COUNT,
  description: `How many dates (default ${DEFAULT_PREVIEW_COUNT}).`,
});

// NOTE: The `prepare` of both writes: the task reauthorized for the key asking now, and its rule as
// the write found it.
async function ruleOfTask(principal: Principal, raw: string | number) {
  const id = await requireTaskToolId(principal.orgId, raw, taskNotFound);
  const viewer = viewerOf(principal);
  await authorizeTasks(viewer, [id]);
  return { id, before: (await getTask(viewer, id))?.recurrence ?? null };
}

const TASK_RECURRENCE_SET = defineTool({
  name: "task_recurrence_set",
  description: `Set (or replace) a task's recurrence rule. ${SPEC_NOTE} dtstart anchors the series and defaults to the local date of the task's due date (its start date without one); timezone defaults to the task's. The task needs a date, and the rule a date ahead of it. The task's own dates do not move: completing it rolls it to the next date. Returns { before, after }: the previous rule (or null) and the new one with next, the dates of its next five rolls.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    ...RuleArgs,
    timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  }),
  prepare: (args, { principal }) => ruleOfTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => ({
    before: prepared.before,
    after: await setRecurrence(
      prepared.id,
      {
        spec: args.spec,
        rrule: args.rrule,
        offsetDays: args.offsetDays,
        mode: args.mode,
        dtstart: args.dtstart,
        timezone: args.timezone,
      },
      actorOf(principal),
      client,
      changes,
    ),
  }),
});

const TASK_RECURRENCE_REMOVE = defineTool({
  name: "task_recurrence_remove",
  description:
    "Remove a task's recurrence: it stops rolling and becomes a plain task; the history of its completions stays. Removing a rule that is not there changes nothing. Returns { before, after: null }, before being the rule it had (or null).",
  mode: "write",
  scope: "write",
  input: Type.Object({ taskId: TaskIdArg }),
  prepare: (args, { principal }) => ruleOfTask(principal, args.taskId),
  handler: async (_args, { principal, client, changes, prepared }) => {
    await removeRecurrence(prepared.id, actorOf(principal), client, changes);
    return { before: prepared.before, after: null };
  },
});

const TASK_RECURRENCE_PREVIEW = defineTool({
  name: "task_recurrence_preview",
  description: `The dates a rule gives, changing nothing. With taskId: that task's rule and the dates of its next count rolls, in the task's zone (a task without a rule is not_found). Without it: a rule that belongs to no task yet, to check a spec before setting it. ${SPEC_NOTE} Its series starts at dtstart (default today) and is read in tz (default yours). Returns the rule (rrule, shorthand, dtstart, timezone, offsetDays, mode) and next, the dates.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    taskId: Type.Optional(TaskIdArg),
    ...RuleArgs,
    tz: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        description: "IANA timezone of the rule; defaults to yours.",
      }),
    ),
    timezone: Type.Optional(
      Type.String({ minLength: 1, maxLength: 64, description: "Same as tz." }),
    ),
    count: Type.Optional(CountArg),
  }),
  handler: async (args, { principal }) => {
    const count = args.count ?? DEFAULT_PREVIEW_COUNT;
    if (args.taskId !== undefined) {
      const given = (
        [
          "spec",
          "rrule",
          "offsetDays",
          "mode",
          "dtstart",
          "tz",
          "timezone",
        ] as const
      ).filter((name) => args[name] !== undefined);
      if (given.length > 0) {
        throw new McpToolError(
          "invalid_arguments",
          `${translate(
            "errors.mcpPreviewTaskAndRule",
            "taskId previews the task's own rule; send either taskId or a rule, not both",
          )}: ${given.join(", ")}`,
        );
      }
      return previewTaskRecurrence(
        viewerOf(principal),
        await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
        count,
      );
    }
    if (
      args.tz !== undefined &&
      args.timezone !== undefined &&
      args.tz !== args.timezone
    ) {
      throw new RecurrenceRuleError("timezone_conflict");
    }
    return previewSpec(
      {
        spec: args.spec,
        rrule: args.rrule,
        offsetDays: args.offsetDays,
        mode: args.mode,
        dtstart: args.dtstart,
        timezone: args.tz ?? args.timezone,
        count,
      },
      principal.user.timezone,
    );
  },
});

const TASK_COMPLETIONS = defineTool({
  name: "task_completions",
  description: `The history of a recurring task, one row per completed occurrence, newest first: occurrenceDueAt (the date the occurrence had), nextDueAt (where the roll took the task, null when the series ended), completedAt, completedBy, via and note. { data, total, limit, offset }; limit defaults to ${COMPLETIONS_DEFAULT_LIMIT}. The history outlives the rule.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    taskId: TaskIdArg,
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: COMPLETIONS_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async (args, { principal }) =>
    listCompletions(
      viewerOf(principal),
      await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
      {
        limit: args.limit ?? COMPLETIONS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      },
    ),
});

export const RECURRENCE_TOOLS = [
  TASK_RECURRENCE_SET,
  TASK_RECURRENCE_REMOVE,
  TASK_RECURRENCE_PREVIEW,
  TASK_COMPLETIONS,
];
