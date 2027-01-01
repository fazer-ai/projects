import type { NotificationKind } from "@/../generated/prisma/client";
import { entitlementsOf } from "@/api/features/plans/plans";
import { LOCALES, type Locale } from "@/api/lib/i18n";
import { currentOrgContext } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import {
  type EmailKind,
  hasEmail,
  isNotificationEmailKind,
  NOTIFICATION_EVENT_KINDS,
  type NotificationEmailKind,
  type NotificationEventKind,
  offeredKinds,
} from "@/shared/notifications";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";

type Db = TransactionClient | typeof prisma;

// NOTE: What a person chose, with the defaults filled in: a person who never opened the preferences
// has no row, and reads exactly like one created with the column defaults (every event on the web,
// none by push, fazer-ai/projects#705, nor by email, fazer-ai/projects#1419).
export interface Preferences {
  webKinds: NotificationEventKind[];
  pushKinds: NotificationEventKind[];
  // NOTE: fazer-ai/projects#1374. Of the kinds with an email (`EMAIL_KINDS`), the ones turned on.
  emailKinds: EmailKind[];
  // NOTE: fazer-ai/projects#1377. Since when each kind emailed from a notification is on.
  emailSince: EmailSince;
  // NOTE: the language of the emails, null until a screen of the person said one.
  emailLocale: Locale | null;
}

export type EmailSince = Partial<Record<NotificationEmailKind, Date>>;

// NOTE: for someone who only ever used the API or MCP, which say no language.
export const DEFAULT_EMAIL_LOCALE: Locale = "pt-BR";

function emailSinceOf(value: unknown): EmailSince {
  if (!value || typeof value !== "object") return {};
  const since: EmailSince = {};
  for (const [kind, at] of Object.entries(value)) {
    if (!isNotificationEmailKind(kind) || typeof at !== "string") continue;
    const date = new Date(at);
    if (!Number.isNaN(date.getTime())) since[kind] = date;
  }
  return since;
}

function emailKindsOf(since: EmailSince, bugReportUpdate: boolean) {
  return NOTIFICATION_EVENT_KINDS.filter((kind): kind is EmailKind =>
    kind === "bug_report_update"
      ? bugReportUpdate
      : isNotificationEmailKind(kind) && since[kind] !== undefined,
  );
}

const DEFAULTS: Preferences = {
  webKinds: [...NOTIFICATION_EVENT_KINDS],
  pushKinds: [],
  emailKinds: [],
  emailSince: {},
  emailLocale: null,
};

function defaults(): Preferences {
  return {
    webKinds: [...DEFAULTS.webKinds],
    pushKinds: [...DEFAULTS.pushKinds],
    emailKinds: [...DEFAULTS.emailKinds],
    emailSince: {},
    emailLocale: null,
  };
}

function eventKinds(
  kinds: readonly NotificationKind[],
): NotificationEventKind[] {
  return NOTIFICATION_EVENT_KINDS.filter((kind) => kinds.includes(kind));
}

// NOTE: fazer-ai/projects#1251. `bug_report` is never written to the lists of kinds: its channels are
// the row's `bugReportWeb` and `bugReportPush` (prisma/schema.prisma says why). `merged`
// (fazer-ai/projects#1241) the same, in `mergedWeb` and `mergedPush`, and `bug_report_update`
// (fazer-ai/projects#1374) in `bugReportUpdateWeb`, `bugReportUpdatePush` and `bugReportUpdateEmail`, and
// `storage_threshold` (fazer-ai/projects#843) in `storageThresholdWeb` and `storageThresholdPush`, and
// `auth_burst` (fazer-ai/projects#1671) in `authBurstWeb` and `authBurstPush`.
const COLUMN_KINDS: readonly NotificationEventKind[] = [
  "bug_report",
  "merged",
  "bug_report_update",
  "storage_threshold",
  "auth_burst",
];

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
  bugReportUpdate: boolean;
  storageThreshold: boolean;
  authBurst: boolean;
}): Set<NotificationEventKind> {
  const on = new Set<NotificationEventKind>();
  if (flags.bugReport) on.add("bug_report");
  if (flags.merged) on.add("merged");
  if (flags.bugReportUpdate) on.add("bug_report_update");
  if (flags.storageThreshold) on.add("storage_threshold");
  if (flags.authBurst) on.add("auth_burst");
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
                  bugReportUpdate: row.bugReportUpdateWeb,
                  storageThreshold: row.storageThresholdWeb,
                  authBurst: row.authBurstWeb,
                }),
              ),
              pushKinds: withColumnKinds(
                eventKinds(row.pushKinds),
                columnKinds({
                  bugReport: row.bugReportPush,
                  merged: row.mergedPush,
                  bugReportUpdate: row.bugReportUpdatePush,
                  storageThreshold: row.storageThresholdPush,
                  authBurst: row.authBurstPush,
                }),
              ),
              emailKinds: emailKindsOf(
                emailSinceOf(row.emailSince),
                row.bugReportUpdateEmail,
              ),
              emailSince: emailSinceOf(row.emailSince),
              emailLocale:
                row.emailLocale === "en" || row.emailLocale === "pt-BR"
                  ? row.emailLocale
                  : null,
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

