import { Type } from "@sinclair/typebox";
import { IdArg, Nullable, requireToolId } from "@/api/features/mcp/tools/args";
import { compactTasksIn } from "@/api/features/mcp/tools/compact-task";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import {
  FILTER_DESCRIPTION,
  LimitArg,
  OffsetArg,
  ROW_NOTE,
  readSortArg,
  SortArg,
  TzArg,
} from "@/api/features/mcp/tools/views";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { TASKS_DEFAULT_LIMIT } from "@/api/features/tasks/tasks/tasks.service";
import {
  authorizeSavedViewWrite,
  createSavedView,
  deleteSavedView,
  getSavedView,
  listSavedViews,
  SavedViewForbiddenError,
  SavedViewNotFoundError,
  SLUG_MAX_LENGTH,
  SLUG_PATTERN,
  savedViewTasks,
  updateSavedView,
} from "@/api/features/tasks/views/saved-views.service";
import {
  readFilter,
  searchContext,
} from "@/api/features/tasks/views/views.service";
import { literalUnion } from "@/shared/literal-union";
import { SAVED_VIEW_NAME_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: Saved views over `saved-views.controller.ts`'s service calls: the same authorization in
// `prepare`, the same DSL validation for filter and sort as tasks_search, and the ledger's
// transaction for every write.

const SHARED_NOTE =
  "A view is its owner's alone (anyone else gets not_found, an admin too); a shared view is read by everyone and created, changed or deleted only with the admin scope (forbidden otherwise), and is read with the reader's me and time zone.";

const VIEW_SHAPE =
  "{ id, ownerId, shared, name, slug, filter, missing, sort, groupBy, layout, externalId, createdAt, updatedAt }";

const MISSING_NOTE =
  "missing lists the conditions of an imported view with no match here ({ ref, field: label or status, name, workflow, excluded: the view leaves out what has it }); each sits in filter as { missing: ref, name, workflow } where an id would be. Such a view has no tasks to read: saved_view_tasks is unprocessable until saved_view_update sends the filter with a label or status id of this organization in each one's place. Ask the person which one to use.";

const ViewIdArg = IdArg("The saved view's id, as saved_views_list shows it.");

const NameArg = Type.String({
  minLength: 1,
  maxLength: SAVED_VIEW_NAME_MAX_LENGTH,
});
const SlugArg = Type.String({
  pattern: SLUG_PATTERN,
  maxLength: SLUG_MAX_LENGTH,
  description:
    "Lowercase letters and digits joined by hyphens, unique per owner (the shared views are one namespace); defaults to the name in that form.",
});
const FilterArg = Type.Object(
  {},
  { additionalProperties: true, description: FILTER_DESCRIPTION },
);
const GroupByArg = Nullable(
  literalUnion([
    "status",
    "assignee",
    "priority",
    "label",
    "subproject",
  ] as const),
  "How the web groups the view's tasks; null for no grouping.",
);
const LayoutArg = literalUnion(["list", "kanban", "gantt"] as const);
const ExternalIdArg = Nullable(
  Type.String({ minLength: 1, maxLength: 255 }),
  "An id of your own for this view, unique across views; null for none.",
);

const viewNotFound = () => new SavedViewNotFoundError();

const SAVED_VIEWS_LIST = defineTool({
  name: "saved_views_list",
  description: `The saved views you can read: yours, then the shared ones, each by name: { data: [${VIEW_SHAPE}] }. Each is a named tasks_search filter and sort, with how the web shows it (groupBy, layout); saved_view_tasks reads its tasks. ${MISSING_NOTE} ${SHARED_NOTE} Same as GET /api/v1/saved-views and GET /api/v1/saved-views/:id.`,
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => ({
    data: await listSavedViews(viewerOf(principal)),
  }),
});

const SAVED_VIEW_TASKS = defineTool({
  name: "saved_view_tasks",
  description: `The tasks of a saved view: tasks_search with the view's filter and sort, read with your me and in tz (default: yours): { data, total, limit, offset, meta: { resolved, tz } }. An id that is not one of your views or a shared one is not_found, and a view with anything in missing is unprocessable. Same as GET /api/v1/saved-views/:id/tasks. ${ROW_NOTE}`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    viewId: ViewIdArg,
    limit: Type.Optional(LimitArg),
    offset: Type.Optional(OffsetArg),
    tz: Type.Optional(TzArg),
  }),
  handler: async (args, { principal }) =>
    compactTasksIn(
      await savedViewTasks(
        searchContext(principal, args.tz),
        requireToolId(args.viewId, viewNotFound),
        {
          limit: args.limit ?? TASKS_DEFAULT_LIMIT,
          offset: args.offset ?? 0,
        },
      ),
    ),
});

