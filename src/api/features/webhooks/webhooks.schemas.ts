import { t } from "elysia";
import { docText } from "@/api/lib/openapi";
import {
  component,
  count,
  dateTime,
  nullableDateTime,
  nullableString,
  offsetPageSchema,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";
import {
  WEBHOOK_ATTEMPT_ERRORS,
  WEBHOOK_EVENTS,
  WEBHOOK_STOPS,
  WEBHOOK_TEST_EVENT,
} from "@/shared/webhooks";

// NOTE: What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

const WEBHOOK_FIELDS = {
  id: t.String(),
  url: t.String(),
  events: t.Array(literalUnion(WEBHOOK_EVENTS)),
  project: t.Nullable(
    t.Object({
      id: t.String(),
      title: {
        ...nullableString,
        description: docText(
          "openapi.webhooks.fields.projectTitle",
          "Null when the caller can no longer see the project.",
        ),
      },
    }),
  ),
  enabled: t.Boolean(),
  stopped: t.Nullable(literalUnion(WEBHOOK_STOPS)),
  createdBy: t.Nullable(
    t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      app: {
        ...nullableString,
        description: docText(
          "openapi.webhooks.fields.app",
          "The name of the app the agent was connected through, or null for an API key.",
        ),
      },
    }),
  ),
  createdAt: dateTime,
  updatedAt: dateTime,
};

export const WebhookSchema = component("Webhook", t.Object(WEBHOOK_FIELDS));

export const WebhookWithSecretSchema = t.Object({
  ...WEBHOOK_FIELDS,
  secret: t.String(),
});

export const WebhookSecretSchema = t.Object({ secret: t.String() });

export const WebhookDeliverySchema = component(
  "WebhookDelivery",
  t.Object({
    id: t.String(),
    eventId: t.String(),
    type: literalUnion([...WEBHOOK_EVENTS, WEBHOOK_TEST_EVENT]),
    entity: t.Nullable(
      t.Object({ type: literalUnion(["TASK", "PROJECT"]), id: t.String() }),
    ),
    status: literalUnion(["pending", "delivered", "failed"]),
    attempts: t.Array(
      t.Object({
        at: dateTime,
        status: t.Nullable(count),
        error: t.Nullable(literalUnion(WEBHOOK_ATTEMPT_ERRORS)),
        ms: count,
      }),
    ),
    nextAttemptAt: nullableDateTime,
    createdAt: dateTime,
  }),
);

export const WebhookDeliveryPageSchema = offsetPageSchema(
  WebhookDeliverySchema,
);
