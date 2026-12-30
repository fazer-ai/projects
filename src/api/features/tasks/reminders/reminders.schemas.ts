import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { ReminderAnchor, ReminderKind } from "@/../generated/prisma/enums";
import { PersonRefSchema } from "@/api/features/core/principals/principals.schemas";
import {
  component,
  dateTime,
  nullableDateTime,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const ReminderSchema = component(
  "Reminder",
  t.Object({
    id: t.String(),
    taskId: t.String(),
    user: PersonRefSchema,
    kind: literalUnion(Object.values(ReminderKind)),
    remindAt: nullableDateTime,
    relativeTo: t.Nullable(literalUnion(Object.values(ReminderAnchor))),
    relativeSeconds: t.Nullable(Type.Integer()),
    nextFireAt: nullableDateTime,
    notFiringBecause: t.Nullable(
      literalUnion(["closed", "no_date", "past", "already_fired"]),
    ),
    createdById: t.String(),
    createdAt: dateTime,
  }),
);
