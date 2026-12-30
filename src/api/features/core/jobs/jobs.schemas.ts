import { t } from "elysia";
import { JobStatus } from "@/../generated/prisma/enums";
import {
  component,
  count,
  dateTime,
  jsonObject,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const JobSchema = component(
  "Job",
  t.Object({
    id: t.String(),
    kind: t.String(),
    dedupeKey: t.String(),
    payload: jsonObject(),
    runAt: dateTime,
    status: literalUnion(Object.values(JobStatus)),
    attempts: count,
    maxAttempts: count,
    claimedAt: nullableDateTime,
    claimSeq: count,
    lastError: nullableString,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
);
