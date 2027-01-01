import { Type } from "@sinclair/typebox";
import type { NotificationKind } from "@/../generated/prisma/client";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { reachesOperatorTools } from "@/api/features/mcp/mcp.server";
import {
  IdArg,
  IdListArg,
  requireTaskToolId,
  requireToolId,
  toolId,
} from "@/api/features/mcp/tools/args";
import {
  defineTool,
  McpToolError,
  writeClient,
} from "@/api/features/mcp/tools/define";
import { TaskIdArg } from "@/api/features/mcp/tools/tasks";
import {
  changePreferences,
  preferencesBody,
} from "@/api/features/notifications/notifications.controller";
import {
  announceTo,
  archiveNotifications,
  listNotifications,
  markRead,
  markUnread,
  NOTIFICATIONS_DEFAULT_LIMIT,
  NOTIFICATIONS_MAX_LIMIT,
  notificationCursor,
} from "@/api/features/notifications/notifications.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  addReminder,
  listReminders,
  ReminderNotFoundError,
  ReminderRuleError,
  removeReminder,
  updateReminder,
} from "@/api/features/tasks/reminders/reminders.service";
import {
  actorOf,
  authorizeTasks,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import { clock } from "@/api/lib/clock";
import { LOCALES, translate } from "@/api/lib/i18n";
import { literalUnion } from "@/shared/literal-union";
import {
  hasEmail,
  NOTIFICATION_EVENT_KINDS,
  NOTIFICATION_KINDS,
  NOTIFICATIONS_WRITE_MAX_IDS,
} from "@/shared/notifications";

// NOTE: The Inbox and reminders over MCP (fazer-ai/projects#88), each the REST route of the same name
// through another door: the same service, the same serializer, the same owner (an agent's Inbox is
// its owner's).

const now = () => new Date(clock.now().epochMilliseconds);

// NOTE: an id that names no notification is ignored, as REST's idsOf does, and that includes one
// past what a bigint column holds: refusing it would leave the valid ids beside it untouched
// (Codex r1 on #592).
function representableIds(values: ReadonlyArray<string | number>): bigint[] {
  return values.flatMap((value) => {
    const id = toolId(value);
    return id === null ? [] : [id];
  });
}

function cursorArg(raw: string | undefined): bigint | undefined {
  return raw === undefined ? undefined : notificationCursor(raw);
}

const NOTIFICATIONS_LIST = defineTool({
  name: "notifications_list",
  description: `Your person's notifications (the web Inbox), newest first: { data, total, unread, kindUnread, limit, offset }. Each is { id, kind, actor, entityType, entityId, path, task, project, excerpt, dueAt, readAt, archivedAt, createdAt }; kind is mention, assignment, agent_created, comment, reminder, review, merged (a task you followed was merged into this one, which you now follow: mergedFrom is { id }, the merged task), export_request (an owner or admin asks you to export your own Pessoal: path is /settings/export-import?scope=personal and exportRequest is { reason, deletionDueAt, organization }, reason manual or deletion), bug_report (an instance operator is told of a new bug report: bugReport is { id, excerpt }, and path, /admin/bug-reports?report=<id>, and excerpt, the start of the report, come only to a key or an OAuth connection that reaches the instance operator's tools, with the admin scope, null otherwise), storage_threshold (an owner or admin is told the organization's attachment storage reached 80%, 95% or 100% of its limit: storage is { threshold, usedBytes, allowedBytes } as they were then, and organization_usage reads them now), auth_burst (an instance operator is told that one address made many sign-in attempts: authBurst is { ip, attempts, kinds, since, until }, null without the admin scope) or bug_report_update (the team answered a bug report of your person's or moved its status: bugReportUpdate is { id, status, version, reply, excerpt }: status is null when only a reply came, version comes with resolved, reply says whether a reply came with it, and excerpt is the start of that reply, null when it is images alone, or of the report when only the status moved. path is /settings/bug-reports?report=<id>, and bug_report_get reads it), and a review one carries review { event }: requested (answer it with task_review_approve or task_review_request_changes), approved, changes_requested, canceled, no_longer_needed, access_lost, reminder (it still waits on you), stalled (one you asked for still waits: task_review_nudge tells the approver again) or nudged; review.id is the request's id, review.approver and review.requestedBy are who it is with and who asked ({ id, handle, name }), and on stalled review.nudge says whether task_review_nudge can go now: available, told_today (the approver already heard today, so it would be a conflict until review.nudgeAvailableAt, the start of their next day) or null once that request is over. path is the in-app address with the place inside it: /t/<id>#c-<commentId> (a comment, a mention in one, changes requested), /t/<id>#descricao (a mention in the description), /t/<id>#revisao (the other review events), /t/<id> (the rest), /p/<id>#c-<commentId> (a comment on a project). \`unread: true\` keeps the unread ones, \`kinds\` filters, \`archived: true\` lists only the archived ones, \`unreadFirst: true\` puts the unread ones before the read ones (each newest first). \`unread\` in the answer is always the whole unread count; \`kindUnread\` is the unread count of the \`kinds\` asked for (the whole one without \`kinds\`). A notification about a task or project you cannot open, the trash included, is neither listed nor counted. Paginated: \`limit\` (default ${NOTIFICATIONS_DEFAULT_LIMIT}, at most ${NOTIFICATIONS_MAX_LIMIT}); to read on, pass the answer's \`nextCursor\` as \`before\` (null when nothing lies below the page), which neither repeats nor skips a notification that arrived in between, as \`offset\` does. \`through\` (an id) reads from the newest down to that one, included. With \`unreadFirst: true\` the answer has no cursor and neither \`before\` nor \`through\` is accepted: read on with \`offset\`. \`grouped: true\` lists one row per task, as the web Inbox does: the unread notifications of a task are one row, and the ones read together stay one. A row of several is its newest notification with group: { count, ids, actors, path, items, moreComments } (ids are all of them, to pass to notifications_read, notifications_unread or notifications_archive; path leads to its oldest comment; items are the ones worth listing and moreComments how many comments were left out), and group is null on any other. The counts, \`limit\` and \`nextCursor\` then count rows; it combines with neither \`unreadFirst\` nor \`through\`.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    unread: Type.Optional(Type.Boolean()),
    kinds: Type.Optional(
      Type.Array(literalUnion(NOTIFICATION_KINDS), {
        maxItems: NOTIFICATION_KINDS.length,
      }),
    ),
    archived: Type.Optional(Type.Boolean()),
    unreadFirst: Type.Optional(Type.Boolean()),
    grouped: Type.Optional(Type.Boolean()),
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: NOTIFICATIONS_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    ),
    before: Type.Optional(Type.String({ pattern: "^[0-9]{1,40}$" })),
    through: Type.Optional(Type.String({ pattern: "^[0-9]{1,40}$" })),
  }),
  handler: async (args, { principal }) => {
    // NOTE: a cursor follows the newest-first order (fazer-ai/projects#974), as on REST.
    if (
      args.unreadFirst &&
      (args.before !== undefined || args.through !== undefined)
    )
      throw new McpToolError(
        "invalid_arguments",
        translate(
          "errors.notificationCursorUnreadFirst",
          "before and through follow the newest-first order, so they do not combine with unreadFirst",
        ),
      );
    if (args.grouped && (args.unreadFirst || args.through !== undefined))
      throw new McpToolError(
        "invalid_arguments",
        translate(
          "errors.notificationGroupedOrder",
          "grouped lists the newest rows first, so it does not combine with unreadFirst or through",
        ),
      );
    return listNotifications(
      viewerOf(principal),
      {
        grouped: args.grouped,
        unread: args.unread,
        archived: args.archived,
        kinds: args.kinds as NotificationKind[] | undefined,
        unreadFirst: args.unreadFirst,
        before: cursorArg(args.before),
        through: cursorArg(args.through),
        limit: args.limit ?? NOTIFICATIONS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      },
      // NOTE: fazer-ai/projects#1251. The start of a bug report and its link, and the details of a burst
      // of attempts (fazer-ai/projects#1671), only for a credential that reads as the instance operator's, with the `admin` scope in effect (`operatorOnly` and
      // `scope: "admin"`, as bug_report_admin_get).
      {
        asOperator:
          reachesOperatorTools(principal) && principal.scopes.includes("admin"),
      },
    );
  },
});

const NOTIFICATIONS_READ = defineTool({
  name: "notifications_read",
  description:
    "Mark notifications read: `ids` marks those, `all: true` every unread one (send exactly one of the two); `kinds` with `all: true` marks every unread one of those kinds only. Idempotent: one already read keeps when it was first read, an id that is not yours is ignored. Returns { updated, unread }: how many changed and the unread count after.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    ids: Type.Optional(
      IdListArg("Notification ids, as listed.", NOTIFICATIONS_WRITE_MAX_IDS),
    ),
    all: Type.Optional(Type.Boolean()),
    kinds: Type.Optional(
      Type.Array(literalUnion(NOTIFICATION_KINDS), {
        minItems: 1,
        maxItems: NOTIFICATION_KINDS.length,
      }),
    ),
  }),
  handler: async (args, context) => {
    if ((args.all === true) === (args.ids !== undefined)) {
      throw new McpToolError(
        "invalid_arguments",
        "Send either ids or all: true",
      );
    }
    const ids = representableIds(args.ids ?? []);
    return markRead(
      writeClient(context),
      viewerOf(context.principal),
      args.all === true
        ? { all: true, kinds: args.kinds as NotificationKind[] | undefined }
        : { ids },
      now(),
    );
  },
  // NOTE: After the commit (fresh or replayed): the person's open tabs reread their count.
  present: async (recorded, { principal }) => {
    announceTo(principal.orgId, visibilityUserIdOf(principal));
    return recorded;
  },
});

const NOTIFICATIONS_UNREAD = defineTool({
  name: "notifications_unread",
  description:
    "Mark notifications unread again: they count on the bell once more, in the same place of the list, and nothing is delivered again. Idempotent; an archived one or an id that is not yours is ignored. Returns { updated, unread }: how many changed and the unread count after. Same as POST /api/v1/notifications/unread.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    ids: Type.Array(IdArg("A notification id, as listed."), {
      minItems: 1,
      maxItems: NOTIFICATIONS_WRITE_MAX_IDS,
    }),
  }),
  handler: async (args, context) =>
    markUnread(
      writeClient(context),
      viewerOf(context.principal),
      representableIds(args.ids),
    ),
  present: async (recorded, { principal }) => {
    announceTo(principal.orgId, visibilityUserIdOf(principal));
    return recorded;
  },
});

const NOTIFICATIONS_ARCHIVE = defineTool({
  name: "notifications_archive",
  description:
    "Archive notifications: they leave the list (notifications_list with archived: true still lists them), marked read on the way. Idempotent; an id that is not yours is ignored. Returns { updated, unread }. Same as POST /api/v1/notifications/archive.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    ids: Type.Array(IdArg("A notification id, as listed."), {
      minItems: 1,
      maxItems: NOTIFICATIONS_WRITE_MAX_IDS,
    }),
  }),
  handler: async (args, context) =>
    archiveNotifications(
      writeClient(context),
      viewerOf(context.principal),
      representableIds(args.ids),
      now(),
    ),
  present: async (recorded, { principal }) => {
    announceTo(principal.orgId, visibilityUserIdOf(principal));
    return recorded;
  },
});

const PREFERENCES_SHAPE =
  "{ locale, channels: { <event>: { web, push, email } }, available: { email } }: per event, whether it reaches the web notifications, Web Push (only the browsers where the person turned it on, on a server with Web Push configured) and email (off by default, and only on a server that sends email, available.email; bug_report and auth_burst have none). News on one task within five minutes goes in one email, without what was already read; a reminder goes at once. locale is the language of the emails and of the heading an agent of the person writes into a task it merges (with none saved, that heading follows the request, and whoami answers locale null)";

const NOTIFICATION_PREFERENCES_GET = defineTool({
  name: "notification_preferences_get",
  description: `Your person's notification preferences (an agent reads its owner's): ${PREFERENCES_SHAPE}. Same answer as GET /api/v1/me/notification-preferences.`,
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) =>
    preferencesBody(visibilityUserIdOf(principal)),
});

const ChannelArg = Type.Object(
  {
    web: Type.Optional(Type.Boolean()),
    push: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

// NOTE: Only a kind that has an email takes it (all but `bug_report` and `auth_burst`).
const ChannelWithEmailArg = Type.Object(
  { ...ChannelArg.properties, email: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
);

const NOTIFICATION_PREFERENCES_UPDATE = defineTool({
  name: "notification_preferences_update",
  description: `Change your person's notification preferences (an agent changes its owner's, the same ones the web app shows). Partial: an event or a channel left out keeps its value. Returns the preferences after the change, ${PREFERENCES_SHAPE}. Same as PATCH /api/v1/me/notification-preferences.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    channels: Type.Optional(
      Type.Object(
        Object.fromEntries(
          NOTIFICATION_EVENT_KINDS.map((kind) => [
            kind,
            Type.Optional(hasEmail(kind) ? ChannelWithEmailArg : ChannelArg),
          ]),
        ),
        {
          additionalProperties: false,
          description: `Per event (${NOTIFICATION_EVENT_KINDS.join(", ")}), whether it reaches the web notifications, Web Push and email. bug_report and auth_burst have no email. Turning email off cancels the emails still waiting to go.`,
        },
      ),
    ),
    locale: Type.Optional(literalUnion(LOCALES)),
  }),
  handler: async (args, context) =>
    changePreferences(
      writeClient(context),
      visibilityUserIdOf(context.principal),
      args,
    ),
});

