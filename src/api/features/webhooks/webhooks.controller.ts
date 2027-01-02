import { type Context, Elysia, t } from "elysia";
import { LimitQuery, OffsetQuery } from "@/api/features/tasks/views/views.http";
import { testWebhook } from "@/api/features/webhooks/webhooks.delivery";
import {
  WebhookDeliveryPageSchema,
  WebhookDeliverySchema,
  WebhookSchema,
  WebhookSecretSchema,
  WebhookWithSecretSchema,
} from "@/api/features/webhooks/webhooks.schemas";
import {
  checkWebhookUrl,
  createWebhook,
  deleteWebhook,
  listDeliveries,
  listWebhooks,
  readWebhookSecret,
  redeliver,
  rotateWebhookSecret,
  updateWebhook,
  WebhookConflictError,
  WebhookInputError,
  WebhookNotFoundError,
  WebhookReadScopeError,
  webhookOf,
} from "@/api/features/webhooks/webhooks.service";
import { authPlugin, type Principal } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import prisma from "@/api/lib/prisma";
import { listSchema, SuccessSchema } from "@/api/lib/response-schemas";
import type { TransactionClient } from "@/api/lib/tx";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import {
  WEBHOOK_ATTEMPTS,
  WEBHOOK_EVENTS,
  WEBHOOK_HISTORY_DAYS,
  WEBHOOK_URL_MAX_LENGTH,
  WEBHOOKS_PER_PERSON,
} from "@/shared/webhooks";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md).

const DELIVERIES_DEFAULT_LIMIT = 50;

// NOTE: Also how the MCP tools read these errors (`mcp.tools.ts`), so both transports say the same.
export function webhookRefusal(
  error: unknown,
): { status: number; body: { error: string; code?: string } } | null {
  if (error instanceof WebhookNotFoundError)
    return {
      status: 404,
      body: {
        error:
          error.what === "webhook"
            ? translate("errors.webhookNotFound", "Webhook not found")
            : translate(
                "errors.webhookDeliveryNotFound",
                "Webhook delivery not found",
              ),
      },
    };
  if (error instanceof WebhookReadScopeError)
    return {
      status: 403,
      body: {
        error: translate(
          "errors.webhookReadScope",
          "A webhook receives what its creator can read, so this key needs the read scope too",
        ),
      },
    };
  if (error instanceof WebhookConflictError) {
    const messages = {
      limit: translate(
        "errors.webhookLimit",
        "You already have {{max}} webhooks in this organization. Delete one to create another",
        { max: WEBHOOKS_PER_PERSON },
      ),
      off: translate(
        "errors.webhookOff",
        "This webhook is off. Turn it on before sending again",
      ),
      stopped: translate(
        "errors.webhookStopped",
        "This webhook stopped because the key, connection or agent that created it ended. Turn it on again first",
      ),
      not_failed: translate(
        "errors.webhookDeliveryNotFailed",
        "Only a failed delivery can be sent again",
      ),
    };
    return {
      status: 409,
      body: { error: messages[error.rule], code: `webhook_${error.rule}` },
    };
  }
  if (error instanceof WebhookInputError) {
    const messages = {
      url_invalid: translate(
        "errors.webhookUrlInvalid",
        "This is not a valid address",
      ),
      url_scheme: translate(
        "errors.webhookUrlScheme",
        "The address must start with https://",
      ),
      url_credentials: translate(
        "errors.webhookUrlCredentials",
        "The address cannot carry a user or a password",
      ),
      url_private_address: translate(
        "errors.webhookUrlPrivate",
        "This address is not on the public internet. Whoever runs this server can allow it in the WEBHOOK_ALLOWED_HOSTS setting",
      ),
      url_unresolvable: translate(
        "errors.webhookUrlUnresolvable",
        "This address does not exist. Check the name",
      ),
      project: translate("errors.webhookProject", "Project not found"),
    };
    return {
      status: 422,
      body: { error: messages[error.rule], code: `webhook_${error.rule}` },
    };
  }
  return null;
}

function projectNumber(raw: string | null | undefined) {
  if (raw == null) return raw;
  const number = parseId(raw);
  if (number === null) throw new WebhookInputError("project");
  return number;
}

interface WriteContext {
  principal: Principal;
  request: Request;
  headers: Record<string, string | undefined>;
  body: unknown;
  set: Context["set"];
}

async function answer<T>(set: Context["set"], run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    const refused = webhookRefusal(error);
    if (!refused) throw error;
    set.status = refused.status;
    return refused.body;
  }
}

// NOTE: `prepare` resolves names and reauthorizes, outside the transaction and on a replay too.
function write<T, P>(
  ctx: WriteContext,
  status: number,
  prepare: () => Promise<P>,
  run: (tx: TransactionClient, prepared: P) => Promise<T>,
) {
  return answer(ctx.set, async () => {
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
  });
}

function pathId(raw: string, what: "webhook" | "delivery" = "webhook"): bigint {
  const id = parseId(raw);
  if (id === null) throw new WebhookNotFoundError(what);
  return id;
}

