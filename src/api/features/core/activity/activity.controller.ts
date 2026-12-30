import { Elysia, t } from "elysia";
import { ActivitySchema } from "@/api/features/core/activity/activity.schemas";
import {
  CHANGES_DEFAULT_LIMIT,
  CHANGES_MAX_LIMIT,
  CHANGES_VISIBILITY_DELAY_MS,
  listChanges,
} from "@/api/features/core/activity/activity.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { ID_PATTERN, MAX_BIGINT_ID, parseCursor } from "@/shared/ids";

// NOTE: the shape of a page of the feed, published so a client reads `nextCursor` from the schema.
const CHANGES_PAGE = t.Object({
  data: t.Array(ActivitySchema, {
    description: docText(
      "openapi.activity.changesData",
      "The activities after `since` the caller can see, oldest first.",
    ),
  }),
  nextCursor: t.String({
    pattern: ID_PATTERN,
    description: docText(
      "openapi.activity.changesNextCursor",
      "The `since` of the next poll, sent even on an empty page. It is the last activity ID of a nonempty page. On an empty page it moves past the activities examined, or repeats `since` when nothing is new.",
    ),
  }),
});

// NOTE: The feed an agent polls instead of re-reading the world. It is deliberately one route with
// one ordering: ids ascending from a cursor the caller stores, so "what changed since I last
// looked" is answerable without keeping any per-client state on the server.
export const activityController = new Elysia({
  prefix: "/v1",
  tags: ["Activity"],
})
  .use(authPlugin)
  .get(
    "/changes",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      // NOTE: `since` is a cursor, not an offset. The schema validates the digits; the RANGE is
      // checked here, because 19 digits reach past the signed-bigint ceiling and Postgres would
      // answer that with an error the caller sees as a 500. `0` (the default) is the beginning of
      // the feed, and a cursor this server never issued is the caller's mistake: 422, not 404.
      const since = parseCursor(query.since ?? "0");
      if (since === null) {
        set.status = 422;
        return {
          error: translate(
            "errors.cursorOutOfRange",
            `since must be a cursor between 0 and ${MAX_BIGINT_ID}`,
          ),
        };
      }
      const page = await listChanges({
        since,
        limit: query.limit ?? CHANGES_DEFAULT_LIMIT,
        entityType: query.entityType,
        viewer: principal,
      });
      return page;
    },
    {
      requireScope: "read",
      query: t.Object({
        since: t.Optional(
          t.String({
            pattern: ID_PATTERN,
            description: docText(
              "openapi.activity.whatChangedSinceACursor.since",
              "The cursor to read from: the `nextCursor` of the previous answer, or `0`, the default, for the start of the feed. Activities with a larger ID are listed.",
            ),
          }),
        ),
        // NOTE: `multipleOf: 1` because `t.Numeric` admits `1.5`, and Prisma's `take` does not:
        // the request passed validation and died in the query as a 500.
        limit: t.Optional(
          t.Numeric({ minimum: 1, maximum: CHANGES_MAX_LIMIT, multipleOf: 1 }),
        ),
        entityType: t.Optional(
          t.Union([
            t.Literal("TASK"),
            t.Literal("PROJECT"),
            t.Literal("PAGE"),
            t.Literal("USER"),
            t.Literal("LABEL"),
            t.Literal("STATUS"),
            t.Literal("WORKFLOW"),
            t.Literal("JOB"),
            t.Literal("SAVED_VIEW"),
            t.Literal("LINK"),
          ]),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.activity.whatChangedSinceACursor.summary",
            "What changed since a cursor",
          ),
          docText(
            "openapi.activity.whatChangedSinceACursor.description",
            "Lists visible activity in ID order, oldest first. New activity is withheld for {{delayMs}} ms after it is written.",
            { delayMs: CHANGES_VISIBILITY_DELAY_MS },
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.activity.aPageOfActivities",
              "A page of activities.",
            ),
            CHANGES_PAGE,
          ),
        }),
      },
      response: {
        ...errors(401, 403, 422, 503),
        422: t.Object(
          { error: t.String() },
          {
            description: docText(
              "openapi.activity.whatChangedSinceACursor.response422",
              "Unprocessable. `since` is above {{max}}, the largest 64-bit integer, or a query field is invalid.",
              { max: MAX_BIGINT_ID.toString() },
            ),
          },
        ),
      },
    },
  );