const taskNotFound = () => new TaskNotFoundError("task");

const TASK_REMINDER_ADD = defineTool({
  name: "task_reminder_add",
  description:
    "Add a reminder to a task. Either `remindAt` (an ISO instant with its offset, in the future: fires once) or `relativeTo` (DUE or START) with `relativeSeconds` (negative is before: -3600 is an hour before the due date), which fires once per occurrence and follows a recurring task to its next date. `userId` names who is reminded (an active person who can see the task); by default your person. It reaches them on the channels they keep for reminders (the web notification Inbox). Returns { created }, with `nextFireAt` and `notFiringBecause` as task_reminders_list gives them.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    remindAt: Type.Optional(Type.String({ maxLength: 40 })),
    relativeTo: Type.Optional(
      Type.Union([Type.Literal("DUE"), Type.Literal("START")]),
    ),
    relativeSeconds: Type.Optional(Type.Integer()),
    userId: Type.Optional(IdArg("Who is reminded: a person's id.")),
  }),
  prepare: async (args, { principal }) => {
    const id = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    await authorizeTasks(actorOf(principal).viewer, [id]);
    return id;
  },
  handler: async (args, context) => ({
    created: await addReminder(
      context.prepared,
      {
        remindAt: args.remindAt,
        relativeTo: args.relativeTo,
        relativeSeconds: args.relativeSeconds,
        userId:
          args.userId === undefined
            ? undefined
            : requireToolId(
                args.userId,
                () => new ReminderRuleError("reminder_recipient"),
              ),
      },
      actorOf(context.principal),
      writeClient(context),
      now(),
      context.changes,
    ),
  }),
});

