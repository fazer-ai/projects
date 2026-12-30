import { Elysia, t } from "elysia";
import { JobSchema } from "@/api/features/core/jobs/jobs.schemas";
import {
  JOB_STATUSES,
  JOBS_LIST_MAX_LIMIT,
  JobNotFoundError,
  JobNotRetryableError,
  type JobRow,
  listJobs,
  retryJob,
} from "@/api/features/core/jobs/jobs.service";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { offsetPageSchema } from "@/api/lib/response-schemas";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";

function serializeJob(job: JobRow) {
  return {
    id: job.id.toString(),
    kind: job.kind,
    dedupeKey: job.dedupeKey,
    payload: job.payload,
    runAt: job.runAt.toISOString(),
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    claimedAt: job.claimedAt?.toISOString() ?? null,
    claimSeq: job.claimSeq,
    lastError: job.lastError,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
  };
}

const notFound = () => ({
  error: translate("errors.jobNotFound", "Job not found"),
});

// NOTE: Operating the queue, not using it: nothing here schedules work (that is each feature's own
// service, inside its own transaction). The queue holds every organization's jobs, so both routes
// are the instance operator's (`requireOperator`, fazer-ai/projects#646), never an organization's
// `admin`; `bun jobs` is the same operation from the shell.
export const jobsController = new Elysia({
  prefix: "/v1/admin",
  tags: ["Admin"],
})
  .use(authPlugin)
  .guard({ requireOperator: true })
  .get(
    "/jobs",
    async ({ query }) => {
      const page = await listJobs({
        status: query.status,
        kind: query.kind,
        limit: query.limit,
        offset: query.offset,
      });
      return { ...page, data: page.data.map(serializeJob) };
    },
    {
      query: t.Object({
        status: t.Optional(literalUnion(JOB_STATUSES)),
        kind: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        limit: t.Optional(
          t.Numeric({
            minimum: 1,
            maximum: JOBS_LIST_MAX_LIMIT,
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
        ...sessionDoc(
          docText("openapi.jobs.listJobs.summary", "List jobs"),
          docText(
            "openapi.jobs.listJobs.description",
            "Lists jobs from newest to oldest. Requires the instance operator's admin web session.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.jobs.aPageOfJobs", "A page of jobs."),
            offsetPageSchema(JobSchema),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/jobs/:id/retry",
    async ({ params, set, headers, request, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const id = parseId(params.id);
      if (id === null) {
        set.status = 404;
        return notFound();
      }
      try {
        const result = await withRequestIdempotency({
          principalUserId: principal.user.id,
          orgId: principal.orgId,
          actorKeyId: principal.keyId,
          actorOAuthClientId: principal.oauthClientId ?? null,
          method: request.method,
          path: new URL(request.url).pathname,
          idempotencyKey: headers["idempotency-key"] ?? null,
          body: null,
          translate,
          // NOTE: fazer-ai/projects#648. The queue is the instance's: a job of any organization.
          instanceWide: true,
          run: async (tx) => {
            const job = await retryJob(
              id,
              {
                id: principal.user.id,
                via: principal.via,
                orgId: principal.orgId,
              },
              { client: tx },
            );
            return { status: 200, body: serializeJob(job) };
          },
        });
        set.status = result.status;
        if (result.replayed) set.headers["idempotent-replayed"] = "true";
        return result.body;
      } catch (error) {
        if (error instanceof JobNotFoundError) {
          set.status = 404;
          return notFound();
        }
        if (error instanceof JobNotRetryableError) {
          set.status = 409;
          return {
            error: translate(
              "errors.jobNotRetryable",
              "Only DEAD or FAILED jobs can be retried",
            ),
          };
        }
        throw error;
      }
    },
    {
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        ...sessionDoc(
          docText("openapi.jobs.retryAJob.summary", "Retry a job"),
          docText(
            "openapi.jobs.retryAJob.description",
            "Reschedules a DEAD or FAILED job to run as soon as possible and resets its attempt count. The activity feed records `job.retried`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.jobs.theJobBackInPending",
              "The job, back in PENDING.",
            ),
            JobSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 404, 409, 503),
    },
  );
