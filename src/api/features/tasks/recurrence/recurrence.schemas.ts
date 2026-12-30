import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { RecurrenceMode } from "@/../generated/prisma/enums";
import {
  component,
  dateTime,
  extend,
  nullableDateTime,
  nullableString,
  offsetPageSchema,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

const plainDate = t.String({ format: "date" });

export const RecurrenceSchema = component(
  "Recurrence",
  t.Object({
    rrule: t.String(),
    shorthand: nullableString,
    dtstart: plainDate,
    timezone: t.String(),
    offsetDays: Type.Integer(),
    mode: literalUnion(Object.values(RecurrenceMode)),
    lastRolledAt: nullableDateTime,
  }),
);

export const RecurrenceWithNextSchema = extend(RecurrenceSchema, {
  next: t.Array(dateTime),
});

// NOTE: what a completion did to a recurring task's date, null when it closed the task.
export const RolledSchema = t.Nullable(
  t.Object({ previousDueAt: dateTime, nextDueAt: dateTime }),
);

export const CompletionsPageSchema = offsetPageSchema(
  t.Object({
    id: t.String(),
    occurrenceDueAt: dateTime,
    nextDueAt: nullableDateTime,
    completedAt: dateTime,
    completedBy: t.Nullable(
      t.Object({ id: t.String(), handle: t.String(), kind: t.String() }),
    ),
    via: t.String(),
    note: nullableString,
    review: t.Nullable(
      t.Object({
        approver: t.Object({
          id: t.String(),
          handle: t.String(),
          kind: t.String(),
        }),
        requestedBy: t.Object({
          id: t.String(),
          handle: t.String(),
          kind: t.String(),
        }),
      }),
    ),
  }),
);

export const RecurrencePreviewSchema = t.Object({
  next: t.Array(dateTime),
  timezone: t.String(),
  rrule: t.String(),
  offsetDays: Type.Integer(),
  mode: literalUnion(Object.values(RecurrenceMode)),
  dtstart: plainDate,
  shorthand: nullableString,
});