const TASK_REMINDERS_LIST = defineTool({
  name: "task_reminders_list",
  description:
    "A task's reminders, oldest first: { data: [{ id, taskId, user: { id, handle, name }, kind (ABSOLUTE or RELATIVE), remindAt, relativeTo, relativeSeconds, nextFireAt, notFiringBecause, createdById, createdAt }] }. nextFireAt is when it fires next, null when it will not fire, and then notFiringBecause says why: closed (the task), no_date (the task lacks the date it counts from), past, or already_fired (the moment is ahead, but it already fired for this date). task_reminder_update and task_reminder_remove take the id. Same answer as GET /api/v1/tasks/:id/reminders.",
  mode: "read",
  scope: "read",
  input: Type.Object({ taskId: TaskIdArg }),
  handler: async (args, { principal }) => {
    const reminders = await listReminders(
      viewerOf(principal),
      await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
      now(),
    );
    if (!reminders) throw taskNotFound();
    return { data: reminders };
  },
});

const TASK_REMINDER_REMOVE = defineTool({
  name: "task_reminder_remove",
  description:
    "Remove a reminder from a task (task_reminders_list shows its id): it will not fire again, for any occurrence. Returns { before, after: null }. Same as DELETE /api/v1/tasks/:id/reminders/:reminderId.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    reminderId: IdArg("The reminder's id, as task_reminders_list shows it."),
  }),
  // NOTE: everything is read here, outside the ledger's transaction, and a reminder already gone is
  // `before: null` rather than a refusal: a replay runs prepare too, after the removal, and must
  // answer its recorded result. A fresh call with nothing to remove is refused by the handler.
  prepare: async (args, { principal }) => {
    const id = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    const reminderId = requireToolId(
      args.reminderId,
      () => new ReminderNotFoundError(),
    );
    await authorizeTasks(actorOf(principal).viewer, [id]);
    const before =
      (await listReminders(viewerOf(principal), id, now()))?.find(
        (r) => r.id === reminderId.toString(),
      ) ?? null;
    return { id, reminderId, before };
  },
  handler: async (_args, context) => {
    const { id, reminderId, before } = context.prepared;
    if (!before) throw new ReminderNotFoundError();
    await removeReminder(
      id,
      reminderId,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    );
    return { before, after: null };
  },
});

