import { Type } from "@sinclair/typebox";
import { IdArg, Nullable, requireToolId } from "@/api/features/mcp/tools/args";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import { LimitArg, OffsetArg } from "@/api/features/mcp/tools/views";
import { testWebhook } from "@/api/features/webhooks/webhooks.delivery";
import {
  checkWebhookUrl,
  createWebhook,
  deleteWebhook,
  listDeliveries,
  listWebhooks,
  redeliver,
  rotateWebhookSecret,
  updateWebhook,
  WebhookInputError,
  WebhookNotFoundError,
  webhookOf,
} from "@/api/features/webhooks/webhooks.service";
import prisma from "@/api/lib/prisma";
import { literalUnion } from "@/shared/literal-union";
import {
  WEBHOOK_ATTEMPTS,
  WEBHOOK_EVENTS,
  WEBHOOK_HISTORY_DAYS,
  WEBHOOK_URL_MAX_LENGTH,
  WEBHOOKS_PER_PERSON,
} from "@/shared/webhooks";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). No tool answers a secret: a model has no use for it, and
// what it reads stays in a conversation. The person copies it in Settings, and a program creates its
// webhook over REST.

const SHAPE =
  "{ id, url, events, project: { id, title (null when you cannot see it) } or null, enabled, stopped, createdBy, createdAt, updatedAt }";

const DELIVERY_SHAPE =
  "{ id, eventId, type, entity: { type, id } or null, status: pending, delivered or failed, attempts: [{ at, status, error, ms }], nextAttemptAt, createdAt }";

const STOPPED_NOTE =
  "stopped says why one an agent created no longer sends (api_key_ended, connection_ended, agent_deactivated); turning it on gives it to whoever does.";

const WebhookIdArg = IdArg("The webhook's id, as webhooks_list shows it.");

const UrlArg = Type.String({
  minLength: 1,
  maxLength: WEBHOOK_URL_MAX_LENGTH,
  description:
    "Where the events go: https, with no user or password, at an address of the public internet.",
});
const EventsArg = Type.Array(literalUnion(WEBHOOK_EVENTS), {
  minItems: 1,
  maxItems: WEBHOOK_EVENTS.length,
  description: "The actions to be told about, as changes_since names them.",
});
const ProjectArg = Nullable(
  IdArg(
    "Only what happens in this project and the ones inside it, by the project's id.",
  ),
  "null for every project you can see.",
);

const notFound = () => new WebhookNotFoundError();

const projectNumber = (value: string | number | null | undefined) =>
  value == null
    ? value
    : requireToolId(value, () => new WebhookInputError("project"));

const WEBHOOKS_LIST = defineTool({
  name: "webhooks_list",
  description: `The webhooks of the person behind this key in this organization, the ones their agents created included: { data: [${SHAPE}] }. Each sends its events to url. ${STOPPED_NOTE} Same as GET /api/v1/webhooks.`,
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => ({
    data: await listWebhooks(principal),
  }),
});

const WEBHOOK_CREATE = defineTool({
  name: "webhook_create",
  description: `Send the chosen events of tasks and projects to an address, as far as this key can see them. At most ${WEBHOOKS_PER_PERSON} per person. It stops when this key or connection ends. The secret that signs the deliveries is not in the answer: the person copies it in Settings, Webhooks. Returns { created: ${SHAPE} }. Same as POST /api/v1/webhooks.`,
  mode: "write",
  scope: "write",
  openWorld: true,
  input: Type.Object({
    url: UrlArg,
    events: EventsArg,
    projectId: Type.Optional(ProjectArg),
  }),
  prepare: (args) => checkWebhookUrl(args.url),
  handler: async (args, context) => {
    const { secret: _, ...created } = await createWebhook(
      context.principal,
      {
        url: context.prepared,
        events: args.events,
        projectNumber: projectNumber(args.projectId),
      },
      writeClient(context),
    );
    return { created };
  },
});

const WEBHOOK_UPDATE = defineTool({
  name: "webhook_update",
  description: `Change a webhook's address, events or project, or turn it on or off. Partial: an omitted field never changes. Turning it off drops what had not been sent. Changing url makes it this key's or connection's: it sends only what that can read, and stops when it ends. ${STOPPED_NOTE} Returns { before, after }. Same as PATCH /api/v1/webhooks/:id.`,
  mode: "write",
  scope: "write",
  openWorld: true,
  input: Type.Object({
    webhookId: WebhookIdArg,
    url: Type.Optional(UrlArg),
    events: Type.Optional(EventsArg),
    projectId: Type.Optional(ProjectArg),
    enabled: Type.Optional(Type.Boolean()),
  }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.webhookId, notFound);
    await webhookOf(prisma, principal, id);
    return {
      id,
      url: args.url === undefined ? undefined : await checkWebhookUrl(args.url),
    };
  },
  handler: async (args, context) =>
    updateWebhook(
      context.principal,
      context.prepared.id,
      {
        url: context.prepared.url,
        events: args.events,
        projectNumber: projectNumber(args.projectId),
        enabled: args.enabled,
      },
      writeClient(context),
    ),
});

