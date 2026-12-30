import { Elysia } from "elysia";
import {
  PEOPLE_QUERY,
  serializePeoplePage,
} from "@/api/features/core/principals/principals.http";
import { PeoplePageSchema } from "@/api/features/core/principals/principals.schemas";
import { searchPeople } from "@/api/features/core/principals/principals.service";
import { approverCandidatesWhere } from "@/api/features/tasks/reviews/approvers.service";
import { IdParam } from "@/api/features/tasks/tasks/tasks.http";
import { actorOf } from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import { idOfNumber } from "@/api/lib/entity-numbers";
import { translate } from "@/api/lib/i18n";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";

// NOTE: Who can be asked to review a task (fazer-ai/projects#273), the list the panel's approver
// picker offers. Its own module so the review request's routes stay as they are.
export const reviewApproversController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/tasks/:id/review/approvers",
    async ({ requirePrincipal, params, query, set }) => {
      const actor = actorOf(await requirePrincipal());
      const id = await idOfNumber("task", actor.viewer.orgId, params.id);
      const among =
        id === null ? null : await approverCandidatesWhere(actor.viewer, id);
      if (!among) {
        set.status = 404;
        return { error: translate("errors.taskNotFound", "Task not found") };
      }
      return serializePeoplePage(
        await searchPeople({
          orgId: actor.viewer.orgId,
          q: query.q,
          kind: query.kind,
          limit: query.limit,
          offset: query.offset,
          among,
        }),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      query: PEOPLE_QUERY,
      detail: {
        ...doc(
          docText(
            "openapi.reviews.whoCanReviewATask.summary",
            "Who can review a task",
          ),
          docText(
            "openapi.reviews.whoCanReviewATask.description",
            "Lists the active people and agents eligible to approve the task, using the same search and pagination as `GET /people`. Eligibility requires access to the task, through the owner for agents, and excludes the caller and the caller's agents.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.reviews.aPageOfPeople", "A page of people."),
            PeoplePageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );
