import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { StatusCategory } from "@/../generated/prisma/enums";
import { component, count, nullableString } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const StatusSchema = component(
  "Status",
  t.Object({
    id: t.String(),
    workflowId: t.String(),
    name: t.String(),
    category: literalUnion(Object.values(StatusCategory)),
    color: nullableString,
    sortOrder: Type.Integer(),
    isDefault: t.Boolean(),
    externalId: nullableString,
  }),
);

export const WorkflowSchema = component(
  "Workflow",
  t.Object({
    id: t.String(),
    name: t.String(),
    isDefault: t.Boolean(),
    statuses: t.Array(StatusSchema),
    projectCount: count,
    projects: t.Array(t.Object({ id: t.String(), title: t.String() })),
    canEdit: t.Boolean(),
  }),
);

export const WorkflowChangeSchema = t.Object({
  projectId: t.String(),
  workflowId: t.String(),
  remap: t.Array(
    t.Object({
      from: t.Object({
        id: t.String(),
        name: t.String(),
        category: literalUnion(Object.values(StatusCategory)),
      }),
      to: t.Object({
        id: t.String(),
        name: t.String(),
        category: literalUnion(Object.values(StatusCategory)),
      }),
      tasks: count,
    }),
  ),
  applied: t.Boolean(),
});