// NOTE: fazer-ai/projects#1375. The language the person uses the app in, null until a screen or a client
// saved one. It lives with the preferences because the emails were its first reader (#1377). An agent
// has none of its own: whoever reads it passes the owner's id.
export async function savedLocaleOf(
  personId: bigint,
  db: Db = prisma,
): Promise<Locale | null> {
  const row = await db.notificationPreference.findUnique({
    where: { userId: personId },
    select: { emailLocale: true },
  });
  return LOCALES.find((locale) => locale === row?.emailLocale) ?? null;
}

// NOTE: The shape the API answers with: per event, each channel as a boolean, which is how a screen
// or an agent reads and writes them. `push` is there whether or not this server has Web Push on
// (GET /me/push says whether it has): a choice made while it was off is kept for when it is on.
// NOTE: fazer-ai/projects#1251. Only the kinds offered to the person (`offeredKinds`): an operator-only
// kind is left out for everyone else, so the screen, REST and MCP list only what the server answers.
// NOTE: fazer-ai/projects#1374. `email` only on the kinds that have one (`EMAIL_KINDS`).
// NOTE: fazer-ai/projects#1377. `locale` is the language of the emails.
export interface PreferencesView {
  locale: Locale;
  channels: Partial<
    Record<
      NotificationEventKind,
      { web: boolean; push: boolean; email?: boolean }
    >
  >;
}

export function viewOf(
  preferences: Preferences,
  offered: readonly NotificationEventKind[] = NOTIFICATION_EVENT_KINDS,
): PreferencesView {
  return {
    locale: preferences.emailLocale ?? DEFAULT_EMAIL_LOCALE,
    channels: Object.fromEntries(
      offered.map((kind) => [
        kind,
        {
          web: preferences.webKinds.includes(kind),
          push: preferences.pushKinds.includes(kind),
          ...(hasEmail(kind)
            ? { email: preferences.emailKinds.includes(kind) }
            : {}),
        },
      ]),
    ) as PreferencesView["channels"],
  };
}

export interface ChannelsPatch {
  web?: boolean;
  push?: boolean;
  // NOTE: the routes take it only for a kind of `EMAIL_KINDS`, and it is ignored for any other.
  email?: boolean;
}

export interface PreferencesPatch {
  channels?: Partial<Record<NotificationEventKind, ChannelsPatch>>;
  locale?: Locale;
  // NOTE: fazer-ai/projects#705: what a browser sends when it turns push on. With no event on push
  // yet, the person gets DEFAULT_PUSH_KINDS; with some, nothing changes. Decided on the row read
  // under the lock, like every other part of the patch.
  // NOTE: fazer-ai/projects#1311. Only an event the person is offered now counts: one kept from when
  // they were an operator, or from before bug reports were turned off, stays stored but sends nothing.
  pushDefaultsIfEmpty?: readonly NotificationEventKind[];
}

// NOTE: fazer-ai/projects#1251. The kinds offered follow the person's own role (an agent reads its
// owner's preferences, so its owner's role).
export async function offeredTo(
  userId: bigint,
  db: Db = prisma,
): Promise<NotificationEventKind[]> {
  const person = await db.user.findUnique({
    where: { id: userId },
    select: { role: true },
  });
  return offeredKinds(person?.role, {
    bugReports: config.bugReports.enabled,
    storage: await hearsOfStorage(userId, db),
  });
}

