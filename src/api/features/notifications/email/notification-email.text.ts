import {
  eventLine,
  storageText,
} from "@/api/features/notifications/push/push.text";
import { translate } from "@/api/lib/i18n";
import {
  organizationLabel,
  projectLabel,
  taskLabel,
} from "@/api/lib/mail/labels";
import {
  type EmailBlock,
  type RenderedEmail,
  renderEmail,
} from "@/api/lib/mail/layout";
import type { NotificationEmailKind } from "@/shared/notifications";

// What a notification email says (fazer-ai/projects#1377), in the locale `translate` answers in: the
// task or the project as the heading, then who did what for each entry, in the push's own words.

export interface EmailEntry {
  kind: NotificationEmailKind;
  payload: Record<string, unknown>;
  actor: { handle: string; name: string | null } | null;
}

// NOTE: a busy task in five minutes: past this many the email says how many more there are.
export const EMAIL_ENTRIES_MAX = 20;
const SUBJECT_TITLE_MAX = 120;

function titleOf(value: unknown): string | null {
  const title =
    value && typeof value === "object"
      ? (value as Record<string, unknown>).title
      : null;
  return typeof title === "string" && title.trim()
    ? title.replace(/\s+/g, " ").trim()
    : null;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

// NOTE: the names the preferences screen gives them, so the footer names the switch to turn off.
function kindLabel(kind: NotificationEmailKind): string {
  switch (kind) {
    case "mention":
      return translate("email.notification.kinds.mention", "Mentions");
    case "assignment":
      return translate("email.notification.kinds.assignment", "Assigned to me");
    case "agent_created":
      return translate(
        "email.notification.kinds.agent_created",
        "Created for me by an agent",
      );
    case "comment":
      return translate(
        "email.notification.kinds.comment",
        "Comments on tasks I follow",
      );
    case "reminder":
      return translate("email.notification.kinds.reminder", "Reminders");
    case "review":
      return translate("email.notification.kinds.review", "Review requests");
    case "merged":
      return translate(
        "email.notification.kinds.merged",
        "A task I follow merged into another",
      );
    case "storage_threshold":
      return translate(
        "email.notification.kinds.storage_threshold",
        "Storage filling up",
      );
  }
}

function subjectOf(entries: readonly EmailEntry[], title: string): string {
  const [first] = entries;
  if (!first || entries.length > 1)
    return translate(
      "email.notification.subjectMany",
      "{{title}}: {{total}} updates",
      { title, total: entries.length },
    );
  if (first.kind === "reminder")
    return translate(
      "email.notification.subjectReminder",
      "Reminder: {{title}}",
      {
        title,
      },
    );
  return `${title}: ${eventLine(first)}`;
}

function footerOf(entries: readonly EmailEntry[], settingsUrl: string) {
  const kinds = [...new Set(entries.map((entry) => entry.kind))].map(kindLabel);
  return {
    footer: translate(
      "email.notification.footer",
      "You received this email because you turned on email for: {{kinds}}.",
      { kinds: kinds.join(", ") },
    ),
    footerLink: {
      label: translate(
        "email.notification.settings",
        "Change which notifications reach you by email",
      ),
      url: settingsUrl,
    },
  };
}

// NOTE: fazer-ai/projects#843. The storage names no task: the organization is the subject. An
// older threshold left the batch before it (`crossedAgain`).
function storageEmail(
  entry: EmailEntry,
  params: { organization: string; url: string; settingsUrl: string },
): RenderedEmail {
  const { title, usage, consequence } = storageText(entry.payload);
  return renderEmail({
    label: organizationLabel(),
    subject: `${clip(params.organization, SUBJECT_TITLE_MAX)}: ${title}`,
    preheader: usage,
    blocks: [
      { type: "heading", text: title },
      {
        type: "note",
        text: translate(
          "email.notification.storage.organization",
          "Organization: {{organization}}",
          { organization: params.organization },
        ),
      },
      { type: "paragraph", text: `${usage} ${consequence}` },
      {
        type: "paragraph",
        text: translate(
          "email.notification.storage.freeUp",
          "To free up space, delete files and tasks you no longer need. What is in the trash still counts until it is removed for good.",
        ),
      },
      {
        type: "button",
        label: translate("email.notification.storage.open", "See the usage"),
        url: params.url,
      },
    ],
    ...footerOf([entry], params.settingsUrl),
  });
}

export function notificationEmail(params: {
  entries: readonly EmailEntry[];
  organization: string;
  isTask: boolean;
  url: string;
  settingsUrl: string;
}): RenderedEmail {
  const { entries } = params;
  const last = entries.at(-1);
  if (last?.kind === "storage_threshold") return storageEmail(last, params);
  // NOTE: the newest entry carries the title as it was last.
  const latest = entries.at(-1)?.payload;
  const task = titleOf(latest?.task);
  const project = titleOf(latest?.project);
  const title =
    task ??
    project ??
    translate("email.notification.untitled", "Notifications");
  const excerptOf = (entry: EmailEntry) =>
    typeof entry.payload.excerpt === "string"
      ? entry.payload.excerpt.trim()
      : "";
  const shown = entries.slice(0, EMAIL_ENTRIES_MAX);
  const blocks: EmailBlock[] = [{ type: "heading", text: title }];
  if (task && project)
    blocks.push({
      type: "note",
      text: translate("email.notification.project", "Project: {{project}}", {
        project,
      }),
    });
  for (const entry of shown) {
    blocks.push({ type: "paragraph", text: eventLine(entry) });
    const excerpt = excerptOf(entry);
    if (excerpt) blocks.push({ type: "note", text: excerpt });
  }
  if (entries.length > shown.length)
    blocks.push({
      type: "paragraph",
      text: translate("email.notification.more", "And {{total}} more.", {
        total: entries.length - shown.length,
      }),
    });
  blocks.push({
    type: "button",
    label: params.isTask
      ? translate("email.notification.openTask", "Open the task")
      : translate("email.notification.openProject", "Open the project"),
    url: params.url,
  });
  const [first] = shown;
  return renderEmail({
    label: params.isTask ? taskLabel() : projectLabel(),
    subject: subjectOf(entries, clip(title, SUBJECT_TITLE_MAX)),
    preheader: first
      ? [eventLine(first), excerptOf(first)].filter(Boolean).join(": ")
      : title,
    blocks,
    ...footerOf(entries, params.settingsUrl),
  });
}
