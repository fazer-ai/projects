// NOTE: The export format of docs/portability.md (fazer-ai/projects#672), declared once. The export
// writes through these schemas, the import validates against them, and `bun portability:schema`
// renders them into the committed `schemas/export/v<major>.<minor>.json`, so the three cannot drift.
// Everything here is JSON as it sits in the archive: ids are decimal strings, instants are ISO 8601
// with an offset, calendar dates are `YYYY-MM-DD`. No `format` keyword is used on purpose: TypeBox's
// `Value.Check` only knows the formats registered in its global registry, and a pattern is read the
// same way by every JSON Schema validator.

import { type Static, type TSchema, Type } from "@sinclair/typebox";
import { literalUnion } from "@/shared/literal-union";
import { MISSING_FIELDS } from "@/shared/saved-view-missing";

export const FORMAT_MAJOR = 1;
export const FORMAT_MINOR = 1;
export const FORMAT_PATCH = 0;
export const FORMAT_VERSION = `${FORMAT_MAJOR}.${FORMAT_MINOR}.${FORMAT_PATCH}`;
export const SCHEMA_PATH = `schemas/export/v${FORMAT_MAJOR}.${FORMAT_MINOR}.json`;
export const SCHEMA_ID = `https://projects.fazer.ai/${SCHEMA_PATH}`;

const strict = { additionalProperties: false } as const;

// NOTE: The source a row's external key travels under when it has an id and no source (a status's or
// a view's `externalId` set through the API, a task's from the importer of phase 0), so a round trip
// keeps the id. The import reads it as the archive's own row (fazer-ai/projects#968).
export const SOURCELESS_EXTERNAL = "external";
export const ID_RE = "^[0-9]+$";
export const INSTANT_RE =
  "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?(Z|[+-]\\d{2}:\\d{2})$";
export const DATE_RE = "^\\d{4}-\\d{2}-\\d{2}$";
export const SHA256_RE = "^[0-9a-f]{64}$";
export const SEMVER_RE = "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$";

const Id = Type.String({ pattern: ID_RE });
const Instant = Type.String({ pattern: INSTANT_RE });
const CalendarDate = Type.String({ pattern: DATE_RE });
const Nullable = <T extends TSchema>(schema: T) =>
  Type.Union([schema, Type.Null()]);

export const PERSON_KINDS = ["HUMAN", "AGENT"] as const;
export const ORG_ROLES = ["owner", "admin", "member"] as const;
export const PROJECT_KINDS = ["STANDARD", "PERSONAL"] as const;
export const STATUS_CATEGORIES = [
  "BACKLOG",
  "TODO",
  "IN_PROGRESS",
  "DONE",
  "CANCELED",
] as const;
export const ACTOR_VIAS = [
  "WEB",
  "API_KEY",
  "MCP",
  "TELEGRAM",
  "SYSTEM",
  "IMPORT",
] as const;
export const COMMENT_ENTITY_TYPES = ["TASK", "PROJECT"] as const;
export const LINK_ENTITY_TYPES = ["TASK", "PROJECT"] as const;
export const LINK_KINDS = [
  "RELATED",
  "SUBTASK_OF",
  "BLOCKS",
  "PRECEDES",
  "DUPLICATE_OF",
  "COPIED_FROM",
  "REFERENCES",
] as const;
export const SUBSCRIPTION_REASONS = [
  "AUTHOR",
  "ASSIGNEE",
  "COMMENTER",
  "MENTIONED",
  "MANUAL",
] as const;
export const RECURRENCE_MODES = ["CALENDAR", "FROM_COMPLETION"] as const;
export const REMINDER_KINDS = ["ABSOLUTE", "RELATIVE"] as const;
export const REMINDER_ANCHORS = ["DUE", "START"] as const;
export const REVIEW_KINDS = ["REVIEW"] as const;
export const REVIEW_OUTCOMES = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "CANCELED",
  "COMPLETED",
  "CLOSED",
  "DELETED",
  "ACCESS_LOST",
] as const;
export const REVIEW_ON_APPROVE = ["complete", "return"] as const;
export const SAVED_VIEW_GROUP_BY = [
  "status",
  "assignee",
  "priority",
  "label",
  "subproject",
] as const;
export const SAVED_VIEW_LAYOUTS = ["list", "kanban", "gantt"] as const;
export const EXPORT_SCOPES = ["organization", "personal"] as const;

// NOTE: Where a row came from when it was itself imported (docs/portability.md 2.2), so a chain of
// imports keeps the first origin.
export const External = Type.Object(
  { source: Type.String({ minLength: 1 }), id: Type.String({ minLength: 1 }) },
  strict,
);

// NOTE: The original author of something imported from a person nobody mapped (4.5).
export const ImportedAuthor = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    email: Nullable(Type.String()),
    source: Type.String({ minLength: 1 }),
  },
  strict,
);