// NOTE: `code` says which refusal it was; a 422 of the query or body's own schema has none.
const conflict = {
  409: t.Object(
    {
      error: t.String(),
      // NOTE: none on the conflict of an idempotency key whose first call is still running.
      code: t.Optional(
        literalUnion([
          "webhook_limit",
          "webhook_off",
          "webhook_stopped",
          "webhook_not_failed",
        ]),
      ),
    },
    {
      description: docText(
        "openapi.webhooks.refusal.conflict",
        "The webhook cannot do this now, and `code` says why: the person has {{max}} already, it is off, it stopped, or the delivery did not fail. Without `code`, the first call with the same `Idempotency-Key` is still running.",
        { max: WEBHOOKS_PER_PERSON },
      ),
    },
  ),
};
const unprocessable = {
  422: t.Object(
    {
      error: t.String(),
      code: t.Optional(
        literalUnion([
          "webhook_url_invalid",
          "webhook_url_scheme",
          "webhook_url_credentials",
          "webhook_url_private_address",
          "webhook_url_unresolvable",
          "webhook_project",
        ]),
      ),
    },
    {
      description: docText(
        "openapi.webhooks.refusal.unprocessable",
        "A field was refused. `code` comes when it is the address, saying what is wrong with it, or a project you cannot see.",
      ),
    },
  ),
};

const IdParam = t.Object({ id: t.String() });

const URL_FIELD = t.String({
  minLength: 1,
  maxLength: WEBHOOK_URL_MAX_LENGTH,
  description: docText(
    "openapi.webhooks.fields.url",
    "Where the events go: `https`, with no user or password, at an address of the public internet.",
  ),
});
const EVENTS_FIELD = t.Array(literalUnion(WEBHOOK_EVENTS), {
  minItems: 1,
  maxItems: WEBHOOK_EVENTS.length,
  description: docText(
    "openapi.webhooks.fields.events",
    "The actions to be told about, by the names `GET /v1/changes` gives them.",
  ),
});
const PROJECT_FIELD = t.Nullable(
  t.String({
    pattern: ID_PATTERN,
    description: docText(
      "openapi.webhooks.fields.projectId",
      "Only what happens in this project and the ones inside it. Null for every project you can see.",
    ),
  }),
);

const WEBHOOK_ANSWER = docText(
  "openapi.webhooks.success.webhook",
  "The webhook. `stopped` says why one created by an agent no longer sends: its key ended, its connection was removed or expired, or the agent was deactivated. Turning it on again gives it to whoever does.",
);

const DELIVERY_ANSWER = docText(
  "openapi.webhooks.success.delivery",
  "The delivery, with every attempt: when it was made, the status the receiver answered or what went wrong, and how long it took.",
);

