import { Elysia, t } from "elysia";
import { LabelSchema } from "@/api/features/tasks/labels/labels.schemas";
import {
  createLabel,
  deleteLabel,
  LabelNotFoundError,
  listLabels,
  updateLabel,
} from "@/api/features/tasks/labels/labels.service";
import { COLOR_PATTERN } from "@/api/features/tasks/projects/projects.rules";
import {
  IdParam,
  ruleRefused,
  taskWrite,
} from "@/api/features/tasks/tasks/tasks.http";
import { actorOf } from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { listSchema, SuccessSchema } from "@/api/lib/response-schemas";
import { parseId } from "@/shared/ids";
import { LABEL_TITLE_MAX_LENGTH } from "@/shared/text-limits";

const TITLE = t.String({ minLength: 1, maxLength: LABEL_TITLE_MAX_LENGTH });
const COLOR = t.Nullable(t.String({ pattern: COLOR_PATTERN }));

function labelPathId(raw: string): bigint {
  const id = parseId(raw);
  if (id === null) throw new LabelNotFoundError();
  return id;
}

// NOTE: The organization's labels. Anyone in it who can write can manage them: they are a shared
// vocabulary, not anybody's property.
export const labelsController = new Elysia({
  prefix: "/v1/labels",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/",
    async ({ requirePrincipal }) => ({
      data: await listLabels((await requirePrincipal()).orgId),
    }),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText("openapi.labels.listLabels.summary", "List labels"),
          docText(
            "openapi.labels.listLabels.description",
            "Every label of the organization, ordered by title without regard to case: `{ data: [{ id, title, color }] }`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.labels.theLabels", "The labels."),
            listSchema(LabelSchema),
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
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        () => undefined,
        (tx) =>
          createLabel(
            { title: body.title, color: body.color },
            actorOf(principal),
            tx,
          ),
      );
    },
    {
      requireScope: "write",
      body: t.Object({ title: TITLE, color: t.Optional(COLOR) }),
      detail: {
        ...doc(
          docText("openapi.labels.createALabel.summary", "Create a label"),
          docText(
            "openapi.labels.createALabel.description",
            "Creates a label in the organization. Label titles are unique regardless of case.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText("openapi.labels.theNewLabel", "The new label."),
            LabelSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 409, 422, 503), ...ruleRefused() },
    },
  )
  .patch(
    "/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => labelPathId(params.id),
        (tx, id) =>
          updateLabel(
            id,
            { title: body.title, color: body.color },
            actorOf(principal),
            tx,
          ),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({ title: t.Optional(TITLE), color: t.Optional(COLOR) }),
      detail: {
        ...doc(
          docText("openapi.labels.updateALabel.summary", "Update a label"),
          docText(
            "openapi.labels.updateALabel.description",
            "Updates a label without changing omitted fields. Label titles are unique regardless of case.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.labels.theUpdatedLabel", "The updated label."),
            LabelSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  .delete(
    "/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => labelPathId(params.id),
        async (tx, id, changes) => {
          await deleteLabel(id, actorOf(principal), tx, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.labels.deleteALabel.summary", "Delete a label"),
          docText(
            "openapi.labels.deleteALabel.description",
            "Deletes the label and removes it from every task that uses it. Each affected task records a `task.updated` event for the change to `labelIds`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.labels.theLabelIsDeleted",
              "The label is deleted.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  );
