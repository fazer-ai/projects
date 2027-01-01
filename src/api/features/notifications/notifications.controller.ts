import { type Context, Elysia, t } from "elysia";
import type { NotificationKind } from "@/../generated/prisma/client";
import {
  MAX_PAGINATION_OFFSET,
  visibilityUserIdOf,
} from "@/api/features/core/principals/principals.service";
import {
  NotificationPreferencesSchema,
  NotificationsPageSchema,
} from "@/api/features/notifications/notifications.schemas";
import {
  announceTo,
  archiveNotifications,
  countUnread,
  listNotifications,
  markRead,
  markUnread,
  NOTIFICATIONS_DEFAULT_LIMIT,
  NOTIFICATIONS_MAX_LIMIT,
  notificationCursor,
} from "@/api/features/notifications/notifications.service";
import {
  offeredTo,
  preferencesFor,
  updatePreferences,
  viewOf,
} from "@/api/features/notifications/preferences.service";
import {
  type ProjectViewer,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import { authPlugin, type Principal } from "@/api/lib/auth";
import { clock } from "@/api/lib/clock";
import { LOCALES, type Locale, translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import { isMailEnabled } from "@/api/lib/mail";
import {
  doc,
  docText,
  errors,
  fieldDescriptions,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { count } from "@/api/lib/response-schemas";
import type { TransactionClient } from "@/api/lib/tx";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import {
  hasEmail,
  NOTIFICATION_EVENT_KINDS,
  NOTIFICATION_KINDS,
  NOTIFICATIONS_WRITE_MAX_IDS,
} from "@/shared/notifications";

// The Inbox (docs/notifications.md): a person's web notifications, newest first, with the unread
// count the header bell shows, and the preferences that decide which events reach which channel.
// An agent reads and writes its owner's, like everything else it sees (`visibilityUserIdOf`), so a
// person's MCP session and their browser see the same Inbox, less whatever the credential cannot
// see (`viewerOf`: a key without the `admin` scope does not read other people's private projects).

const now = () => new Date(clock.now().epochMilliseconds);

const IdList = t.Array(t.String({ pattern: ID_PATTERN }), {
  minItems: 1,
  maxItems: NOTIFICATIONS_WRITE_MAX_IDS,
});

// NOTE: `unread`, then a comma-separated `kind` list, then `archived`. A kind the API does not know
// is a 422 naming it, not an empty list that looks like "no notifications of that kind".
function parseKinds(raw: string | undefined): NotificationKind[] | null {
  if (raw === undefined || raw.trim() === "") return [];
  const kinds = raw.split(",").map((kind) => kind.trim());
  for (const kind of kinds) {
    if (!(NOTIFICATION_KINDS as readonly string[]).includes(kind)) return null;
  }
  return kinds as NotificationKind[];
}

interface WriteContext {
  principal: Principal;
  request: Request;
  headers: Record<string, string | undefined>;
  body: unknown;
  set: Context["set"];
}

async function inboxWrite<T>(
  ctx: WriteContext,
  run: (tx: TransactionClient, viewer: ProjectViewer) => Promise<T>,
) {
  const viewer = viewerOf(ctx.principal);
  const owner = viewer.visibleAs;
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
    run: async (tx) => ({ status: 200, body: await run(tx, viewer) }),
  });
  ctx.set.status = result.status;
  if (result.replayed) ctx.set.headers["idempotent-replayed"] = "true";
  else if (result.status < 300) announceTo(viewer.orgId, owner);
  return result.body;
}

// NOTE: `ids`, a comma-separated list of at most a page of ids, so a tab can read the very
// notifications a `notifications.changed` named without paging over an Inbox another tab may be
// changing (fazer-ai/projects#186, Codex r5 on #189). A malformed one is a 422; one out of range is
// left out, like `idsOf`, since no row can have it.
function parseIdList(raw: string | undefined): bigint[] | undefined | null {
  if (raw === undefined) return undefined;
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length > NOTIFICATIONS_MAX_LIMIT) return null;
  if (parts.some((part) => !/^[0-9]{1,40}$/.test(part))) return null;
  return idsOf(parts);
}

