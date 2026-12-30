import { type Context, Elysia, t } from "elysia";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { REFUSAL_CODES } from "@/api/features/tasks/tasks/refusal-codes";
import { IdParam } from "@/api/features/tasks/tasks/tasks.http";
import { SavedViewSchema } from "@/api/features/tasks/views/saved-views.schemas";
import {
  authorizeSavedViewWrite,
  createSavedView,
  deleteSavedView,
  getSavedView,
  listSavedViews,
  SavedViewConflictError,
  SavedViewForbiddenError,
  SavedViewIncompleteError,
  SavedViewNotFoundError,
  SavedViewOperandError,
  SavedViewRuleError,
  SLUG_MAX_LENGTH,
  SLUG_PATTERN,
  savedViewTasks,
  updateSavedView,
} from "@/api/features/tasks/views/saved-views.service";
import {
  answer,
  FilterBody,
  LimitQuery,
  OffsetQuery,
  page,
  SortBody,
  searchErrors,
  searchRefusal,
  TimezoneQuery,
} from "@/api/features/tasks/views/views.http";
import { TaskSearchPageSchema } from "@/api/features/tasks/views/views.schemas";
import {
  readFilter,
  readSort,
  searchContext,
} from "@/api/features/tasks/views/views.service";
import type { Principal } from "@/api/lib/auth";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { listSchema, SuccessSchema } from "@/api/lib/response-schemas";
import type { TransactionClient } from "@/api/lib/tx";
import { parseId } from "@/shared/ids";
import { SAVED_VIEW_NAME_MAX_LENGTH } from "@/shared/text-limits";

const NAME = t.String({
  minLength: 1,
  maxLength: SAVED_VIEW_NAME_MAX_LENGTH,
});
const SLUG = t.String({ pattern: SLUG_PATTERN, maxLength: SLUG_MAX_LENGTH });
const GROUP_BY = t.Nullable(
  t.Union([
    t.Literal("status"),
    t.Literal("assignee"),
    t.Literal("priority"),
    t.Literal("label"),
    t.Literal("subproject"),
  ]),
);
const LAYOUT = t.Union([
  t.Literal("list"),
  t.Literal("kanban"),
  t.Literal("gantt"),
]);
const EXTERNAL_ID = t.Nullable(t.String({ minLength: 1, maxLength: 255 }));

function viewPathId(raw: string): bigint {
  const id = parseId(raw);
  if (id === null) throw new SavedViewNotFoundError();
  return id;
}

// NOTE: Also how the MCP tools read these errors (`mcp.tools.ts`), so both transports say the same.
export function savedViewRefusal(
  error: unknown,
): { status: number; body: { error: string; code?: string } } | null {
  const search = searchRefusal(error);
  if (search) return search;
  if (error instanceof SavedViewNotFoundError) {
    return {
      status: 404,
      body: {
        error: translate("errors.savedViewNotFound", "Saved view not found"),
      },
    };
  }
  if (error instanceof SavedViewForbiddenError) {
    return {
      status: 403,
      body: {
        error: translate(
          "errors.savedViewShared",
          "A shared view is created, changed and deleted only with the admin scope",
        ),
      },
    };
  }
  if (error instanceof SavedViewConflictError) {
    return {
      status: 409,
      body: {
        error:
          error.which === "slug"
            ? translate(
                "errors.savedViewSlugTaken",
                "You already have a view with this slug",
              )
            : translate(
                "errors.savedViewExternalIdTaken",
                "Another view already has this externalId",
              ),
      },
    };
  }
  if (error instanceof SavedViewIncompleteError) {
    // NOTE: what the archive called each one, quoted, or the bare word when it did not say.
    const missing = error.missing
      .map((operand) => {
        const kind =
          operand.field === "label"
            ? translate("errors.savedViewMissingLabel", "label")
            : translate("errors.savedViewMissingStatus", "status");
        return operand.name ? `${kind} "${operand.name}"` : kind;
      })
      .join(", ");
    return {
      status: 422,
      body: {
        error: translate(
          "errors.savedViewIncomplete",
          "This imported view is incomplete. These conditions have no match here: {{missing}}. Choose a label or status of this organization for each one before reading its tasks",
          { missing },
        ),
        code: REFUSAL_CODES.viewState.incomplete,
      },
    };
  }
  if (error instanceof SavedViewOperandError) {
    return {
      status: 422,
      body: {
        error:
          error.field === "label"
            ? translate(
                "errors.savedViewLabelUnknown",
                "Label {{id}} does not exist in this organization",
                { id: error.operandId },
              )
            : translate(
                "errors.savedViewStatusUnknown",
                "Status {{id}} does not exist in this organization",
                { id: error.operandId },
              ),
        code: REFUSAL_CODES.viewOperand[error.field],
      },
    };
  }
  if (error instanceof SavedViewRuleError) {
    return {
      status: 422,
      body: {
        error:
          error.rule === "name_blank"
            ? translate("errors.savedViewNameBlank", "Name cannot be blank")
            : translate(
                "errors.savedViewSlugInvalid",
                "The slug must be lowercase letters and digits joined by hyphens; give one when the name has none",
              ),
        code: REFUSAL_CODES.view[error.rule],
      },
    };
  }
  return null;
}