const SAVED_VIEW_CREATE = defineTool({
  name: "saved_view_create",
  description: `Save a view: a name, a filter (tasks_search's DSL) and optionally a sort (tasks_search's), groupBy, layout (list by default, kanban or gantt) and externalId. shared: true saves it for everyone and needs the admin scope. A slug you already use (or, shared, any shared view uses) is a conflict, and a filter or sort that cannot be read is unprocessable. Returns { created: ${VIEW_SHAPE} }. Same as POST /api/v1/saved-views.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    name: NameArg,
    slug: Type.Optional(SlugArg),
    filter: FilterArg,
    sort: Type.Optional(SortArg),
    groupBy: Type.Optional(GroupByArg),
    layout: Type.Optional(LayoutArg),
    shared: Type.Optional(Type.Boolean()),
    externalId: Type.Optional(ExternalIdArg),
  }),
  prepare: async (args, { principal }) => {
    if (args.shared && !viewerOf(principal).isAdmin)
      throw new SavedViewForbiddenError();
    return {
      filter: readFilter(args.filter) ?? { and: [] },
      sort: readSortArg(args.sort),
    };
  },
  handler: async (args, context) => ({
    created: await createSavedView(
      {
        name: args.name,
        slug: args.slug,
        filter: context.prepared.filter,
        sort: context.prepared.sort,
        groupBy: args.groupBy,
        layout: args.layout,
        shared: args.shared,
        externalId: args.externalId,
      },
      { viewer: viewerOf(context.principal), via: context.principal.via },
      writeClient(context),
    ),
  }),
});

const SAVED_VIEW_UPDATE = defineTool({
  name: "saved_view_update",
  description: `Change a saved view. Partial: an omitted field never changes, null clears groupBy and externalId, and a filter or sort given replaces the saved one whole. Whether a view is shared is fixed at creation. ${SHARED_NOTE} Returns { before, after }. Same as PATCH /api/v1/saved-views/:id.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    viewId: ViewIdArg,
    name: Type.Optional(NameArg),
    slug: Type.Optional(SlugArg),
    filter: Type.Optional(FilterArg),
    sort: Type.Optional(SortArg),
    groupBy: Type.Optional(GroupByArg),
    layout: Type.Optional(LayoutArg),
    externalId: Type.Optional(ExternalIdArg),
  }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.viewId, viewNotFound);
    await authorizeSavedViewWrite(viewerOf(principal), id);
    return {
      id,
      filter: readFilter(args.filter),
      sort: readSortArg(args.sort),
    };
  },
  handler: async (args, context) => {
    const viewer = viewerOf(context.principal);
    const client = writeClient(context);
    const { id, filter, sort } = context.prepared;
    const before = await getSavedView(viewer, id, client);
    const after = await updateSavedView(
      id,
      {
        name: args.name,
        slug: args.slug,
        filter,
        sort,
        groupBy: args.groupBy,
        layout: args.layout,
        externalId: args.externalId,
      },
      { viewer, via: context.principal.via },
      client,
    );
    return { before, after };
  },
});

const SAVED_VIEW_DELETE = defineTool({
  name: "saved_view_delete",
  description: `Delete a saved view, for its owner (or, shared, with the admin scope). The tasks it showed are untouched. ${SHARED_NOTE} Returns { before, after: null }. Same as DELETE /api/v1/saved-views/:id.`,
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: saved_view_create saves a new view from the name, filter and sort in before.",
  },
  input: Type.Object({ viewId: ViewIdArg }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.viewId, viewNotFound);
    await authorizeSavedViewWrite(viewerOf(principal), id);
    return id;
  },
  handler: async (_args, context) => {
    const viewer = viewerOf(context.principal);
    const client = writeClient(context);
    const before = await getSavedView(viewer, context.prepared, client);
    await deleteSavedView(
      context.prepared,
      { viewer, via: context.principal.via },
      client,
    );
    return { before, after: null };
  },
});

export const SAVED_VIEW_TOOLS = [
  SAVED_VIEWS_LIST,
  SAVED_VIEW_TASKS,
  SAVED_VIEW_CREATE,
  SAVED_VIEW_UPDATE,
  SAVED_VIEW_DELETE,
];