function cursorOf(raw: string | undefined): bigint | undefined {
  return raw === undefined ? undefined : notificationCursor(raw);
}

function idsOf(raw: readonly string[]): bigint[] {
  return raw.flatMap((value) => {
    const id = parseId(value);
    return id === null ? [] : [id];
  });
}

const PreferencesBody = t.Object(
  {
    channels: t.Optional(
      t.Object(
        Object.fromEntries(
          NOTIFICATION_EVENT_KINDS.map((kind) => [
            kind,
            t.Optional(
              t.Object(
                {
                  web: t.Optional(t.Boolean()),
                  push: t.Optional(t.Boolean()),
                  // NOTE: fazer-ai/projects#1374. Only on a kind that has an email.
                  ...(hasEmail(kind) ? { email: t.Optional(t.Boolean()) } : {}),
                },
                { additionalProperties: false },
              ),
            ),
          ]),
        ),
        { additionalProperties: false },
      ),
    ),
    // NOTE: fazer-ai/projects#1377. The language of the notification emails: a screen sends its own.
    locale: t.Optional(literalUnion(LOCALES)),
  },
  { additionalProperties: false },
);

export async function preferencesBody(
  owner: bigint,
  client?: TransactionClient,
) {
  return {
    ...viewOf(
      await preferencesFor(owner, client),
      await offeredTo(owner, client),
    ),
    // NOTE: fazer-ai/projects#1374. Whether this server sends email at all: the screen offers the email
    // switch only then. A choice made while it was off is kept, as push's is.
    available: { email: isMailEnabled() },
  };
}

export interface PreferencesChange {
  channels?: Partial<
    Record<
      (typeof NOTIFICATION_EVENT_KINDS)[number],
      { web?: boolean; push?: boolean; email?: boolean }
    >
  >;
  locale?: Locale;
}

// NOTE: The PATCH of a person's preferences, shared by REST and the MCP tool, inside the caller's
// transaction.
export async function changePreferences(
  tx: TransactionClient,
  owner: bigint,
  change: PreferencesChange,
) {
  await updatePreferences(tx, owner, {
    ...(change.channels ? { channels: change.channels } : {}),
    ...(change.locale ? { locale: change.locale } : {}),
  });
  return preferencesBody(owner, tx);
}

