// NOTE: The neutral model of docs/portability.md 5.1: the shape every source (Trello, ClickUp, Asana,
// our own archive) is parsed into, and the only thing the plan and the writer read. Pure types and
// two small rules, no dependency on the application. References between entities are the source's
// own ids (`sourceId`), as strings: the plan maps them to ours, so a parser never invents an id.

import type { Static } from "@sinclair/typebox";
import type {
  ACTOR_VIAS,
  EntityRecord,
  ImportedAuthor,
  LINK_KINDS,
  RECURRENCE_MODES,
  REMINDER_ANCHORS,
  REVIEW_ON_APPROVE,
  REVIEW_OUTCOMES,
  SAVED_VIEW_GROUP_BY,
  SAVED_VIEW_LAYOUTS,
  STATUS_CATEGORIES,
  SUBSCRIPTION_REASONS,
} from "@/shared/portability/format";

// NOTE: `exact` is the record as our own archive holds it, set only by the parser of our format (P5,
// fazer-ai/projects#676). The neutral fields are what every source can say; a round trip of our own
// export must lose nothing (section 11), trash state, origin keys and the roll history included, so
// the writer of P7 restores from `exact` when it is there and from the neutral fields otherwise.
export type SourceKind = "projects" | "trello" | "clickup" | "asana";

export interface NeutralSource {
  kind: SourceKind;
  // NOTE: Stable across runs of the same origin (`trello`, `projects:<uuid>`): it is what
  // `externalSource` holds, so a second import of the same board skips what the first created.
  key: string;
  label: string;
  // NOTE: fazer-ai/projects#948 (4.4). Our own format's source, for the rewrite of its app links: the
  // instance's address and the organization's slugs as the manifest names them.
  links?: {
    instanceUrl: string;
    slug: string;
    oldSlugs: string[];
    ownsLegacyUrls: boolean;
  };
}

export interface NeutralPerson {
  exact?: EntityRecord<"people">;
  sourceId: string;
  name: string | null;
  email: string | null;
  handleHint: string | null;
  avatarUrl: string | null;
}

export interface NeutralStatus {
  sourceId: string;
  name: string;
  category: (typeof STATUS_CATEGORIES)[number];
  color: string | null;
}

export interface NeutralWorkflow {
  exact?: EntityRecord<"workflows">;
  sourceId: string;
  name: string;
  // NOTE: In the source's order; the writer numbers them in steps of 1024.
  statuses: NeutralStatus[];
}

export interface NeutralLabel {
  exact?: EntityRecord<"labels">;
  sourceId: string;
  title: string;
  color: string | null;
}

export interface NeutralProject {
  exact?: EntityRecord<"projects">;
  sourceId: string;
  parentSourceId: string | null;
  title: string;
  description: string | null;
  color: string | null;
  workflowSourceId: string;
  isPrivate: boolean;
  memberSourceIds: string[];
  archived: boolean;
}

export type NeutralImportedAuthor = Static<typeof ImportedAuthor>;

export interface NeutralRecurrence {
  rrule: string;
  dtstart: string;
  timezone: string;
  mode: (typeof RECURRENCE_MODES)[number];
  offsetDays: number;
  shorthand: string | null;
}

export interface NeutralCustomField {
  name: string;
  value: string;
}

export interface NeutralTask {
  exact?: EntityRecord<"tasks">;
  sourceId: string;
  projectSourceId: string;
  statusSourceId: string;
  title: string;
  // NOTE: Already GFM; a parser converts the source's markup before it gets here.
  description: string | null;
  authorSourceId: string | null;
  importedAuthor: NeutralImportedAuthor | null;
  priority: number;
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  timezone: string;
  doneAt: string | null;
  assigneeSourceIds: string[];
  labelSourceIds: string[];
  watcherSourceIds: string[];
  recurrence: NeutralRecurrence | null;
  customFields: NeutralCustomField[];
  createdAt: string | null;
}