interface WriteContext {
  principal: Principal;
  request: Request;
  headers: Record<string, string | undefined>;
  body: unknown;
  set: Context["set"];
}

// NOTE: Every write goes through the idempotency ledger and runs in its transaction, like the task
// routes. `prepare` runs on every call, a replay included, and reauthorizes the view for the
// credential asking now.
async function viewWrite<T, P>(
  ctx: WriteContext,
  status: number,
  prepare: () => Promise<P> | P,
  run: (tx: TransactionClient, prepared: P) => Promise<T>,
) {
  try {
    const prepared = await prepare();
    const result = await withRequestIdempotency({
      principalUserId: ctx.principal.user.id,
      orgId: ctx.principal.orgId,
      actorKeyId: ctx.principal.keyId,
      actorOAuthClientId: ctx.principal.oauthClientId ?? null,
      method: ctx.request.method,
      path: new URL(ctx.request.url).pathname,
      idempotencyKey: ctx.headers["idempotency-key"] ?? null,
      body: ctx.body ?? null,
      translate,
      run: async (tx) => ({ status, body: await run(tx, prepared) }),
    });
    ctx.set.status = result.status;
    if (result.replayed) ctx.set.headers["idempotent-replayed"] = "true";
    return result.body;
  } catch (error) {
    const refused = savedViewRefusal(error);
    if (!refused) throw error;
    ctx.set.status = refused.status;
    return refused.body;
  }
}

async function read<T>(set: Context["set"], run: () => Promise<T>) {
  try {
    return await answer(set, run);
  } catch (error) {
    const refused = savedViewRefusal(error);
    if (!refused) throw error;
    set.status = refused.status;
    return refused.body;
  }
}

const SHARED_NOTE = docText(
  "openapi.views.aViewIsItsOwner",
  "Returns a saved view. Personal views are visible only to their owners. Shared views are visible to everyone and use the reader’s `me` and time zone.",
);