export const notificationsController = new Elysia({
  prefix: "/v1",
  tags: ["Notifications"],
})
  .use(authPlugin)
  .get(
    "/notifications",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      const kinds = parseKinds(query.kind);
      if (kinds === null) {
        set.status = 422;
        return {
          error: translate(
            "errors.notificationKindUnknown",
            "kind must be a comma-separated list of mention, assignment, agent_created, comment, reminder, review, merged, export_request, bug_report, bug_report_update, storage_threshold, auth_burst",
          ),
        };
      }
      const ids = parseIdList(query.ids);
      if (ids === null) {
        set.status = 422;
        return {
          error: translate(
            "errors.notificationIdsInvalid",
            "ids must be a comma-separated list of at most {{max}} ids",
            { max: NOTIFICATIONS_MAX_LIMIT },
          ),
        };
      }
      if (
        query.unreadFirst &&
        (query.before !== undefined || query.through !== undefined)
      ) {
        set.status = 422;
        return {
          error: translate(
            "errors.notificationCursorUnreadFirst",
            "before and through follow the newest-first order, so they do not combine with unreadFirst",
          ),
        };
      }
      if (query.grouped && (query.unreadFirst || query.through !== undefined)) {
        set.status = 422;
        return {
          error: translate(
            "errors.notificationGroupedOrder",
            "grouped lists the newest rows first, so it does not combine with unreadFirst or through",
          ),
        };
      }
      return listNotifications(
        viewerOf(principal),
        {
          grouped: query.grouped,
          unread: query.unread,
          ids,
          archived: query.archived,
          kinds,
          unreadFirst: query.unreadFirst,
          before: cursorOf(query.before),
          through: cursorOf(query.through),
          limit: query.limit ?? NOTIFICATIONS_DEFAULT_LIMIT,
          offset: query.offset ?? 0,
        },
        // NOTE: fazer-ai/projects#1251. The start of a bug report and its link, and the details of a burst
        // of attempts (fazer-ai/projects#1671), only for an instance operator's session (`requireOperator`).
        {
          asOperator:
            principal.via === "WEB" && principal.user.role === "ADMIN",
        },
      );
    },
    {
      requireScope: "read",
      query: t.Object({
        unread: t.Optional(t.BooleanString()),
        kind: t.Optional(t.String({ maxLength: 200 })),
        archived: t.Optional(t.BooleanString()),
        unreadFirst: t.Optional(t.BooleanString()),
        grouped: t.Optional(t.BooleanString()),
        ids: t.Optional(t.String({ maxLength: NOTIFICATIONS_MAX_LIMIT * 41 })),
        before: t.Optional(
          t.String({
            pattern: "^[0-9]{1,40}$",
            description: docText(
              "openapi.notifications.listMyNotifications.before",
              "Pass the previous page’s `nextCursor` as `before` to continue below that page without skipping or repeating notifications as new ones arrive. Use `offset` instead with `unreadFirst=true`, which disallows `before` and `through`.",
            ),
          }),
        ),
        through: t.Optional(
          t.String({
            pattern: "^[0-9]{1,40}$",
            description: docText(
              "openapi.notifications.listMyNotifications.through",
              "Refresh the list from the newest notification through this ID, inclusive.",
            ),
          }),
        ),
        limit: t.Optional(
          t.Numeric({
            minimum: 1,
            maximum: NOTIFICATIONS_MAX_LIMIT,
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
        ...fieldDescriptions({
          query: {
            unread: docText(
              "openapi.notifications.listMyNotifications.unread",
              "`true` lists only the unread notifications.",
            ),
            kind: docText(
              "openapi.notifications.listMyNotifications.kind",
              "A comma-separated list of kinds, such as `mention,assignment`. An unknown kind answers 422.",
            ),
            archived: docText(
              "openapi.notifications.listMyNotifications.archived",
              "`true` lists only the archived notifications, which are left out otherwise.",
            ),
            unreadFirst: docText(
              "openapi.notifications.listMyNotifications.unreadFirst",
              "`true` puts the unread notifications before the read ones, each group newest first.",
            ),
            grouped: docText(
              "openapi.notifications.listMyNotifications.grouped",
              "`true` lists one row per task: its unread notifications together, and the ones read together as one. Counts, `limit` and `nextCursor` then count rows, and `ids` returns the whole rows that hold them. It does not combine with `unreadFirst` or `through`.",
            ),
            ids: docText(
              "openapi.notifications.listMyNotifications.ids",
              "A comma-separated list of at most {{max}} notification IDs, to read just those. A longer list answers 422.",
              { max: NOTIFICATIONS_MAX_LIMIT },
            ),
          },
        }),
        ...doc(
          docText(
            "openapi.notifications.listMyNotifications.summary",
            "List my notifications",
          ),
          docText(
            "openapi.notifications.listMyNotifications.description",
            "Lists the caller’s web notifications, newest first by default. An agent sees its owner’s notifications. Notifications about tasks or projects the caller cannot open are excluded from the list and counts.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.notifications.aPageOfNotifications",
              "Returns `{ data, total, unread, kindUnread, limit, offset, nextCursor }`. `total` counts all matches before pagination, `unread` counts all unread inbox notifications, and `kindUnread` counts unread notifications for the requested kinds or all kinds if none are specified. `nextCursor` is null at the end of the list or with `unreadFirst=true`. Each notification’s `path` opens its destination in the app, and `task`, `project`, `excerpt` and `dueAt` reflect the values at creation time. `actor` identifies who triggered the notification and includes `owner` for an agent. An `export_request` opens `/settings/export-import?scope=personal` and carries `exportRequest: { reason, deletionDueAt, organization }`, with reason `manual` or `deletion`. A `bug_report` (an instance operator is told of a new bug report) carries `bugReport: { id, excerpt }`. Its `path` (`/admin/bug-reports?report=<id>`) and `excerpt` (the start of the report) come only to an instance operator's session, and are null otherwise. A `bug_report_update` (news on a report of the caller's own) carries `bugReportUpdate: { id, status, version, reply, excerpt }`: the new status if it changed, the version that fixed it, whether a reply came, and the start of that reply or of the report. An `auth_burst` (an instance operator is told that one address made many sign-in attempts) carries `authBurst: { ip, attempts, kinds, since, until }`, only to an instance operator's session. Review notifications carry `review.event`, the request ID and parties if recorded, and the current nudge state for a stalled request. If `review.nudge` is `told_today`, wait until `review.nudgeAvailableAt` to nudge again. With `grouped=true`, a row of several notifications is its newest one with a `group`: how many it holds, their `ids`, who acted, the `path` of its oldest comment, the notifications to list as `items` and how many comments were left out. `group` is null otherwise.",
            ),
            NotificationsPageSchema,
          ),
        }),
      },
      response: errors(401, 403, 422, 503),
    },
  )
  .get(
    "/notifications/counts",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return countUnread(viewerOf(principal));
    },
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.notifications.countMyUnreadNotifications.summary",
            "Count my unread notifications",
          ),
          docText(
            "openapi.notifications.countMyUnreadNotifications.description",
            "Unread means not read and not archived. `unread` counts notifications, and `unreadGrouped`, what the header bell shows, counts the unread ones of a task as one.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.notifications.theUnreadCount",
              "The unread counts.",
            ),
            t.Object({ unread: count, unreadGrouped: count }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/notifications/read",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      if ((body.all === true) === (body.ids !== undefined)) {
        set.status = 422;
        return {
          error: translate(
            "errors.notificationReadTarget",
            "Send either ids or all: true",
          ),
        };
      }
      return inboxWrite(
        { principal, request, headers, body, set },
        (tx, viewer) =>
          markRead(
            tx,
            viewer,
            body.all === true
              ? {
                  all: true,
                  kinds: body.kinds as NotificationKind[] | undefined,
                }
              : { ids: idsOf(body.ids ?? []) },
            now(),
          ),
      );
    },
    {
      requireScope: "write",
      body: t.Object(
        {
          ids: t.Optional(IdList),
          all: t.Optional(t.Boolean()),
          kinds: t.Optional(
            t.Array(literalUnion(NOTIFICATION_KINDS), {
              minItems: 1,
              maxItems: NOTIFICATION_KINDS.length,
              description: docText(
                "openapi.notifications.markNotificationsRead.kinds",
                "With `{ all: true }`, mark only unread notifications of these kinds. Ignored when `ids` is supplied.",
              ),
            }),
          ),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...doc(
          docText(
            "openapi.notifications.markNotificationsRead.summary",
            "Mark notifications read",
          ),
          docText(
            "openapi.notifications.markNotificationsRead.description",
            "Marks selected notifications or all matching unread notifications as read and updates the caller’s other tabs. Repeating the operation preserves the original read time.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.notifications.markNotificationsRead.result",
              "Returns `{ updated, unread }` with the number changed and the unread count after the update.",
            ),
            t.Object({ updated: count, unread: count }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 409, 422, 503),
    },
  )
  .post(
    "/notifications/unread",
    async ({ requirePrincipal, body, set, headers, request }) =>
      inboxWrite(
        {
          principal: await requirePrincipal(),
          request,
          headers,
          body,
          set,
        },
        (tx, viewer) => markUnread(tx, viewer, idsOf(body.ids)),
      ),
    {
      requireScope: "write",
      body: t.Object({ ids: IdList }, { additionalProperties: false }),
      detail: {
        ...doc(
          docText(
            "openapi.notifications.markNotificationsUnread.summary",
            "Mark notifications unread",
          ),
          docText(
            "openapi.notifications.markNotificationsUnread.description",
            "Marks selected notifications as unread again and updates the caller’s other tabs. Nothing is delivered again, and archived notifications are ignored.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.notifications.markNotificationsUnread.result",
              "Returns `{ updated, unread }` with the number changed and the unread count after the update.",
            ),
            t.Object({ updated: count, unread: count }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 409, 422, 503),
    },
  )
  .post(
    "/notifications/archive",
    async ({ requirePrincipal, body, set, headers, request }) =>
      inboxWrite(
        {
          principal: await requirePrincipal(),
          request,
          headers,
          body,
          set,
        },
        (tx, viewer) =>
          archiveNotifications(tx, viewer, idsOf(body.ids), now()),
      ),
    {
      requireScope: "write",
      body: t.Object({ ids: IdList }, { additionalProperties: false }),
      detail: {
        ...doc(
          docText(
            "openapi.notifications.archiveNotifications.summary",
            "Archive notifications",
          ),
          docText(
            "openapi.notifications.archiveNotifications.description",
            "Archives notifications and marks them as read. Use `archived=true` when listing notifications to see archived items.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.notifications.howManyChangedAndThe",
              "How many changed, and the unread count.",
            ),
            t.Object({ updated: count, unread: count }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 409, 422, 503),
    },
  )
  .get(
    "/me/notification-preferences",
    async ({ requirePrincipal }) =>
      preferencesBody(visibilityUserIdOf(await requirePrincipal())),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.notifications.readMyNotificationPreferences.summary",
            "Read my notification preferences",
          ),
          docText(
            "openapi.notifications.readMyNotificationPreferences.description",
            "Reads notification preferences for each event. By default, all events generate web notifications. Web Push is off by default and requires both server configuration and activation in the receiving browser (`GET /me/push`), and email is off by default.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.notifications.thePreferences",
              "Returns `{ locale, channels: { <kind>: { web, push, email } }, available: { email } }`, with a flag for each delivery channel of each event kind (`bug_report` and `auth_burst` have no `email`). `locale` is the language of the emails and of the heading an agent of the person writes into a task it merges (with none saved, that heading follows the request, and `GET /me` answers `locale: null`), and `available.email` tells whether this server sends email.",
            ),
            NotificationPreferencesSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .patch(
    "/me/notification-preferences",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const owner = visibilityUserIdOf(principal);
      const result = await withRequestIdempotency({
        principalUserId: principal.user.id,
        orgId: principal.orgId,
        actorKeyId: principal.keyId,
        actorOAuthClientId: principal.oauthClientId ?? null,
        method: request.method,
        path: new URL(request.url).pathname,
        idempotencyKey: headers["idempotency-key"] ?? null,
        body,
        translate,
        // NOTE: The answer is built inside the transaction and recorded by the ledger, so a replay
        // returns this response byte for byte (docs/api.md), not whatever the preferences are by then.
        run: async (tx) => ({
          status: 200,
          body: await changePreferences(tx, owner, body),
        }),
      });
      set.status = result.status;
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      return result.body;
    },
    {
      requireScope: "write",
      body: PreferencesBody,
      detail: {
        ...doc(
          docText(
            "openapi.notifications.changeMyNotificationPreferences.summary",
            "Change my notification preferences",
          ),
          docText(
            "openapi.notifications.changeMyNotificationPreferences.description",
            "Updates the caller's notification preferences and preserves the settings for any event or channel omitted from the request. Turning email off for an event cancels the emails still waiting to go. `locale` sets the language of the emails and of the heading an agent of the person writes into a task it merges.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.notifications.thePreferencesAfterTheChange",
              "The preferences after the change.",
            ),
            NotificationPreferencesSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 409, 422, 503),
    },
  );