const Subscriber = Type.Object(
  {
    personId: Id,
    reasons: Type.Array(literalUnion(SUBSCRIPTION_REASONS), {
      minItems: 1,
      uniqueItems: true,
    }),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

export const PersonRecord = Type.Object(
  {
    id: Id,
    kind: literalUnion(PERSON_KINDS),
    handle: Type.String({ minLength: 1 }),
    name: Nullable(Type.String()),
    email: Nullable(Type.String()),
    timezone: Type.String({ minLength: 1 }),
    ownerId: Nullable(Id),
    isDefaultAgent: Type.Boolean(),
    orgRole: Nullable(literalUnion(ORG_ROLES)),
    deactivatedAt: Nullable(Instant),
  },
  strict,
);

export const StatusRecord = Type.Object(
  {
    id: Id,
    name: Type.String({ minLength: 1 }),
    category: literalUnion(STATUS_CATEGORIES),
    color: Nullable(Type.String()),
    sortOrder: Type.Integer(),
    isDefault: Type.Boolean(),
    external: Nullable(External),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

export const WorkflowRecord = Type.Object(
  {
    id: Id,
    name: Type.String({ minLength: 1 }),
    isDefault: Type.Boolean(),
    statuses: Type.Array(StatusRecord, { minItems: 1 }),
    external: Nullable(External),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

export const LabelRecord = Type.Object(
  {
    id: Id,
    title: Type.String({ minLength: 1 }),
    color: Nullable(Type.String()),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

export const ProjectRecord = Type.Object(
  {
    id: Id,
    parentId: Nullable(Id),
    kind: literalUnion(PROJECT_KINDS),
    title: Type.String({ minLength: 1 }),
    description: Nullable(Type.String()),
    color: Nullable(Type.String()),
    iconEmoji: Nullable(Type.String()),
    icon: Nullable(Type.String({ minLength: 1 })),
    sortOrder: Type.Integer(),
    isPrivate: Type.Boolean(),
    ownerId: Nullable(Id),
    memberIds: Type.Array(
      Type.Object({ personId: Id, createdAt: Instant }, strict),
    ),
    subscriberIds: Type.Array(Subscriber),
    workflowId: Id,
    archivedAt: Nullable(Instant),
    mergedIntoId: Nullable(Id),
    deletedAt: Nullable(Instant),
    external: Nullable(External),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

// NOTE: The stored rule plus its RFC 5545 rendering (docs/portability.md 2.3). The import reads
// `mode` and `offsetDays`, never `ical`.
// NOTE: `id`, `lastRolledAt` and the stamps are optional so the rule exactly as section 2.3 shows it
// reads; the export always writes all four (completions name the rule by `id`).
export const RecurrenceRecord = Type.Object(
  {
    id: Type.Optional(Id),
    rrule: Type.String({ minLength: 1 }),
    dtstart: CalendarDate,
    timezone: Type.String({ minLength: 1 }),
    mode: literalUnion(RECURRENCE_MODES),
    offsetDays: Type.Integer(),
    shorthand: Nullable(Type.String()),
    rollSeq: Type.Integer({ minimum: 0 }),
    lastRolledAt: Type.Optional(Nullable(Instant)),
    ical: Type.String({ minLength: 1 }),
    createdAt: Type.Optional(Instant),
    updatedAt: Type.Optional(Instant),
  },
  strict,
);

// NOTE: RFC 5545 wants UNTIL in UTC when DTSTART carries a TZID, and our rules may hold a date-only
// UNTIL (the engine reads it as that local day). Occurrences fall at local noon, so the bound is
// 12:00 of that day in the rule's zone, in UTC: the last occurrence stays included. The stored rule
// is untouched; only `ical` is rewritten.
function icalRrule(rrule: string, timezone: string): string {
  return rrule
    .split(";")
    .map((part) => {
      const match = /^UNTIL=(\d{4})(\d{2})(\d{2})$/.exec(part);
      if (!match) return part;
      const [, y, m, d] = match;
      const utc = Temporal.PlainDate.from(`${y}-${m}-${d}`)
        .toZonedDateTime({
          timeZone: timezone,
          plainTime: Temporal.PlainTime.from("12:00"),
        })
        .toInstant()
        .toZonedDateTimeISO("UTC");
      const pad = (n: number) => String(n).padStart(2, "0");
      return `UNTIL=${utc.year}${pad(utc.month)}${pad(utc.day)}T${pad(utc.hour)}${pad(utc.minute)}${pad(utc.second)}Z`;
    })
    .join(";");
}

// NOTE: `ical` of a recurrence record: the stored rule as RFC 5545, its DTSTART at local noon in the
// rule's zone (the house rule for a whole day). FROM_COMPLETION has no RFC 5545 spelling, so it goes
// as the calendar rule plus `X-PROJECTS-MODE`, and the import reads `mode`, never this (2.3).
export function recurrenceIcal(rule: {
  rrule: string;
  dtstart: string;
  timezone: string;
  mode: (typeof RECURRENCE_MODES)[number];
}): string {
  const lines = [
    `DTSTART;TZID=${rule.timezone}:${rule.dtstart.replaceAll("-", "")}T120000`,
    `RRULE:${icalRrule(rule.rrule, rule.timezone)}`,
  ];
  if (rule.mode === "FROM_COMPLETION")
    lines.push("X-PROJECTS-MODE:FROM_COMPLETION");
  return lines.join("\n");
}

export const TaskRecord = Type.Object(
  {
    id: Id,
    projectId: Id,
    statusId: Id,
    // NOTE: No maxLength: TypeBox counts UTF-16 code units and JSON Schema counts characters, so a
    // bound here would read differently in the two validators; the writer of P7 goes through the
    // task service, which applies the app's own limit.
    title: Type.String({ minLength: 1 }),
    description: Nullable(Type.String()),
    descriptionFormat: Type.Literal("MARKDOWN"),
    priority: Type.Integer({ minimum: 0, maximum: 5 }),
    startAt: Nullable(Instant),
    dueAt: Nullable(Instant),
    allDay: Type.Boolean(),
    timezone: Type.String({ minLength: 1 }),
    doneAt: Nullable(Instant),
    doneById: Nullable(Id),
    sortOrder: Type.Integer(),
    createdById: Id,
    createdVia: literalUnion(ACTOR_VIAS),
    assigneeIds: Type.Array(
      Type.Object(
        { personId: Id, assignedById: Nullable(Id), createdAt: Instant },
        strict,
      ),
    ),
    labelIds: Type.Array(
      Type.Object({ labelId: Id, createdAt: Instant }, strict),
    ),
    subscriberIds: Type.Array(Subscriber),
    recurrence: Nullable(RecurrenceRecord),
    deletedAt: Nullable(Instant),
    deletedById: Nullable(Id),
    external: Nullable(External),
    importedAuthor: Nullable(ImportedAuthor),
    // NOTE: fazer-ai/projects#1241: the task this one was merged into, as a project's `mergedIntoId`.
    // Optional, added within 1.0 (docs/portability.md, section 2.2).
    mergedIntoId: Type.Optional(Nullable(Id)),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

export const CompletionRecord = Type.Object(
  {
    id: Id,
    taskId: Id,
    recurrenceId: Nullable(Id),
    occurrenceDueAt: Instant,
    precedingDueAt: Nullable(Instant),
    seq: Type.Integer({ minimum: 0 }),
    hadDueAt: Type.Boolean(),
    timezone: Type.String({ minLength: 1 }),
    allDay: Type.Boolean(),
    completedAt: Instant,
    completedById: Nullable(Id),
    via: literalUnion(ACTOR_VIAS),
    nextDueAt: Nullable(Instant),
    previousStartAt: Nullable(Instant),
    nextStartAt: Nullable(Instant),
    note: Nullable(Type.String()),
    previousDtstart: CalendarDate,
    createdAt: Instant,
  },
  strict,
);

// NOTE: A deleted comment is a tombstone: `body` null and `deletedAt` set (docs/portability.md 2.2).
export const CommentRecord = Type.Object(
  {
    id: Id,
    entityType: literalUnion(COMMENT_ENTITY_TYPES),
    entityId: Id,
    parentId: Nullable(Id),
    authorId: Id,
    authorVia: literalUnion(ACTOR_VIAS),
    body: Nullable(Type.String({ minLength: 1 })),
    reactions: Type.Array(
      Type.Object(
        {
          personId: Id,
          emoji: Type.String({ minLength: 1 }),
          createdAt: Instant,
        },
        strict,
      ),
    ),
    editedAt: Nullable(Instant),
    editedById: Nullable(Id),
    deletedAt: Nullable(Instant),
    external: Nullable(External),
    importedAuthor: Nullable(ImportedAuthor),
    // NOTE: fazer-ai/projects#1241: the task a merge brought this comment from. Optional, added
    // within 1.0.
    mergedFromTaskId: Type.Optional(Nullable(Id)),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

export const LinkRecord = Type.Object(
  {
    id: Id,
    fromType: literalUnion(LINK_ENTITY_TYPES),
    fromId: Id,
    toType: literalUnion(LINK_ENTITY_TYPES),
    toId: Id,
    kind: literalUnion(LINK_KINDS),
    createdById: Id,
    createdAt: Instant,
  },
  strict,
);

export const AttachmentRecord = Type.Object(
  {
    id: Id,
    taskId: Id,
    commentId: Nullable(Id),
    fileName: Type.String({ minLength: 1 }),
    contentType: Type.String({ minLength: 1 }),
    size: Type.Integer({ minimum: 0 }),
    sha256: Type.String({ pattern: SHA256_RE }),
    uploadedById: Nullable(Id),
    uploadedVia: literalUnion(ACTOR_VIAS),
    path: Nullable(Type.String({ minLength: 1 })),
    completedAt: Nullable(Instant),
    deletedAt: Nullable(Instant),
    external: Nullable(External),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

export const ReminderRecord = Type.Object(
  {
    id: Id,
    taskId: Id,
    userId: Id,
    kind: literalUnion(REMINDER_KINDS),
    remindAt: Nullable(Instant),
    relativeTo: Nullable(literalUnion(REMINDER_ANCHORS)),
    relativeSeconds: Nullable(Type.Integer()),
    createdById: Id,
    external: Nullable(External),
    createdAt: Instant,
  },
  strict,
);

export const ReviewRecord = Type.Object(
  {
    id: Id,
    taskId: Id,
    kind: literalUnion(REVIEW_KINDS),
    approverId: Nullable(Id),
    requestedById: Id,
    requestedVia: literalUnion(ACTOR_VIAS),
    note: Nullable(Type.String()),
    onApprove: literalUnion(REVIEW_ON_APPROVE),
    resolvedAt: Nullable(Instant),
    resolvedById: Nullable(Id),
    outcome: Nullable(literalUnion(REVIEW_OUTCOMES)),
    completionId: Nullable(Id),
    afterCompletionId: Nullable(Id),
    external: Nullable(External),
    createdAt: Instant,
  },
  strict,
);

// NOTE: `filter` and `sort` are the saved view's DSL as stored; the import walks the filter's tree
// (docs/portability.md 4.4), so the format does not restate the DSL's grammar here. `operands` (1.1,
// fazer-ai/projects#1049) names the labels and statuses the filter gives by id, since a personal
// archive has no record of the ones its Pessoal does not use.
export const SavedViewRecord = Type.Object(
  {
    id: Id,
    ownerId: Nullable(Id),
    name: Type.String({ minLength: 1 }),
    slug: Type.String({ minLength: 1 }),
    filter: Type.Unknown(),
    operands: Type.Optional(
      Type.Array(
        Type.Object(
          {
            field: literalUnion(MISSING_FIELDS),
            id: Id,
            name: Type.String({ minLength: 1 }),
            workflow: Nullable(Type.String({ minLength: 1 })),
          },
          strict,
        ),
      ),
    ),
    sort: Type.Unknown(),
    groupBy: Nullable(literalUnion(SAVED_VIEW_GROUP_BY)),
    layout: literalUnion(SAVED_VIEW_LAYOUTS),
    external: Nullable(External),
    createdAt: Instant,
    updatedAt: Instant,
  },
  strict,
);

// NOTE: One file of `data/` per entity, in this order: the order an import reads them, so every
// reference points at something already read (people first, links and views after everything
// they can name).
export const ENTITIES = {
  people: PersonRecord,
  workflows: WorkflowRecord,
  labels: LabelRecord,
  projects: ProjectRecord,
  tasks: TaskRecord,
  completions: CompletionRecord,
  comments: CommentRecord,
  attachments: AttachmentRecord,
  reminders: ReminderRecord,
  reviews: ReviewRecord,
  links: LinkRecord,
  "saved-views": SavedViewRecord,
} as const;

export type EntityName = keyof typeof ENTITIES;
export const ENTITY_NAMES = Object.keys(ENTITIES) as EntityName[];
export type EntityRecord<E extends EntityName> = Static<(typeof ENTITIES)[E]>;

export const entityFile = (entity: EntityName) => `data/${entity}.jsonl`;

export const ManifestRecord = Type.Object(
  {
    formatVersion: Type.String({ pattern: SEMVER_RE }),
    $schema: Type.String({ minLength: 1 }),
    exportedAt: Instant,
    scope: literalUnion(EXPORT_SCOPES),
    source: Type.Object(
      {
        instanceUrl: Type.String({ minLength: 1 }),
        appVersion: Type.String({ minLength: 1 }),
        edition: Type.String({ minLength: 1 }),
        organization: Type.Object(
          {
            uuid: Type.String({ minLength: 1 }),
            slug: Type.String({ minLength: 1 }),
            oldSlugs: Type.Array(Type.String({ minLength: 1 })),
            ownsLegacyUrls: Type.Boolean(),
            name: Type.String({ minLength: 1 }),
          },
          strict,
        ),
      },
      strict,
    ),
    requestedBy: Id,
    counts: Type.Object(
      Object.fromEntries(
        ENTITY_NAMES.map((entity) => [entity, Type.Integer({ minimum: 0 })]),
      ),
      strict,
    ),
    files: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1 }),
          size: Type.Integer({ minimum: 0 }),
          sha256: Type.String({ pattern: SHA256_RE }),
        },
        strict,
      ),
    ),
    missing: Type.Array(
      Type.Object(
        { attachmentId: Id, reason: Type.String({ minLength: 1 }) },
        strict,
      ),
    ),
  },
  strict,
);

export type Manifest = Static<typeof ManifestRecord>;

// NOTE: The published document: the manifest at the top, each entity's line under `$defs`, so one
// file validates both (a line is checked against `#/$defs/<entity>`). JSON drops TypeBox's symbol
// keys, which is all the conversion needs.
export function exportSchemaDocument(): Record<string, unknown> {
  const plain = (schema: TSchema) =>
    JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: SCHEMA_ID,
    title: `fazer.ai projects export, format ${FORMAT_MAJOR}.${FORMAT_MINOR}`,
    description:
      "manifest.json validates against the root; each line of data/<entity>.jsonl against $defs/<entity>. See docs/portability.md.",
    ...plain(ManifestRecord),
    $defs: Object.fromEntries(
      ENTITY_NAMES.map((entity) => [entity, plain(ENTITIES[entity])]),
    ),
  };
}

export function renderExportSchema(): string {
  return `${JSON.stringify(exportSchemaDocument(), null, 2)}\n`;
}

// NOTE: Every column of an exported table is in its record unless named here, with its kind
// (docs/portability.md 2.2). `tests/shared/portability/format-coverage.test.ts` fails on a column of
// one of these models that is neither a record key nor listed, so a column added later cannot
// silently drop out of every backup. A column is written as the record key it becomes (`isPrivate`
// is `isPrivate`; `externalId` of a status folds into `external`), and a join table names the record
// key that carries it.
export type ExcludedKind =
  "recomputed" | "operational" | "internal" | "secret" | "identity";

export interface ColumnMapping {
  model: string;
  record: EntityName | `${EntityName}.${string}`;
  columns: Record<string, string | { excluded: ExcludedKind; why: string }>;
}

const internal = (why: string) => ({ excluded: "internal" as const, why });
const nested = (why: string) => internal(`implied by nesting: ${why}`);
// NOTE: fazer-ai/projects#645. Every row's organization: the archive is one organization's, which
// the manifest names (source.organization), and an import writes the destination's.
const ORG_ID = internal(
  "an archive is one organization's, named by the manifest",
);

export const COLUMN_MAP: readonly ColumnMapping[] = [
  {
    model: "User",
    record: "people",
    columns: {
      id: "id",
      kind: "kind",
      handle: "handle",
      email: "email",
      name: "name",
      timezone: "timezone",
      ownerId: "ownerId",
      isDefaultAgent: "isDefaultAgent",
      deactivatedAt: "deactivatedAt",
      passwordHash: { excluded: "secret", why: "a credential" },
      pendingPasswordHash: {
        excluded: "secret",
        why: "a pending account's password (#1053)",
      },
      passwordUnproven: {
        excluded: "identity",
        why: "whether an invite's password was proven by its mailbox (#1053), the account's, not the work's",
      },
      googleId: { excluded: "secret", why: "a sign-in identity" },
      // NOTE: fazer-ai/projects#633, two-step verification and passkeys: credentials and their
      // bookkeeping, never exported.
      totpSecret: { excluded: "secret", why: "a second-factor secret (#633)" },
      totpPendingSecret: {
        excluded: "secret",
        why: "a second-factor secret being set up (#633)",
      },
      totpEnabledAt: {
        excluded: "secret",
        why: "the state of a second factor (#633)",
      },
      totpLastStep: {
        excluded: "secret",
        why: "replay protection of a second factor (#633)",
      },
      webauthnUserHandle: {
        excluded: "secret",
        why: "the account's passkey handle (#633)",
      },
      passkeyPromptDismissedAt: {
        excluded: "operational",
        why: "when the passkey offer was last dismissed (#633)",
      },
      passkeyPromptDismissCount: {
        excluded: "operational",
        why: "how often the passkey offer was dismissed (#633)",
      },
      role: {
        excluded: "identity",
        why: "the instance operator role, not the organization's (orgRole is)",
      },
      lastLoginAt: { excluded: "operational", why: "session bookkeeping" },
      // NOTE: fazer-ai/projects#859. The operator's exception to a limit of this instance.
      organizationLimit: {
        excluded: "operational",
        why: "how many organizations the person may own here",
      },
      emailVerifiedAt: {
        excluded: "identity",
        why: "whether the account's address was proven (#1032), the account's, not the work's",
      },
      lastOrgId: {
        excluded: "operational",
        why: "the organization the person was in last, which the web app reads to land an address with no slug (#649)",
      },
      googlePictureUrl: {
        excluded: "identity",
        why: "people's photos stay out (2.5)",
      },
      photoId: { excluded: "identity", why: "people's photos stay out (2.5)" },
      createdAt: { excluded: "identity", why: "the account's, not the work's" },
      updatedAt: { excluded: "identity", why: "the account's, not the work's" },
    },
  },
  {
    model: "TaskWorkflow",
    record: "workflows",
    columns: {
      orgId: ORG_ID,
      id: "id",
      name: "name",
      isDefault: "isDefault",
      externalSource: "external",
      externalId: "external",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "TaskStatus",
    record: "workflows.statuses",
    columns: {
      orgId: ORG_ID,
      id: "id",
      workflowId: nested("a status sits in its workflow's `statuses`"),
      name: "name",
      category: "category",
      color: "color",
      sortOrder: "sortOrder",
      isDefault: "isDefault",
      externalSource: "external",
      externalId: "external",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "Label",
    record: "labels",
    columns: {
      orgId: ORG_ID,
      id: "id",
      title: "title",
      color: "color",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "Project",
    record: "projects",
    columns: {
      orgId: ORG_ID,
      // NOTE: fazer-ai/projects#647: the record's id is the number in the organization, as on the
      // wire (docs/portability.md, section 2.2); the global id stays in the database.
      id: internal("the global id; the record's id is the number"),
      number: "id",
      kind: "kind",
      ownerId: "ownerId",
      parentId: "parentId",
      title: "title",
      description: "description",
      color: "color",
      iconEmoji: "iconEmoji",
      iconId: "icon",
      sortOrder: "sortOrder",
      isPrivate: "isPrivate",
      workflowId: "workflowId",
      archivedAt: "archivedAt",
      mergedIntoId: "mergedIntoId",
      deletedAt: "deletedAt",
      externalSource: "external",
      externalId: "external",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  // NOTE: fazer-ai/projects#644. A membership is a person's `orgRole` in the archive's one
  // organization, which the manifest names (source.organization).
  {
    model: "OrganizationMember",
    record: "people",
    columns: {
      orgId: {
        excluded: "internal",
        why: "an archive is one organization's, named by the manifest",
      },
      userId: "id",
      role: "orgRole",
      createdAt: {
        excluded: "identity",
        why: "when the person joined, the account's, not the work's",
      },
      updatedAt: {
        excluded: "identity",
        why: "the account's, not the work's",
      },
    },
  },
  {
    model: "ProjectMember",
    record: "projects.memberIds",
    columns: {
      orgId: ORG_ID,
      projectId: nested("a member sits in its project's `memberIds`"),
      userId: "personId",
      createdAt: "createdAt",
    },
  },
  {
    model: "Task",
    record: "tasks",
    columns: {
      orgId: ORG_ID,
      // NOTE: fazer-ai/projects#647: the record's id is the number in the organization, as on the
      // wire (docs/portability.md, section 2.2); the global id stays in the database.
      id: internal("the global id; the record's id is the number"),
      number: "id",
      projectId: "projectId",
      statusId: "statusId",
      title: "title",
      description: "description",
      descriptionFormat: "descriptionFormat",
      descriptionText: {
        excluded: "recomputed",
        why: "derived from the description on write",
      },
      searchVector: {
        excluded: "recomputed",
        why: "generated by the database",
      },
      mentionUserIds: {
        excluded: "recomputed",
        why: "resolveMentions reads the description again",
      },
      priority: "priority",
      startAt: "startAt",
      dueAt: "dueAt",
      allDay: "allDay",
      timezone: "timezone",
      doneAt: "doneAt",
      doneById: "doneById",
      sortOrder: "sortOrder",
      createdById: "createdById",
      createdVia: "createdVia",
      externalSource: "external",
      externalId: "external",
      importedAuthor: "importedAuthor",
      deletedAt: "deletedAt",
      deletedById: "deletedById",
      purgeNotBefore: {
        excluded: "operational",
        why: "a one-off purge grace for rows trashed before the purge shipped",
      },
      mergedIntoId: "mergedIntoId",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "TaskAssignee",
    record: "tasks.assigneeIds",
    columns: {
      orgId: ORG_ID,
      taskId: nested("an assignee sits in its task's `assigneeIds`"),
      userId: "personId",
      assignedById: "assignedById",
      createdAt: "createdAt",
    },
  },
  {
    model: "TaskLabel",
    record: "tasks.labelIds",
    columns: {
      orgId: ORG_ID,
      taskId: nested("a label sits in its task's `labelIds`"),
      labelId: "labelId",
      createdAt: "createdAt",
    },
  },
  {
    model: "TaskRecurrence",
    record: "tasks.recurrence",
    columns: {
      orgId: ORG_ID,
      id: "id",
      taskId: nested("the rule sits in its task's `recurrence`"),
      rrule: "rrule",
      dtstart: "dtstart",
      rollSeq: "rollSeq",
      timezone: "timezone",
      offsetDays: "offsetDays",
      mode: "mode",
      shorthand: "shorthand",
      lastRolledAt: "lastRolledAt",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "TaskCompletion",
    record: "completions",
    columns: {
      orgId: ORG_ID,
      id: "id",
      taskId: "taskId",
      recurrenceId: "recurrenceId",
      occurrenceDueAt: "occurrenceDueAt",
      precedingDueAt: "precedingDueAt",
      seq: "seq",
      hadDueAt: "hadDueAt",
      timezone: "timezone",
      allDay: "allDay",
      completedAt: "completedAt",
      completedById: "completedById",
      via: "via",
      nextDueAt: "nextDueAt",
      previousStartAt: "previousStartAt",
      nextStartAt: "nextStartAt",
      note: "note",
      previousDtstart: "previousDtstart",
      createdAt: "createdAt",
    },
  },
  {
    model: "Comment",
    record: "comments",
    columns: {
      orgId: ORG_ID,
      id: "id",
      entityType: "entityType",
      entityId: "entityId",
      authorId: "authorId",
      authorVia: "authorVia",
      body: "body",
      mentionUserIds: {
        excluded: "recomputed",
        why: "resolveMentions reads the body again",
      },
      editedAt: "editedAt",
      editedById: "editedById",
      deletedAt: "deletedAt",
      parentId: "parentId",
      mergedFromTaskId: "mergedFromTaskId",
      externalSource: "external",
      externalId: "external",
      importedAuthor: "importedAuthor",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "CommentReaction",
    record: "comments.reactions",
    columns: {
      orgId: ORG_ID,
      commentId: nested("a reaction sits in its comment's `reactions`"),
      userId: "personId",
      emoji: "emoji",
      createdAt: "createdAt",
    },
  },
  {
    model: "EntityLink",
    record: "links",
    columns: {
      orgId: ORG_ID,
      id: "id",
      fromType: "fromType",
      fromId: "fromId",
      toType: "toType",
      toId: "toId",
      kind: "kind",
      createdById: "createdById",
      createdAt: "createdAt",
    },
  },
  {
    model: "EntitySubscription",
    record: "tasks.subscriberIds",
    columns: {
      orgId: ORG_ID,
      entityType: nested(
        "a subscription sits in its task's or project's `subscriberIds`",
      ),
      entityId: nested(
        "a subscription sits in its task's or project's `subscriberIds`",
      ),
      userId: "personId",
      reasons: "reasons",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "TaskWait",
    record: "reviews",
    columns: {
      orgId: ORG_ID,
      id: "id",
      taskId: "taskId",
      kind: "kind",
      approverId: "approverId",
      requestedById: "requestedById",
      requestedVia: "requestedVia",
      note: "note",
      createdAt: "createdAt",
      resolvedAt: "resolvedAt",
      resolvedById: "resolvedById",
      outcome: "outcome",
      completionId: "completionId",
      approverToldAt: {
        excluded: "operational",
        why: "a reminder stamp the writer sets to the import (5.4)",
      },
      requesterToldAt: {
        excluded: "operational",
        why: "a reminder stamp the writer sets to the import (5.4)",
      },
      afterCompletionId: "afterCompletionId",
      onApprove: "onApprove",
      externalSource: "external",
      externalId: "external",
    },
  },
  {
    model: "Reminder",
    record: "reminders",
    columns: {
      orgId: ORG_ID,
      id: "id",
      taskId: "taskId",
      userId: "userId",
      kind: "kind",
      remindAt: "remindAt",
      relativeTo: "relativeTo",
      relativeSeconds: "relativeSeconds",
      createdById: "createdById",
      externalSource: "external",
      externalId: "external",
      createdAt: "createdAt",
    },
  },
  {
    model: "Attachment",
    record: "attachments",
    columns: {
      orgId: ORG_ID,
      id: "id",
      taskId: "taskId",
      commentId: "commentId",
      uploadedById: "uploadedById",
      uploadedVia: "uploadedVia",
      storageKey: {
        excluded: "operational",
        why: "the bucket key; the file travels in the zip",
      },
      uploadKey: { excluded: "operational", why: "an upload's staging key" },
      uploadDeletedAt: { excluded: "operational", why: "a sweep stamp" },
      uploadTaskId: {
        excluded: "operational",
        why: "the task an upload in flight began on (#1317); an exported file is complete",
      },
      fileName: "fileName",
      contentType: "contentType",
      size: "size",
      sha256: "sha256",
      status: {
        excluded: "operational",
        why: "only READY files are exported",
      },
      externalSource: "external",
      externalId: "external",
      completedAt: "completedAt",
      writableUntil: { excluded: "operational", why: "an upload window" },
      sweptAt: { excluded: "operational", why: "a sweep stamp" },
      objectDeletedAt: { excluded: "operational", why: "a sweep stamp" },
      deletedAt: "deletedAt",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
  {
    model: "SavedView",
    record: "saved-views",
    columns: {
      orgId: ORG_ID,
      id: "id",
      ownerId: "ownerId",
      name: "name",
      slug: "slug",
      filter: "filter",
      sort: "sort",
      groupBy: "groupBy",
      // NOTE: fazer-ai/projects#1236: the record's `groupBy: "subproject"`.
      groupBySubproject: "groupBy",
      layout: "layout",
      externalSource: "external",
      externalId: "external",
      deletedAt: {
        excluded: "operational",
        why: "a deleted view is not exported",
      },
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    },
  },
];

// NOTE: The Prisma models that have no record at all, each with why, so the coverage test also fails
// on a model added later that nobody placed: it has to be mapped above or named here.
export const EXCLUDED_MODELS: Readonly<
  Record<string, { excluded: ExcludedKind; why: string }>
> = {
  ApiKey: { excluded: "secret", why: "credentials are never exported (2.5)" },
  OidcIdentity: {
    excluded: "secret",
    why: "a person's link to the OpenID provider (#1546), a credential: never exported, the destination links on the first sign-in",
  },
  OidcAuthRequest: {
    excluded: "internal",
    why: "an OpenID sign-in in flight (#1546), minutes long",
  },
  OidcPendingSignIn: {
    excluded: "secret",
    why: "an OpenID sign-in waiting for Continue as (#1546), minutes long, its ID token encrypted",
  },
  OidcSession: {
    excluded: "secret",
    why: "a session opened through the OpenID provider (#1546), its ID token encrypted",
  },
  OidcLogout: {
    excluded: "internal",
    why: "a back-channel logout kept for the length of a sign-in (#1546)",
  },
  Organization: {
    excluded: "internal",
    why: "the tenant itself: its slug and name travel in the manifest (source.organization), its counters are the destination's (#644)",
  },
  OrganizationSlug: {
    excluded: "internal",
    why: "a slug the organization left, which no release reads since #872 (an alias until then, #649); the destination has its own",
  },
  OrganizationInvite: {
    excluded: "secret",
    why: "an invite by e-mail, a token that admits one address (#650); the destination invites its own",
  },
  OrgBilling: {
    excluded: "internal",
    why: "the organization's plan in the Cloud (#695): the destination's own, never carried by an import",
  },
  OrgCommunityGrant: {
    excluded: "internal",
    why: "the organization's Pro of the community in the Cloud (#700), tied to one owner's membership in the hub: the destination's own",
  },
  CommunityGrant: {
    excluded: "internal",
    why: "the hub's last answer about a person's community membership (#700), a cache the Cloud asks again",
  },
  AccessRecord: {
    excluded: "internal",
    why: "the Marco Civil access records (#820): kept by the instance for 6 months for a court order, never handed to an export",
  },
  OperatorAudit: {
    excluded: "internal",
    why: "the instance operator's record of what was done to an organization (#887), the internal reason of a suspension included: the instance's, never handed to the organization",
  },
  BugReport: {
    excluded: "internal",
    why: "a report to the instance operator (#654), the operator's record and never the organization's: an export never carries it",
  },
  BugReportAttachment: {
    excluded: "internal",
    why: "the images of a report to the instance operator (#654), with the report",
  },
  BugReportMessage: {
    excluded: "internal",
    why: "the conversation between a reporter and the instance operator (#654), with the report",
  },
  BugReportSubmission: {
    excluded: "operational",
    why: "the dedup ledger of report submissions (#654), short lived",
  },
  BugReportReplySubmission: {
    excluded: "operational",
    why: "the dedup ledger of report replies (#654), short lived",
  },
  BugReportDestination: {
    excluded: "secret",
    why: "where the instance operator forwards reports (#654), the webhook secret included: the instance's",
  },
  BugReportDelivery: {
    excluded: "operational",
    why: "the delivery attempts of the operator's destinations (#654), the instance's",
  },
  DeletionRequest: {
    excluded: "internal",
    why: "the record of a scheduled deletion (#885), the instance's proof of what it deleted and when; an export never carries it",
  },
  McpOAuthClient: { excluded: "secret", why: "OAuth state of the instance" },
  McpOAuthAuthorizationCode: { excluded: "secret", why: "OAuth state" },
  McpOAuthPendingAuthorization: { excluded: "secret", why: "OAuth state" },
  McpOAuthAccessToken: { excluded: "secret", why: "OAuth state" },
  McpOAuthRefreshToken: { excluded: "secret", why: "OAuth state" },
  McpOAuthClientApproval: { excluded: "secret", why: "OAuth state" },
  Activity: {
    excluded: "operational",
    why: "the activity history stays out of the export in every plan (decided on #629)",
  },
  SignupCode: {
    excluded: "secret",
    why: "a sign-up code sent by e-mail (#642)",
  },
  PasswordResetCode: {
    excluded: "secret",
    why: "a password reset code sent by e-mail (#642)",
  },
  Passkey: { excluded: "secret", why: "a person's passkey credential (#633)" },
  ForgeConnection: {
    excluded: "secret",
    why: "a person's own GitHub or Forgejo token (#1235); they connect again on the destination",
  },
  WebauthnChallenge: { excluded: "secret", why: "a WebAuthn challenge (#633)" },
  WebauthnConsumedChallenge: {
    excluded: "secret",
    why: "replay protection of WebAuthn challenges (#633)",
  },
  TwoFactorRecoveryCode: {
    excluded: "secret",
    why: "a two-step recovery code (#633)",
  },
  TwoFactorChallenge: {
    excluded: "secret",
    why: "a pending two-step sign-in (#633)",
  },
  EndedSession: {
    excluded: "secret",
    why: "a browser session a sign-out ended (#1548)",
  },
  PasswordFailure: {
    excluded: "operational",
    why: "a wrong password counted against an account or a typed address for a day (#1188), the instance's brute-force budget",
  },
  IdempotencyKey: { excluded: "operational", why: "a replay ledger" },
  Import: {
    excluded: "operational",
    why: "the import runs themselves (#947): an archive's run, its plan and report, never part of one",
  },
  ImportItem: {
    excluded: "operational",
    why: "what an import run created (#947), the undo's ledger",
  },
  Export: {
    excluded: "operational",
    why: "the export jobs themselves (#677): who asked for an archive, its state and where its file is, never part of one",
  },
  PersonalExportRequest: {
    excluded: "operational",
    why: "a request that the members export their own Pessoal (#979): when it went out and why, never part of an archive",
  },
  RequestWindow: {
    excluded: "operational",
    why: "the request budget's counters of the last two minutes (#804)",
  },
  RequestUsageDaily: {
    excluded: "operational",
    why: "each person's request counts per day, the source's own usage (#804)",
  },
  Job: { excluded: "operational", why: "the job queue" },
  TaskMerge: {
    excluded: "operational",
    why: "the undo manifest of a task merge (#1317); the merge itself travels as its two pointers, mergedIntoId and mergedFromTaskId",
  },
  ProjectAccessPath: {
    excluded: "recomputed",
    why: "written by a database trigger from the tree",
  },
  ProjectAccessMigrationReport: {
    excluded: "operational",
    why: "a one-off migration report",
  },
  Notification: {
    excluded: "operational",
    why: "a person's inbox, derived from activities at dispatch",
  },
  NotificationPreference: {
    excluded: "identity",
    why: "a person's settings, not the organization's work",
  },
  AgentSession: {
    excluded: "operational",
    why: "a person's own agent conversations, by an id and a directory of their machine; meaningless anywhere else (#1033)",
  },
  ResumeCommandTemplate: {
    excluded: "identity",
    why: "a person's settings, not the organization's work",
  },
  PushSubscription: {
    excluded: "secret",
    why: "a browser's Web Push subscription: its endpoint and keys address that browser (#705)",
  },
  Webhook: {
    excluded: "secret",
    why: "a person's integration: the address and the secret that signs for it (#684)",
  },
  WebhookDelivery: {
    excluded: "operational",
    why: "what a webhook sent, kept for 30 days",
  },
  AttachmentAttempt: {
    excluded: "operational",
    why: "an upload's attempts; the READY file travels in the zip",
  },
  ProfilePhoto: {
    excluded: "operational",
    why: "a project's icon travels as a file under icons/ (projects.icon); a person's photo stays out (2.5)",
  },
};
