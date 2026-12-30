import { t } from "elysia";
import { OrgRole } from "@/../generated/prisma/enums";
import { count, nullableString } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const OrganizationStorageSchema = t.Object({
  usedBytes: count,
  allowedBytes: t.Nullable(count),
});

export const OrganizationUsageSchema = t.Object({
  plan: t.Nullable(literalUnion(["pro", "free"])),
  seats: t.Object({
    occupied: count,
    reserved: count,
    allowed: t.Nullable(count),
  }),
  storage: OrganizationStorageSchema,
  agents: t.Object({ highestPerPerson: count, allowedPerPerson: count }),
  requests: t.Object({
    perMinutePerPerson: t.Nullable(count),
    days: t.Array(
      t.Object({ day: t.String(), requests: count, refused: count }),
    ),
    people: t.Nullable(
      t.Array(
        t.Object({
          id: t.String(),
          handle: nullableString,
          name: nullableString,
          role: t.Nullable(literalUnion(Object.values(OrgRole))),
          requests: count,
          refused: count,
          refusedDays: count,
          days: t.Array(
            t.Object({ day: t.String(), requests: count, refused: count }),
          ),
        }),
      ),
    ),
  }),
});