// NOTE: fazer-ai/projects#843. In the organization of the request: the preferences are the person's
// everywhere, but the storage one is offered only where it can reach them.
async function hearsOfStorage(userId: bigint, db: Db): Promise<boolean> {
  const orgId = currentOrgContext()?.orgId ?? null;
  if (orgId === null) return false;
  if (!isOrganizationAdmin(await organizationRoleOf(db, orgId, userId)))
    return false;
  return (await entitlementsOf(orgId, db)).storageBytes !== null;
}

// NOTE: fazer-ai/projects#1577. In any organization of the person's: the preference is theirs everywhere,
// so one chosen in an organization they administer counts while they are in another. One suspended sends
// nothing (fazer-ai/projects#1595).
async function hearsOfStorageSomewhere(
  userId: bigint,
  db: Db,
): Promise<boolean> {
  const memberships = await db.organizationMember.findMany({
    where: {
      userId,
      role: { in: ["owner", "admin"] },
      organization: { deletedAt: null, suspendedAt: null },
    },
    select: { orgId: true },
  });
  for (const { orgId } of memberships)
    if ((await entitlementsOf(orgId, db)).storageBytes !== null) return true;
  return false;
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
  // NOTE: the database's clock, the one that dates the notifications this is compared with, read
  // after the lock: a transaction's own `now()` is from before the wait.
  const [clock] = await tx.$queryRaw<
    { at: Date }[]
  >`SELECT clock_timestamp()::timestamptz(3) AS at`;
  const at = clock?.at ?? new Date();
  const before = await preferencesFor(userId, tx);
  const webKinds = new Set(before.webKinds);
  const pushKinds = new Set(before.pushKinds);
  const emailKinds = new Set(before.emailKinds);
  if (patch.pushDefaultsIfEmpty) {
    const offered = await offeredTo(userId, tx);
    const chosen =
      offered.some((kind) => pushKinds.has(kind)) ||
      (pushKinds.has("storage_threshold") &&
        (await hearsOfStorageSomewhere(userId, tx)));
    if (!chosen) {
      for (const kind of patch.pushDefaultsIfEmpty) pushKinds.add(kind);
    }
  }
  for (const [kind, channels] of Object.entries(patch.channels ?? {}) as Array<
    [NotificationEventKind, ChannelsPatch]
  >) {
    if (channels.web === true) webKinds.add(kind);
    if (channels.web === false) webKinds.delete(kind);
    if (channels.push === true) pushKinds.add(kind);
    if (channels.push === false) pushKinds.delete(kind);
    if (hasEmail(kind) && channels.email === true) emailKinds.add(kind);
    if (hasEmail(kind) && channels.email === false) emailKinds.delete(kind);
  }
  const emailSince: EmailSince = {};
  for (const kind of emailKinds)
    if (isNotificationEmailKind(kind))
      emailSince[kind] = before.emailSince[kind] ?? at;
  const after: Preferences = {
    webKinds: eventKinds([...webKinds]),
    pushKinds: eventKinds([...pushKinds]),
    emailKinds: emailKindsOf(emailSince, emailKinds.has("bug_report_update")),
    emailSince,
    emailLocale: patch.locale ?? before.emailLocale,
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
      bugReportUpdateWeb: after.webKinds.includes("bug_report_update"),
      bugReportUpdatePush: after.pushKinds.includes("bug_report_update"),
      bugReportUpdateEmail: after.emailKinds.includes("bug_report_update"),
      storageThresholdWeb: after.webKinds.includes("storage_threshold"),
      storageThresholdPush: after.pushKinds.includes("storage_threshold"),
      authBurstWeb: after.webKinds.includes("auth_burst"),
      authBurstPush: after.pushKinds.includes("auth_burst"),
      emailSince: Object.fromEntries(
        Object.entries(emailSince).map(([kind, since]) => [
          kind,
          since.toISOString(),
        ]),
      ),
      emailLocale: after.emailLocale,
    },
  });
  return { before, after };
}
