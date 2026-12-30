import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { ProjectKind, UserKind } from "@/../generated/prisma/enums";
import {
  component,
  count,
  listSchema,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const ProjectIconSchema = component(
  "ProjectIcon",
  t.Union([
    t.Object({ kind: t.Literal("color") }),
    t.Object({ kind: t.Literal("emoji"), emoji: t.String() }),
    t.Object({ kind: t.Literal("image"), url: t.String() }),
  ]),
);

const ProjectFields = {
  id: t.String(),
  title: t.String(),
  kind: literalUnion(Object.values(ProjectKind)),
  parentId: nullableString,
  color: nullableString,
  icon: ProjectIconSchema,
  isPrivate: t.Boolean(),
  access: literalUnion(["PUBLIC", "PRIVATE", "INHERIT", "RESTRICTED"]),
  visibility: literalUnion(["public", "members"]),
  parentVisibility: t.Nullable(literalUnion(["public", "members"])),
  accessFromId: nullableString,
  archivedAt: nullableDateTime,
  mergedIntoId: nullableString,
  merged: t.Boolean(),
  workflowId: t.String(),
  sortOrder: Type.Integer(),
  openCount: count,
  hasClosedTasks: t.Boolean(),
  memberIds: t.Array(t.String()),
  canManage: t.Boolean(),
};

export const ProjectSchema = component(
  "Project",
  t.Object({
    description: nullableString,
    ownerId: nullableString,
    path: t.Array(
      t.Object({
        id: t.String(),
        title: t.String(),
        color: nullableString,
        icon: ProjectIconSchema,
      }),
    ),
    inheritingBelow: count,
    children: t.Array(
      t.Object({
        archivedAt: nullableDateTime,
        openCount: count,
        id: t.String(),
        title: t.String(),
        color: nullableString,
        icon: ProjectIconSchema,
      }),
    ),
    ...ProjectFields,
  }),
);

export const ProjectAudienceSchema = t.Object({
  everyone: t.Boolean(),
  admins: t.Boolean(),
  people: t.Array(
    t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      kind: literalUnion(Object.values(UserKind)),
      sources: t.Array(
        t.Object({
          via: literalUnion([
            "owner",
            "member",
            "ancestorOwner",
            "ancestorMember",
          ]),
          projectId: nullableString,
          title: nullableString,
        }),
      ),
    }),
  ),
});

export const ProjectTreeSchema = listSchema(
  t.Object({ ...ProjectFields, subtreeOpenCount: count }),
);