export const webhooksController = new Elysia({
  prefix: "/v1/webhooks",
  tags: ["Webhooks"],
})
  .use(authPlugin)
  .get(
    "/",
    async ({ requirePrincipal }) => ({
      data: await listWebhooks(await requirePrincipal()),
    }),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText("openapi.webhooks.list.summary", "List webhooks"),
          docText(
            "openapi.webhooks.list.description",
            "Lists the webhooks of the person behind the request in this organization, the ones their agents created included. Nobody sees another person’s.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.webhooks.list.success",
              "Returns `{ data }`, oldest first.",
            ),
            listSchema(WebhookSchema),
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
      return write(
        { principal, request, headers, body, set },
        201,
        () => checkWebhookUrl(body.url),
        (tx, url) =>
          createWebhook(
            principal,
            {
              url,
              events: body.events,
              projectNumber: projectNumber(body.projectId) ?? null,
            },
            tx,
          ),
      );
    },
    {
      requireScope: "write",
      body: t.Object({
        url: URL_FIELD,
        events: EVENTS_FIELD,
        projectId: t.Optional(PROJECT_FIELD),
      }),
      detail: {
        ...doc(
          docText("openapi.webhooks.create.summary", "Create a webhook"),
          docText(
            "openapi.webhooks.create.description",
            "Sends the chosen events of tasks and projects to an address, as far as you can see them. A person has at most {{max}} in each organization. One created with an API key or an app connection stops when that credential ends.",
            { max: WEBHOOKS_PER_PERSON },
          ),
        ),
        ...idempotencyKeyHeader(),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.webhooks.create.success",
              "The webhook and its `secret`, which signs every delivery. The API shows it only here and when it is replaced.",
            ),
            WebhookWithSecretSchema,
          ),
        }),
      },
      response: { ...errors(401, 403, 503), ...conflict, ...unprocessable },
    },
  )
  .patch(
    "/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      return write(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = pathId(params.id);
          await webhookOf(prisma, principal, id);
          return {
            id,
            url:
              body.url === undefined
                ? undefined
                : await checkWebhookUrl(body.url),
          };
        },
        async (tx, { id, url }) =>
          (
            await updateWebhook(
              principal,
              id,
              {
                url,
                events: body.events,
                projectNumber: projectNumber(body.projectId),
                enabled: body.enabled,
              },
              tx,
            )
          ).after,
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({
        url: t.Optional(URL_FIELD),
        events: t.Optional(EVENTS_FIELD),
        projectId: t.Optional(PROJECT_FIELD),
        enabled: t.Optional(t.Boolean()),
      }),
      detail: {
        ...doc(
          docText("openapi.webhooks.update.summary", "Change a webhook"),
          docText(
            "openapi.webhooks.update.description",
            "Changes only the fields sent. Turning a webhook off drops what had not been sent, and nothing that happens meanwhile is kept for later. An agent that changes the address takes the webhook, which from then on sends only what that agent can read.",
          ),
        ),
        ...idempotencyKeyHeader(),
        ...successResponses({
          200: jsonResponse(WEBHOOK_ANSWER, WebhookSchema),
        }),
      },
      response: { ...errors(401, 403, 404, 503), ...unprocessable },
    },
  )
  .delete(
    "/:id",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      return write(
        { principal, request, headers, body: null, set },
        200,
        // NOTE: looked up with the deletion, not here: a replay has to answer what the first call did.
        async () => pathId(params.id),
        async (tx, id) => {
          await deleteWebhook(principal, id, tx);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.webhooks.delete.summary", "Delete a webhook"),
          docText(
            "openapi.webhooks.delete.description",
            "Deletes the webhook, what it had still to send and its history.",
          ),
        ),
        ...idempotencyKeyHeader(),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.webhooks.delete.success", "The webhook is gone."),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 422, 503),
    },
  )
  .get(
    "/:id/secret",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => ({
        secret: await readWebhookSecret(principal, pathId(params.id)),
      }));
    },
    {
      requireSessionScope: "write",
      params: IdParam,
      detail: {
        ...sessionDoc(
          docText("openapi.webhooks.secret.summary", "Show a webhook’s secret"),
          docText(
            "openapi.webhooks.secret.description",
            "Shows the secret again, to the person the webhook belongs to, in the web app.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.webhooks.secret.success", "The secret in use."),
            WebhookSecretSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/:id/secret",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      return write(
        { principal, request, headers, body: null, set },
        200,
        async () => {
          const id = pathId(params.id);
          await webhookOf(prisma, principal, id);
          return id;
        },
        async (tx, id) => ({
          secret: (await rotateWebhookSecret(principal, id, tx)).secret,
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.webhooks.rotate.summary",
            "Replace a webhook’s secret",
          ),
          docText(
            "openapi.webhooks.rotate.description",
            "Signs every attempt from now on with a new secret, the retries of earlier events included. The old one stops being used at once. An agent that asks for it takes the webhook, as when it changes the address.",
          ),
        ),
        ...idempotencyKeyHeader(),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.webhooks.rotate.success", "The new secret."),
            WebhookSecretSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/:id/test",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => testWebhook(principal, pathId(params.id)));
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.webhooks.test.summary", "Send a test"),
          docText(
            "openapi.webhooks.test.description",
            "Sends a `webhook.test` event right away, once, and waits for the answer. It works with the webhook off too, and stays in the history.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(DELIVERY_ANSWER, WebhookDeliverySchema),
        }),
      },
      response: { ...errors(401, 403, 404, 503), ...conflict },
    },
  )
  .get(
    "/:id/deliveries",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        listDeliveries(principal, pathId(params.id), {
          limit: query.limit ?? DELIVERIES_DEFAULT_LIMIT,
          offset: query.offset ?? 0,
        }),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      query: t.Object({
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
      }),
      detail: {
        ...doc(
          docText("openapi.webhooks.deliveries.summary", "List deliveries"),
          docText(
            "openapi.webhooks.deliveries.description",
            "What the webhook sent in the last {{days}} days, newest first, and how each attempt went.",
            { days: WEBHOOK_HISTORY_DAYS },
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.webhooks.deliveries.success",
              "Returns `{ data, total, limit, offset }`.",
            ),
            WebhookDeliveryPageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/:id/deliveries/:deliveryId/redeliver",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      return write(
        { principal, request, headers, body: null, set },
        200,
        async () => {
          const id = pathId(params.id);
          await webhookOf(prisma, principal, id);
          return { id, deliveryId: pathId(params.deliveryId, "delivery") };
        },
        (tx, { id, deliveryId }) => redeliver(principal, id, deliveryId, tx),
      );
    },
    {
      requireScope: "write",
      params: t.Object({ id: t.String(), deliveryId: t.String() }),
      detail: {
        ...doc(
          docText(
            "openapi.webhooks.redeliver.summary",
            "Send a failed delivery again",
          ),
          docText(
            "openapi.webhooks.redeliver.description",
            "Queues a failed delivery to be sent again, with the same `webhook-id` and body and up to {{attempts}} attempts. It is sent only if you can still see what it tells.",
            { attempts: WEBHOOK_ATTEMPTS },
          ),
        ),
        ...idempotencyKeyHeader(),
        ...successResponses({
          200: jsonResponse(DELIVERY_ANSWER, WebhookDeliverySchema),
        }),
      },
      response: { ...errors(401, 403, 404, 422, 503), ...conflict },
    },
  );
