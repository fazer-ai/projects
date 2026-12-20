import type { NotificationKind } from "@/../generated/prisma/client";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import {
  NOTIFICATION_EVENT_KINDS,
  type NotificationEventKind,
} from "@/shared/notifications";

type Db = TransactionClient | typeof prisma;

// NOTE: What a person chose, with the defaults filled in: a person who never opened the preferences
// has no row, and reads exactly like one created with the column defaults (every event on the web,
// none by push, fazer-ai/projects#705).
export interface Preferences {
  webKinds: NotificationEventKind[];
  pushKinds: NotificationEventKind[];
}

const DEFAULTS: Preferences = {
  webKinds: [...NOTIFICATION_EVENT_KINDS],
  pushKinds: [],
};

function defaults(): Preferences {
  return {
    webKinds: [...DEFAULTS.webKinds],
    pushKinds: [...DEFAULTS.pushKinds],
  };
}

function eventKinds(
  kinds: readonly NotificationKind[],
): NotificationEventKind[] {
  return NOTIFICATION_EVENT_KINDS.filter((kind) => kinds.includes(kind));
}

// NOTE: fazer-ai/projects#1251. `bug_report` is never written to the lists of kinds: its channels are
// the row's `bugReportWeb` and `bugReportPush` (prisma/schema.prisma says why). `merged`
// (fazer-ai/projects#1241) the same, in `mergedWeb` and `mergedPush`.
const COLUMN_KINDS: readonly NotificationEventKind[] = ["bug_report", "merged"];

function listKinds(
  kinds: readonly NotificationEventKind[],
): NotificationEventKind[] {
  return kinds.filter((kind) => !COLUMN_KINDS.includes(kind));
}

function withColumnKinds(
  kinds: NotificationEventKind[],
  on: ReadonlySet<NotificationEventKind>,
): NotificationEventKind[] {
  const listed = listKinds(kinds);
  return NOTIFICATION_EVENT_KINDS.filter(
    (kind) => listed.includes(kind) || on.has(kind),
  );
}

function columnKinds(flags: {
  bugReport: boolean;
  merged: boolean;
}): Set<NotificationEventKind> {
  const on = new Set<NotificationEventKind>();
  if (flags.bugReport) on.add("bug_report");
  if (flags.merged) on.add("merged");
  return on;
}

export async function preferencesOf(
  userIds: readonly bigint[],
  db: Db = prisma,
): Promise<Map<bigint, Preferences>> {
  const unique = [...new Set(userIds)];
  const rows =
    unique.length === 0
      ? []
      : await db.notificationPreference.findMany({
          where: { userId: { in: unique } },
        });
  const byUser = new Map(rows.map((row) => [row.userId, row]));
  return new Map(
    unique.map((userId) => {
      const row = byUser.get(userId);
      return [
        userId,
        row
          ? {
              webKinds: withColumnKinds(
                eventKinds(row.webKinds),
                columnKinds({
                  bugReport: row.bugReportWeb,
                  merged: row.mergedWeb,
                }),
              ),
              pushKinds: withColumnKinds(
                eventKinds(row.pushKinds),
                columnKinds({
                  bugReport: row.bugReportPush,
                  merged: row.mergedPush,
                }),
              ),
            }
          : defaults(),
      ];
    }),
  );
}

export async function preferencesFor(
  userId: bigint,
  db: Db = prisma,
): Promise<Preferences> {
  return (await preferencesOf([userId], db)).get(userId) ?? defaults();
}

// NOTE: The shape the API answers with: per event, each channel as a boolean, which is how a screen
// or an agent reads and writes them. `push` is there whether or not this server has Web Push on
// (GET /me/push says whether it has): a choice made while it was off is kept for when it is on.
// NOTE: fazer-ai/projects#1251. Only the kinds offered to the person (`offeredKinds`): an operator-only
// kind is left out for everyone else, so the screen, REST and MCP list only what the server answers.
export interface PreferencesView {
  channels: Partial<
    Record<NotificationEventKind, { web: boolean; push: boolean }>
  >;
}

export function viewOf(
  preferences: Preferences,
  offered: readonly NotificationEventKind[] = NOTIFICATION_EVENT_KINDS,
): PreferencesView {
  return {
    channels: Object.fromEntries(
      offered.map((kind) => [
        kind,
        {
          web: preferences.webKinds.includes(kind),
          push: preferences.pushKinds.includes(kind),
        },
      ]),
    ) as PreferencesView["channels"],
  };
}

export interface ChannelsPatch {
  web?: boolean;
  push?: boolean;
}

export interface PreferencesPatch {
  channels?: Partial<Record<NotificationEventKind, ChannelsPatch>>;
  // NOTE: fazer-ai/projects#705: what a browser sends when it turns push on. With no event on push
  // yet, the person gets DEFAULT_PUSH_KINDS; with some, nothing changes. Decided on the row read
  // under the lock, like every other part of the patch.
  pushDefaultsIfEmpty?: readonly NotificationEventKind[];
}

// NOTE: Partial like every PATCH here: an event or a channel left out keeps its value. Returns the
// preferences before and after.
export async function updatePreferences(
  tx: TransactionClient,
  userId: bigint,
  patch: PreferencesPatch,
): Promise<{ before: Preferences; after: Preferences }> {
  // NOTE: The row is created first and then locked, so two concurrent PATCHes of different events
  // cannot both read the same preimage and overwrite each other's half.
  await tx.notificationPreference.upsert({
    where: { userId },
    create: { userId },
    update: {},
  });
  await tx.$queryRaw`SELECT 1 FROM notification_preferences WHERE user_id = ${userId} FOR UPDATE`;
  const before = await preferencesFor(userId, tx);
  const webKinds = new Set(before.webKinds);
  const pushKinds = new Set(before.pushKinds);
  if (pushKinds.size === 0) {
    for (const kind of patch.pushDefaultsIfEmpty ?? []) pushKinds.add(kind);
  }
  for (const [kind, channels] of Object.entries(patch.channels ?? {}) as Array<
    [NotificationEventKind, ChannelsPatch]
  >) {
    if (channels.web === true) webKinds.add(kind);
    if (channels.web === false) webKinds.delete(kind);
    if (channels.push === true) pushKinds.add(kind);
    if (channels.push === false) pushKinds.delete(kind);
  }
  const after: Preferences = {
    webKinds: eventKinds([...webKinds]),
    pushKinds: eventKinds([...pushKinds]),
  };
  await tx.notificationPreference.update({
    where: { userId },
    data: {
      webKinds: listKinds(after.webKinds),
      pushKinds: listKinds(after.pushKinds),
      bugReportWeb: after.webKinds.includes("bug_report"),
      bugReportPush: after.pushKinds.includes("bug_report"),
      mergedWeb: after.webKinds.includes("merged"),
      mergedPush: after.pushKinds.includes("merged"),
    },
  });
  return { before, after };
}
