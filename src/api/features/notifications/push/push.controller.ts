import { Elysia, t } from "elysia";
import { preferencesBody } from "@/api/features/notifications/notifications.controller";
import {
  NotificationPreferencesSchema,
  PushTestSchema,
} from "@/api/features/notifications/notifications.schemas";
import { updatePreferences } from "@/api/features/notifications/preferences.service";
import {
  deletePushSubscription,
  PushChannelOffError,
  PushEndpointRefusedError,
  pushSubscriptionState,
  savePushSubscription,
  sendTestPush,
} from "@/api/features/notifications/push/push.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import prisma from "@/api/lib/prisma";
import { nullableString } from "@/api/lib/response-schemas";
import config from "@/config";
import { DEFAULT_PUSH_KINDS } from "@/shared/notifications";

// Web Push subscriptions (fazer-ai/projects#705, docs/notifications.md, "Web Push"). A browser is the
// person's own and only a browser subscribes, so these routes take the web session and nothing else
// (`requireSessionScope`): an API key has no service worker to receive a push with. Both writes are
// idempotent by nature (one row per endpoint), so they take no Idempotency-Key.

const ENDPOINT_MAX = 2048;

const Endpoint = t.String({ minLength: 1, maxLength: ENDPOINT_MAX });

const channelOff = () => ({
  error: translate(
    "errors.pushOff",
    "Web Push is not configured on this server.",
  ),
});