// NOTE: Saved views: a named filter with its sort, grouping and layout.
export const savedViewsController = new Elysia({
  prefix: "/v1/saved-views",
  tags: ["Search"],
})
  .use(authPlugin)
  .get(
    "/",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return { data: await listSavedViews(viewerOf(principal)) };
    },
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText("openapi.views.listSavedViews.summary", "List saved views"),
          docText(
            "openapi.views.listSavedViews.description",
            "Lists the caller’s own saved views first, followed by shared views. Each group is sorted by name.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.theSavedViews",
              "Returns `{ data }`, with `id`, `ownerId`, `shared`, `name`, `slug`, `filter`, `missing`, `sort`, `groupBy`, `layout`, `externalId`, `createdAt` and `updatedAt` for each view. `missing` lists the label and status conditions of an imported view that have no match here, and is empty for a complete one.",
            ),
            listSchema(SavedViewSchema),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return viewWrite(
        { principal, request, headers, body, set },
        201,
        () => {
          if (body.shared && !viewer.isAdmin)
            throw new SavedViewForbiddenError();
          return {
            filter: readFilter(body.filter) ?? { and: [] },
            sort: readSort(body.sort),
          };
        },
        (tx, { filter, sort }) =>
          createSavedView(
            {
              name: body.name,
              slug: body.slug,
              filter,
              sort,
              groupBy: body.groupBy,
              layout: body.layout,
              shared: body.shared,
              externalId: body.externalId,
            },
            { viewer, via: principal.via },
            tx,
          ),
      );
    },
    {
      requireScope: "write",
      body: t.Object({
        name: NAME,
        slug: t.Optional({
          ...SLUG,
          description: docText(
            "openapi.views.createSavedViewSlug",
            "Defaults to the name in lowercase words joined by hyphens. Personal views require a unique `slug` per owner. Shared views require a unique `slug` across all shared views.",
          ),
        }),
        filter: FilterBody,
        sort: t.Optional(SortBody),
        groupBy: t.Optional(GROUP_BY),
        layout: t.Optional(LAYOUT),
        shared: t.Optional(t.Boolean()),
        externalId: t.Optional(EXTERNAL_ID),
      }),
      detail: {
        ...doc(
          docText("openapi.views.saveAView.summary", "Save a view"),
          docText(
            "openapi.views.saveAView.description",
            "Creates a saved view for the caller or a shared view for everyone to read. Creating a shared view requires the admin scope.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText("openapi.views.theSavedView", "The saved view."),
            SavedViewSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: searchErrors(401, 403, 409, 503),
    },
  )
  .get(
    "/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return read(set, () =>
        getSavedView(viewerOf(principal), viewPathId(params.id)),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.views.getASavedView.summary", "Get a saved view"),
          SHARED_NOTE,
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.savedViews.success.view", "The saved view."),
            SavedViewSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/:id/tasks",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return read(set, async () =>
        savedViewTasks(
          searchContext(principal, query.tz),
          viewPathId(params.id),
          page(query),
        ),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      query: t.Object({
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.views.tasksOfASavedView.summary",
            "Tasks of a saved view",
          ),
          docText(
            "openapi.views.tasksOfASavedView.description",
            "`POST /tasks/search` with the view's filter and sort, for the reader in `tz` (default: the reader's timezone). Answers `{ data, total, limit, offset, meta: { resolved, tz } }`. An imported view with conditions in `missing` answers 422 until its filter is completed.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.savedViews.success.tasks",
              "A page of the view's tasks.",
            ),
            TaskSearchPageSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 404, 503),
    },
  )
  .patch(
    "/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return viewWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = viewPathId(params.id);
          await authorizeSavedViewWrite(viewer, id);
          return {
            id,
            filter: readFilter(body.filter),
            sort: readSort(body.sort),
          };
        },
        (tx, { id, filter, sort }) =>
          updateSavedView(
            id,
            {
              name: body.name,
              slug: body.slug,
              filter,
              sort,
              groupBy: body.groupBy,
              layout: body.layout,
              externalId: body.externalId,
            },
            { viewer, via: principal.via },
            tx,
          ),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({
        name: t.Optional(NAME),
        slug: t.Optional(SLUG),
        filter: t.Optional(FilterBody),
        sort: t.Optional(SortBody),
        groupBy: t.Optional({
          ...GROUP_BY,
          description: docText(
            "openapi.views.updateSavedViewGroupBy",
            "Grouping for the view. Send `null` to clear it.",
          ),
        }),
        layout: t.Optional(LAYOUT),
        externalId: t.Optional({
          ...EXTERNAL_ID,
          description: docText(
            "openapi.views.updateSavedViewExternalId",
            "External ID for the view. Send `null` to clear it.",
          ),
        }),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.views.updateASavedView.summary",
            "Update a saved view",
          ),
          docText(
            "openapi.views.updateASavedView.description",
            "Updates only the fields supplied. Whether the view is shared is fixed at creation, and updating a shared view requires the admin scope. To complete an imported view, send `filter` with a label or status id of this organization in place of each marker.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.views.theUpdatedView", "The updated view."),
            SavedViewSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: searchErrors(401, 403, 404, 409, 503),
    },
  )
  .delete(
    "/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const viewer = viewerOf(principal);
      return viewWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = viewPathId(params.id);
          await authorizeSavedViewWrite(viewer, id);
          return id;
        },
        async (tx, id) => {
          await deleteSavedView(id, { viewer, via: principal.via }, tx);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.views.deleteASavedView.summary",
            "Delete a saved view",
          ),
          docText(
            "openapi.views.deleteASavedView.description",
            "Deletes a saved view. Only its owner can delete a personal view, and deleting a shared view requires the admin scope.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.views.theViewIsDeleted", "The view is deleted."),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 404, 409, 422, 503),
    },
  );