const TASK_REMINDER_UPDATE = defineTool({
  name: "task_reminder_update",
  description:
    "Change a reminder of a task in place (task_reminders_list shows its id): it keeps its id. Any subset of task_reminder_add's fields: `remindAt` makes it absolute and `relativeTo`/`relativeSeconds` relative, replacing the other shape's; a relative one can change only its anchor or only its offset. `remindAt` must be in the future when sent; `userId` is checked like the add's when it changes. What it had scheduled moves with it, so it never fires at the old moment. Returns { before, after }, with `nextFireAt` and `notFiringBecause` as task_reminders_list gives them. Same as PATCH /api/v1/tasks/:id/reminders/:reminderId.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    reminderId: IdArg("The reminder's id, as task_reminders_list shows it."),
    remindAt: Type.Optional(Type.String({ maxLength: 40 })),
    relativeTo: Type.Optional(
      Type.Union([Type.Literal("DUE"), Type.Literal("START")]),
    ),
    relativeSeconds: Type.Optional(Type.Integer()),
    userId: Type.Optional(IdArg("Who is reminded: a person's id.")),
  }),
  // NOTE: `before` is read here, outside the ledger's transaction, like task_reminder_remove's.
  prepare: async (args, { principal }) => {
    const id = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    const reminderId = requireToolId(
      args.reminderId,
      () => new ReminderNotFoundError(),
    );
    await authorizeTasks(actorOf(principal).viewer, [id]);
    const before =
      (await listReminders(viewerOf(principal), id, now()))?.find(
        (r) => r.id === reminderId.toString(),
      ) ?? null;
    return { id, reminderId, before };
  },
  handler: async (args, context) => {
    const { id, reminderId, before } = context.prepared;
    if (!before) throw new ReminderNotFoundError();
    const after = await updateReminder(
      id,
      reminderId,
      {
        remindAt: args.remindAt,
        relativeTo: args.relativeTo,
        relativeSeconds: args.relativeSeconds,
        userId:
          args.userId === undefined
            ? undefined
            : requireToolId(
                args.userId,
                () => new ReminderRuleError("reminder_recipient"),
              ),
      },
      actorOf(context.principal),
      writeClient(context),
      now(),
      context.changes,
    );
    return { before, after };
  },
});

export const NOTIFICATION_TOOLS = [
  NOTIFICATIONS_LIST,
  NOTIFICATIONS_READ,
  NOTIFICATIONS_UNREAD,
  NOTIFICATIONS_ARCHIVE,
  NOTIFICATION_PREFERENCES_GET,
  NOTIFICATION_PREFERENCES_UPDATE,
];
export const REMINDER_TOOLS = [
  TASK_REMINDER_ADD,
  TASK_REMINDERS_LIST,
  TASK_REMINDER_REMOVE,
  TASK_REMINDER_UPDATE,
];