export const pushController = new Elysia({
  prefix: "/v1",
  tags: ["Notifications"],
})
  .use(authPlugin)
  .get(
    "/me/push",
    async ({ requirePrincipal, query }) => {
      const principal = await requirePrincipal();
      const push = config.push;
      const state = await pushSubscriptionState(
        principal.user.id,
        query.endpoint ?? null,
      );
      return {
        enabled: push !== null,
        publicKey: push?.publicKey ?? null,
        ...state,
      };
    },
    {
      requireSessionScope: "read",
      query: t.Object({
        endpoint: t.Optional({
          ...Endpoint,
          description: docText(
            "openapi.push.readWhetherWebPushIsOn.endpoint",
            "Endpoint of the browser's own push subscription. Provide it to check whether the subscription belongs to the signed-in account and whether it was disabled.",
          ),
        }),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.push.readWhetherWebPushIsOn.summary",
            "Read whether Web Push is on, and for this browser",
          ),
          docText(
            "openapi.push.readWhetherWebPushIsOn.description",
            "Checks whether the server offers Web Push and can check the current browser's subscription. Subscribe again to reactivate a subscription disabled after five consecutive delivery failures.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.push.webPushHereAndFor",
              "`enabled` indicates whether Web Push is configured. `publicKey` is the VAPID key used to subscribe, or null when Web Push is off. `subscribed` indicates whether the endpoint belongs to the signed-in account, and `disabled` whether that subscription has been disabled. Both subscription flags are false when no endpoint is supplied.",
            ),
            t.Object({
              subscribed: t.Boolean(),
              disabled: t.Boolean(),
              enabled: t.Boolean(),
              publicKey: nullableString,
            }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .put(
    "/me/push-subscription",
    async ({ requirePrincipal, body, headers, set }) => {
      const principal = await requirePrincipal();
      const userId = principal.user.id;
      try {
        return await prisma.$transaction(async (tx) => {
          await savePushSubscription(tx, userId, {
            endpoint: body.endpoint,
            p256dh: body.keys.p256dh,
            auth: body.keys.auth,
            userAgent: headers["user-agent"]?.slice(0, 512) ?? null,
            acceptLanguage: headers["accept-language"] ?? null,
          });
          // NOTE: a browser turning push on for someone who keeps no event they are offered on push
          // yet starts with reminders and mentions; someone who already chose keeps their choice.
          await updatePreferences(tx, userId, {
            pushDefaultsIfEmpty: DEFAULT_PUSH_KINDS,
          });
          return {
            subscribed: true,
            preferences: await preferencesBody(userId, tx),
          };
        });
      } catch (error) {
        if (error instanceof PushChannelOffError) {
          set.status = 409;
          return channelOff();
        }
        if (error instanceof PushEndpointRefusedError) {
          set.status = 422;
          return {
            error: translate(
              "errors.pushEndpointRefused",
              "This push service is not one this server delivers to.",
            ),
          };
        }
        throw error;
      }
    },
    {
      requireSessionScope: "write",
      body: t.Object(
        {
          endpoint: {
            ...Endpoint,
            description: docText(
              "openapi.push.subscribeThisBrowserToWebPush.endpoint",
              "Endpoint from the browser's `PushSubscription` serialized with `toJSON()`. Use an endpoint from a push service this server delivers to.",
            ),
          },
          keys: t.Object(
            {
              p256dh: t.String({ minLength: 1, maxLength: 256 }),
              auth: t.String({ minLength: 1, maxLength: 128 }),
            },
            { additionalProperties: true },
          ),
        },
        { additionalProperties: true },
      ),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.push.subscribeThisBrowserToWebPush.summary",
            "Subscribe this browser to Web Push",
          ),
          docText(
            "openapi.push.subscribeThisBrowserToWebPush.description",
            "Subscribes the browser to Web Push, transferring its subscription to the signed-in account if needed and reactivating it after delivery failures. Notifications use `Accept-Language`. If no events are enabled for push, subscribing turns on reminders and mentions.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.push.subscribedWithThePreferencesAfter",
              "Returns `subscribed: true` and the account's updated `preferences`.",
            ),
            t.Object({
              subscribed: t.Boolean(),
              preferences: NotificationPreferencesSchema,
            }),
          ),
        }),
      },
      response: errors(401, 403, 409, 422, 503),
    },
  )
  .delete(
    "/me/push-subscription",
    async ({ getAuthUser, body, set }) => {
      // NOTE: fazer-ai/projects#887. The browser's subscription is the person's, not the organization's:
      // signing out from a suspended organization's notice still removes it, so the device stops
      // getting the person's pushes of every organization. `requireSessionPerson` admits the session
      // without the page's organization, which a suspension refuses, and still resolves a Bearer
      // credential before refusing it (Codex r9 and r10 on #895).
      // NOTE: the session is read again here, and one revoked since the guard's read (a password reset,
      // a deactivation) is the ordinary 401, not a 500 (Codex r31 on #895).
      const user = await getAuthUser();
      if (!user) {
        set.status = 401;
        return { error: translate("errors.unauthorized", "Unauthorized") };
      }
      await prisma.$transaction((tx) =>
        deletePushSubscription(tx, user.id, body.endpoint),
      );
      return { subscribed: false };
    },
    {
      requireSessionPerson: true,
      body: t.Object({ endpoint: Endpoint }, { additionalProperties: true }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.push.unsubscribeThisBrowserFromWebPush.summary",
            "Unsubscribe this browser from Web Push",
          ),
          docText(
            "openapi.push.unsubscribeThisBrowserFromWebPush.description",
            "Removes the subscription with this `endpoint` when it is mine; someone else's, or one that does not exist, changes nothing. Answers `{ subscribed: false }`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.push.notSubscribed", "Not subscribed."),
            t.Object({ subscribed: t.Boolean() }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/me/push/test",
    async ({ requirePrincipal, body, set }) => {
      const principal = await requirePrincipal();
      try {
        const results = await sendTestPush(
          principal.user.id,
          body?.endpoint ?? null,
          new Date(),
        );
        return { results };
      } catch (error) {
        if (error instanceof PushChannelOffError) {
          set.status = 409;
          return channelOff();
        }
        throw error;
      }
    },
    {
      // NOTE: fazer-ai/projects#1129. A person's own test from Settings → Notifications: only the
      // session, like the subscription it tests. Every request to a push service is bounded by
      // PUSH_REQUEST_TIMEOUT_MS and all go at once, so the answer comes well inside Bun's 30 s idle
      // timeout.
      requireSessionScope: "write",
      body: t.Optional(
        t.Object(
          { endpoint: t.Optional(Endpoint) },
          { additionalProperties: true },
        ),
      ),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.push.sendATestPushToMyBrowsers.summary",
            "Send a test push to my browsers",
          ),
          docText(
            "openapi.push.sendATestPushToMyBrowsers.description",
            "One push to every enabled browser of mine, with what the push service answered for each: `sent`, `gone` (the browser dropped the subscription, which is deleted), `failed`, or `disabled` (that failure was the fifth in a row). `endpoint`, optional, marks this browser in the answer (`thisBrowser`). An empty list when I have no enabled browser.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.push.sendATestPushToMyBrowsers.ok",
              "The result for each browser.",
            ),
            PushTestSchema,
          ),
        }),
      },
      response: errors(401, 403, 409, 503),
    },
  );