export interface NeutralComment {
  exact?: EntityRecord<"comments">;
  sourceId: string;
  entityType: "task" | "project";
  entitySourceId: string;
  parentSourceId: string | null;
  authorSourceId: string | null;
  importedAuthor: NeutralImportedAuthor | null;
  body: string | null;
  // NOTE: Each reaction by the source's person (an Asana like becomes a 👍, 6.3); the writer keeps
  // those whose person the mapping resolves.
  reactions: NeutralReaction[];
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

export interface NeutralReaction {
  personSourceId: string;
  emoji: string;
  createdAt: string | null;
}

export interface NeutralLink {
  exact?: EntityRecord<"links">;
  fromType: "task" | "project";
  fromSourceId: string;
  toType: "task" | "project";
  toSourceId: string;
  kind: (typeof LINK_KINDS)[number];
}

// NOTE: How the writer gets an attachment's bytes: a file of the archive, a URL fetched with the
// run's credential (only toward the host it was made for), or a link kept as a link in the task.
export type NeutralAttachmentBytes =
  | { kind: "archive"; path: string }
  | { kind: "url"; url: string; withCredential: boolean }
  | { kind: "link"; url: string };

export interface NeutralAttachment {
  exact?: EntityRecord<"attachments">;
  sourceId: string;
  taskSourceId: string;
  commentSourceId: string | null;
  fileName: string;
  contentType: string | null;
  size: number | null;
  sha256: string | null;
  bytes: NeutralAttachmentBytes;
  uploaderSourceId: string | null;
  createdAt: string | null;
}

export interface NeutralReminder {
  exact?: EntityRecord<"reminders">;
  sourceId: string;
  taskSourceId: string;
  personSourceId: string;
  remindAt: string | null;
  relativeTo: (typeof REMINDER_ANCHORS)[number] | null;
  relativeSeconds: number | null;
}

export interface NeutralReview {
  exact?: EntityRecord<"reviews">;
  sourceId: string;
  taskSourceId: string;
  approverSourceId: string | null;
  requesterSourceId: string;
  note: string | null;
  onApprove: (typeof REVIEW_ON_APPROVE)[number];
  createdAt: string;
  resolvedAt: string | null;
  resolverSourceId: string | null;
  outcome: (typeof REVIEW_OUTCOMES)[number] | null;
}

export interface NeutralSavedView {
  exact?: EntityRecord<"saved-views">;
  sourceId: string;
  ownerSourceId: string | null;
  name: string;
  filter: unknown;
  sort: unknown;
  groupBy: (typeof SAVED_VIEW_GROUP_BY)[number] | null;
  layout: (typeof SAVED_VIEW_LAYOUTS)[number];
}

export interface NeutralCompletion {
  exact?: EntityRecord<"completions">;
  sourceId: string;
  taskSourceId: string;
  occurrenceDueAt: string;
  completedAt: string;
  completedBySourceId: string | null;
  via: (typeof ACTOR_VIAS)[number];
  note: string | null;
}

export interface NeutralSubscription {
  personSourceId: string;
  entity: "task" | "project";
  entitySourceId: string;
  reasons: (typeof SUBSCRIPTION_REASONS)[number][];
}

// NOTE: Everything of the source that does not fit, structured, which is what the screen's "what does
// not come over" lists before the person decides (5.1). `kind` is a stable code a test can name.
export interface Loss {
  kind: string;
  sourceRef: string;
  detail: string;
}

export interface NeutralModel {
  source: NeutralSource;
  people: NeutralPerson[];
  workflows: NeutralWorkflow[];
  labels: NeutralLabel[];
  projects: NeutralProject[];
  tasks: NeutralTask[];
  comments: NeutralComment[];
  links: NeutralLink[];
  attachments: NeutralAttachment[];
  // NOTE: fazer-ai/projects#948 (4.4). The archive's files that do not come in (exported without
  // their file, missing, or failing their check), by their id there with their name: the rewrite names
  // them in the text instead of keeping a link to the source.
  filesLeftOut: Array<{
    sourceId: string;
    taskSourceId: string;
    fileName: string;
  }>;
  reminders: NeutralReminder[];
  reviews: NeutralReview[];
  savedViews: NeutralSavedView[];
  completions: NeutralCompletion[];
  subscriptions: NeutralSubscription[];
  losses: Loss[];
}

export function emptyNeutralModel(source: NeutralSource): NeutralModel {
  return {
    source,
    people: [],
    workflows: [],
    labels: [],
    projects: [],
    tasks: [],
    comments: [],
    links: [],
    attachments: [],
    filesLeftOut: [],
    reminders: [],
    reviews: [],
    savedViews: [],
    completions: [],
    subscriptions: [],
    losses: [],
  };
}

// NOTE: The one date rule of 5.1. A task has one `allDay` for both dates, so when a source gives one
// date as a calendar day and the other as an instant, the day becomes 12:00 of that day in the
// run's zone (the house rule for a whole day, docs/data-model.md) and the task carries a loss of
// precision. Two days stay a whole-day task; two instants stay timed.
export type SourceDate =
  | { kind: "day"; date: string }
  | { kind: "instant"; at: string };

export interface NormalizedDates {
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  loss: Loss | null;
}

export function normalizeTaskDates(
  start: SourceDate | null,
  due: SourceDate | null,
  zone: string,
  sourceRef: string,
): NormalizedDates {
  const dates = [start, due].filter((d): d is SourceDate => d !== null);
  if (dates.length === 0)
    return { startAt: null, dueAt: null, allDay: false, loss: null };
  const allDays = dates.every((d) => d.kind === "day");
  const mixed = !allDays && dates.some((d) => d.kind === "day");
  const render = (d: SourceDate | null) => {
    if (!d) return null;
    return d.kind === "day" ? noonIn(d.date, zone) : d.at;
  };
  return {
    startAt: render(start),
    dueAt: render(due),
    allDay: allDays,
    loss: mixed
      ? {
          kind: "date_precision",
          sourceRef,
          detail: `a date given as a day became 12:00 in ${zone}, because the other date has a time`,
        }
      : null,
  };
}

// NOTE: 12:00 of `date` in `zone`, as an instant with that zone's offset on that day.
export function noonIn(date: string, zone: string): string {
  const zoned = Temporal.PlainDate.from(date).toZonedDateTime({
    timeZone: zone,
    plainTime: Temporal.PlainTime.from("12:00"),
  });
  return zoned.toString({ timeZoneName: "never", fractionalSecondDigits: 0 });
}
