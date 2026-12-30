import { t } from "elysia";
import {
  DeletionSubject,
  DeletionVia,
  UserRole,
} from "@/../generated/prisma/enums";
import { PersonRefSchema } from "@/api/features/core/principals/principals.schemas";
import { pageSchema } from "@/api/lib/page-schema";
import {
  component,
  count,
  dateTime,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const AccountDeletionSchema = component(
  "AccountDeletion",
  t.Object({
    id: t.String(),
    requestedAt: dateTime,
    dueAt: dateTime,
    via: literalUnion(Object.values(DeletionVia)),
  }),
);

export const DeletionOrganizationSchema = component(
  "DeletionOrganization",
  t.Object({
    id: t.String(),
    slug: t.String(),
    name: t.String(),
    suspended: t.Boolean(),
  }),
);

export const OrganizationDeletionSchema = component(
  "OrganizationDeletion",
  t.Object({
    id: t.String(),
    requestedAt: dateTime,
    dueAt: dateTime,
    via: literalUnion(Object.values(DeletionVia)),
    requestedBy: t.Nullable(PersonRefSchema),
  }),
);

// NOTE: a person of the operator's history. An erased account keeps its id alone.
const DeletionPersonSchema = t.Union([
  PersonRefSchema,
  t.Object({ id: t.String(), handle: t.Null(), name: t.Null() }),
]);

export const AccountDeletionScheduledSchema = t.Object({
  deletion: AccountDeletionSchema,
  goesWith: t.Array(DeletionOrganizationSchema),
  hiddenGoesWith: count,
});

export const AccountDeletionStateSchema = t.Object({
  deletion: t.Nullable(AccountDeletionSchema),
  blockers: t.Array(DeletionOrganizationSchema),
  hiddenBlockers: count,
  goesWith: t.Array(DeletionOrganizationSchema),
  hiddenGoesWith: count,
  scheduleUrl: t.String(),
});

export const AccountDeletionCandidateSchema = t.Object({
  id: t.String(),
  handle: t.String(),
  name: nullableString,
  email: nullableString,
  role: literalUnion(Object.values(UserRole)),
  deletion: t.Nullable(AccountDeletionSchema),
  blockers: t.Array(DeletionOrganizationSchema),
  goesWith: t.Array(DeletionOrganizationSchema),
});

export const DeletionsPageSchema = pageSchema(
  "data",
  t.Object({
    id: t.String(),
    subject: literalUnion(Object.values(DeletionSubject)),
    orgId: nullableString,
    account: t.Nullable(DeletionPersonSchema),
    name: nullableString,
    slug: nullableString,
    requestedAs: t.Nullable(
      t.Object({ name: nullableString, slug: nullableString }),
    ),
    status: literalUnion(["executed", "canceled", "deleting", "scheduled"]),
    via: literalUnion(Object.values(DeletionVia)),
    requestedBy: t.Nullable(DeletionPersonSchema),
    operator: t.Nullable(DeletionPersonSchema),
    reason: nullableString,
    requestedAt: dateTime,
    dueAt: dateTime,
    canceledAt: nullableDateTime,
    canceledBy: t.Nullable(DeletionPersonSchema),
    canceledVia: t.Nullable(literalUnion(Object.values(DeletionVia))),
    executedAt: nullableDateTime,
    objectsPending: t.Boolean(),
    objectsBucketChanged: t.Nullable(
      t.Object({ stored: t.String(), current: t.String() }),
    ),
  }),
  { mailEnabled: t.Boolean() },
);