const WEBHOOK_SECRET_REPLACE = defineTool({
  name: "webhook_secret_replace",
  description:
    "Replace the secret that signs a webhook's deliveries. The new one is not in the answer: the person copies it in Settings, Webhooks, and until the receiver has it, it refuses what arrives. The webhook becomes this key's or connection's, as when webhook_update changes url. Returns { before, after }. Same as POST /api/v1/webhooks/:id/secret, which answers the secret.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: the old secret stops signing at once.",
  },
  input: Type.Object({ webhookId: WebhookIdArg }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.webhookId, notFound);
    await webhookOf(prisma, principal, id);
    return id;
  },
  handler: async (_args, context) => {
    const { before, after } = await rotateWebhookSecret(
      context.principal,
      context.prepared,
      writeClient(context),
    );
    return { before, after };
  },
});

const WEBHOOK_DELETE = defineTool({
  name: "webhook_delete",
  description:
    "Delete a webhook, what it had still to send and its history. Returns { before, after: null }. Same as DELETE /api/v1/webhooks/:id.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: a new webhook gets another secret.",
  },
  input: Type.Object({ webhookId: WebhookIdArg }),
  prepare: async (args) => requireToolId(args.webhookId, notFound),
  handler: async (_args, context) => ({
    before: await deleteWebhook(
      context.principal,
      context.prepared,
      writeClient(context),
    ),
    after: null,
  }),
});

// NOTE: registered as a read so the request to the receiver is not made inside the ledger's transaction.
const WEBHOOK_TEST = defineTool({
  name: "webhook_test",
  description: `Send a webhook.test event to a webhook right away, once, and wait for the answer. Returns { delivery: ${DELIVERY_SHAPE} }. Same as POST /api/v1/webhooks/:id/test.`,
  mode: "read",
  scope: "write",
  writesAsRead: true,
  openWorld: true,
  input: Type.Object({ webhookId: WebhookIdArg }),
  handler: async (args, { principal }) => ({
    delivery: await testWebhook(
      principal,
      requireToolId(args.webhookId, notFound),
    ),
  }),
});

const WEBHOOK_DELIVERIES = defineTool({
  name: "webhook_deliveries",
  description: `What a webhook sent in the last ${WEBHOOK_HISTORY_DAYS} days, newest first, with every attempt: { data: [${DELIVERY_SHAPE}], total, limit, offset }. Same as GET /api/v1/webhooks/:id/deliveries.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    webhookId: WebhookIdArg,
    limit: Type.Optional(LimitArg),
    offset: Type.Optional(OffsetArg),
  }),
  handler: (args, { principal }) =>
    listDeliveries(principal, requireToolId(args.webhookId, notFound), {
      limit: args.limit ?? 50,
      offset: args.offset ?? 0,
    }),
});

const WEBHOOK_REDELIVER = defineTool({
  name: "webhook_redeliver",
  description: `Queue a failed delivery to be sent again, with the same webhook-id and body and up to ${WEBHOOK_ATTEMPTS} attempts. Any other status is a conflict. Returns { delivery: ${DELIVERY_SHAPE} }. Same as POST /api/v1/webhooks/:id/deliveries/:deliveryId/redeliver.`,
  mode: "write",
  scope: "write",
  openWorld: true,
  input: Type.Object({
    webhookId: WebhookIdArg,
    deliveryId: IdArg("The delivery's id, as webhook_deliveries shows it."),
  }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.webhookId, notFound);
    await webhookOf(prisma, principal, id);
    return {
      id,
      deliveryId: requireToolId(
        args.deliveryId,
        () => new WebhookNotFoundError("delivery"),
      ),
    };
  },
  handler: async (_args, context) => ({
    delivery: await redeliver(
      context.principal,
      context.prepared.id,
      context.prepared.deliveryId,
      writeClient(context),
    ),
  }),
});

export const WEBHOOK_TOOLS = [
  WEBHOOKS_LIST,
  WEBHOOK_CREATE,
  WEBHOOK_UPDATE,
  WEBHOOK_SECRET_REPLACE,
  WEBHOOK_DELETE,
  WEBHOOK_TEST,
  WEBHOOK_DELIVERIES,
  WEBHOOK_REDELIVER,
];
