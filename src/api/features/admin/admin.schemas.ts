import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { pageSchema } from "@/api/lib/page-schema";

// NOTE: fazer-ai/projects#997. What the instance operator's lists of people and organizations answer,
// published as their 200 (doc-only, see `successResponses` in src/api/lib/openapi.ts), and checked
// against real answers by integration-tests/offset-pagination.test.ts so the two cannot drift apart.
const date = t.String({ format: "date-time" });
const nullableDate = t.Nullable(date);

export const AdminUserSchema = t.Object({
  id: t.String(),
  email: t.Nullable(t.String()),
  name: t.Nullable(t.String()),
  role: t.Union([t.Literal("USER"), t.Literal("ADMIN")]),
  createdAt: date,
  lastLoginAt: nullableDate,
  deactivatedAt: nullableDate,
  // NOTE: fazer-ai/projects#1032. Waiting for an administrator's verification (docs/auth.md, "Account verification").
  pending: t.Boolean(),
  avatarUrl: t.Nullable(t.String()),
  // NOTE: fazer-ai/projects#859. How many organizations the person may own, when the operator set it.
  organizationLimit: t.Nullable(Type.Integer()),
});

export const AdminOrganizationSchema = t.Object({
  id: t.String(),
  slug: t.String(),
  name: t.String(),
  createdAt: date,
  // NOTE: TypeBox's own integer: Elysia's `t.Integer` would publish it as a string too.
  members: Type.Integer({ minimum: 0 }),
  suspension: t.Nullable(
    t.Object({
      at: date,
      reason: t.Nullable(t.String()),
      by: t.Nullable(
        t.Object({
          id: t.String(),
          name: t.Nullable(t.String()),
          email: t.Nullable(t.String()),
        }),
      ),
    }),
  ),
});

export const AdminUsersPageSchema = pageSchema("users", AdminUserSchema);
export const AdminOrganizationsPageSchema = pageSchema(
  "organizations",
  AdminOrganizationSchema,
);
