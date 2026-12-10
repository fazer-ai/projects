// Synthetic fixtures of the export format (docs/portability.md 6.5): an organization with one of every
// entity, invented from scratch. People are "Ana Exemplo" and friends at @example.com, the attachment
// is a few bytes of text. A real export, of a customer or of the fazer.ai, never enters the repo, as
// a fixture or as anything else.
//
// `syntheticArchive()` is pure and deterministic (fixed ids and instants, no clock, no randomness),
// so a test and the CLI get the same bytes. `bun scripts/portability/fixtures.ts --out <dir>` writes
// the archive's tree (manifest.json, schema.json, data/*.jsonl, attachments/) into `<dir>`.

import { crc32 } from "node:zlib";
import {
  ENTITY_NAMES,
  type EntityName,
  type EntityRecord,
  entityFile,
  FORMAT_VERSION,
  type Manifest,
  recurrenceIcal,
  renderExportSchema,
  SCHEMA_ID,
} from "@/shared/portability/format";

export interface SyntheticArchive {
  manifest: Manifest;
  data: { [E in EntityName]: EntityRecord<E>[] };
  // NOTE: Every file of the archive but manifest.json, by its path in the zip.
  files: Map<string, Uint8Array>;
}

const T0 = "2026-01-05T12:00:00Z";
const T1 = "2026-01-06T09:30:00-03:00";
const T2 = "2026-01-08T15:45:10.250Z";
const ZONE = "America/Sao_Paulo";

const ANA = "1";
const BRUNO = "2";
const ANA_AGENT = "3";
const CARLA = "4";

function people(): EntityRecord<"people">[] {
  const person = (
    id: string,
    over: Partial<EntityRecord<"people">>,
  ): EntityRecord<"people"> => ({
    id,
    kind: "HUMAN",
    handle: `pessoa${id}`,
    name: null,
    email: null,
    timezone: ZONE,
    ownerId: null,
    isDefaultAgent: false,
    orgRole: "member",
    deactivatedAt: null,
    ...over,
  });
  return [
    person(ANA, {
      handle: "ana",
      name: "Ana Exemplo",
      email: "ana@example.com",
      orgRole: "owner",
    }),
    person(BRUNO, {
      handle: "bruno",
      name: "Bruno Exemplo",
      email: "bruno@example.com",
      orgRole: "admin",
    }),
    person(ANA_AGENT, {
      kind: "AGENT",
      handle: "ana-agente",
      name: "Agente da Ana",
      ownerId: ANA,
      isDefaultAgent: true,
      orgRole: null,
    }),
    person(CARLA, {
      handle: "carla",
      name: "Carla Exemplo",
      email: "carla@example.com",
      timezone: "Europe/Lisbon",
      deactivatedAt: T2,
    }),
  ];
}

const WORKFLOW = "10";
const BACKLOG = "11";
const TODO = "12";
const DOING = "13";
const DONE = "14";
const CANCELED = "15";

function workflows(): EntityRecord<"workflows">[] {
  const status = (
    id: string,
    name: string,
    category: EntityRecord<"workflows">["statuses"][number]["category"],
    sortOrder: number,
    over: Partial<EntityRecord<"workflows">["statuses"][number]> = {},
  ) => ({
    id,
    name,
    category,
    color: null,
    sortOrder,
    isDefault: false,
    external: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  });
  return [
    {
      id: WORKFLOW,
      name: "Padrão",
      isDefault: true,
      statuses: [
        status(BACKLOG, "Backlog", "BACKLOG", 1024),
        status(TODO, "A fazer", "TODO", 2048, { isDefault: true }),
        status(DOING, "Fazendo", "IN_PROGRESS", 3072, { color: "#0071e3" }),
        status(DONE, "Concluída", "DONE", 4096, {
          external: { source: "trello", id: "5f0c0ffee0000000000000d0" },
        }),
        status(CANCELED, "Cancelada", "CANCELED", 5120),
      ],
      external: null,
      createdAt: T0,
      updatedAt: T1,
    },
  ];
}

const LABEL_URGENT = "20";
const LABEL_CLIENT = "21";

function labels(): EntityRecord<"labels">[] {
  return [
    {
      id: LABEL_URGENT,
      title: "urgente",
      color: "#d70015",
      createdAt: T0,
      updatedAt: T0,
    },
    {
      id: LABEL_CLIENT,
      title: "cliente",
      color: null,
      createdAt: T0,
      updatedAt: T1,
    },
  ];
}

const ROOT = "30";
const CHILD = "31";
const ARCHIVED = "32";
const MERGED = "33";

function projects(): EntityRecord<"projects">[] {
  const project = (
    id: string,
    over: Partial<EntityRecord<"projects">>,
  ): EntityRecord<"projects"> => ({
    id,
    parentId: null,
    kind: "STANDARD",
    title: `Projeto ${id}`,
    description: null,
    color: null,
    iconEmoji: null,
    icon: null,
    sortOrder: 1024,
    isPrivate: false,
    ownerId: null,
    memberIds: [],
    subscriberIds: [],
    workflowId: WORKFLOW,
    archivedAt: null,
    mergedIntoId: null,
    deletedAt: null,
    external: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  });
  return [
    project(ROOT, {
      title: "Lançamento",
      description: "O lançamento do **produto** de exemplo.",
      color: "#0071e3",
      iconEmoji: "🚀",
      subscriberIds: [
        {
          personId: ANA,
          reasons: ["MANUAL"],
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    }),
    project(CHILD, {
      parentId: ROOT,
      title: "Financeiro",
      isPrivate: true,
      ownerId: ANA,
      sortOrder: 2048,
      icon: ICON_PATH,
      memberIds: [
        { personId: ANA, createdAt: T0 },
        { personId: BRUNO, createdAt: T1 },
      ],
    }),
    project(ARCHIVED, {
      title: "Campanha antiga",
      archivedAt: T1,
      external: { source: "asana", id: "1200000000000032" },
    }),
    project(MERGED, {
      title: "Duplicado",
      mergedIntoId: ROOT,
      deletedAt: T2,
    }),
  ];
}

const TASK_PLAIN = "100";
const TASK_RECURRING = "101";
const TASK_TRASHED = "102";
const TASK_IMPORTED = "103";
const TASK_SUBTASK = "104";
const RECURRENCE = "110";

function tasks(): EntityRecord<"tasks">[] {
  const task = (
    id: string,
    over: Partial<EntityRecord<"tasks">>,
  ): EntityRecord<"tasks"> => ({
    id,
    projectId: ROOT,
    statusId: TODO,
    title: `Tarefa ${id}`,
    description: null,
    descriptionFormat: "MARKDOWN",
    priority: 0,
    startAt: null,
    dueAt: null,
    allDay: false,
    timezone: ZONE,
    doneAt: null,
    doneById: null,
    sortOrder: 1024,
    createdById: ANA,
    createdVia: "WEB",
    assigneeIds: [],
    labelIds: [],
    subscriberIds: [],
    recurrence: null,
    deletedAt: null,
    deletedById: null,
    external: null,
    importedAuthor: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  });
  const rule = {
    rrule: "FREQ=WEEKLY;BYDAY=FR",
    dtstart: "2026-01-02",
    timezone: ZONE,
    mode: "CALENDAR" as const,
  };
  return [
    task(TASK_PLAIN, {
      title: "Revisar o contrato de exemplo",
      description:
        "Ver a cláusula 3 com @bruno e o #101.\n\n- [ ] ler\n- [x] anotar",
      priority: 3,
      startAt: "2026-01-06T12:00:00-03:00",
      dueAt: "2026-01-09T12:00:00-03:00",
      allDay: true,
      statusId: DOING,
      createdVia: "MCP",
      createdById: ANA_AGENT,
      assigneeIds: [
        { personId: BRUNO, assignedById: ANA, createdAt: T1 },
        { personId: ANA, assignedById: null, createdAt: T0 },
      ],
      labelIds: [
        { labelId: LABEL_URGENT, createdAt: T0 },
        { labelId: LABEL_CLIENT, createdAt: T1 },
      ],
      subscriberIds: [
        {
          personId: BRUNO,
          reasons: ["ASSIGNEE", "MENTIONED"],
          createdAt: T1,
          updatedAt: T2,
        },
      ],
      updatedAt: T2,
    }),
    task(TASK_RECURRING, {
      title: "Relatório semanal",
      dueAt: "2026-01-16T12:00:00-03:00",
      allDay: true,
      recurrence: {
        id: RECURRENCE,
        ...rule,
        offsetDays: 0,
        shorthand: "weekly:sex",
        rollSeq: 2,
        lastRolledAt: T2,
        ical: recurrenceIcal(rule),
        createdAt: T0,
        updatedAt: T2,
      },
    }),
    task(TASK_TRASHED, {
      title: "Ideia descartada",
      deletedAt: T2,
      deletedById: BRUNO,
    }),
    task(TASK_IMPORTED, {
      projectId: CHILD,
      statusId: DONE,
      title: "Pagar fornecedor de exemplo",
      dueAt: "2026-01-07T18:00:00Z",
      doneAt: T2,
      doneById: BRUNO,
      createdVia: "IMPORT",
      external: { source: "trello", id: "5f0c0ffee0000000000000a1" },
      importedAuthor: {
        name: "Daniel Exemplo",
        email: "daniel@example.com",
        source: "trello",
      },
    }),
    task(TASK_SUBTASK, {
      title: "Separar os anexos",
      statusId: BACKLOG,
      sortOrder: 2048,
      createdVia: "API_KEY",
    }),
  ];
}

const COMPLETION = "120";

function completions(): EntityRecord<"completions">[] {
  return [
    {
      id: COMPLETION,
      taskId: TASK_RECURRING,
      recurrenceId: RECURRENCE,
      occurrenceDueAt: "2026-01-09T12:00:00-03:00",
      precedingDueAt: "2026-01-02T12:00:00-03:00",
      seq: 1,
      hadDueAt: true,
      timezone: ZONE,
      allDay: true,
      completedAt: T2,
      completedById: ANA,
      via: "WEB",
      nextDueAt: "2026-01-16T12:00:00-03:00",
      previousStartAt: null,
      nextStartAt: null,
      note: "Enviado ao time.",
      previousDtstart: "2026-01-02",
      createdAt: T2,
    },
  ];
}

const COMMENT_ROOT = "200";
const COMMENT_REPLY = "201";
const COMMENT_TOMBSTONE = "202";
const COMMENT_UNDER_TOMBSTONE = "203";
const COMMENT_PROJECT = "204";

function comments(): EntityRecord<"comments">[] {
  const comment = (
    id: string,
    over: Partial<EntityRecord<"comments">>,
  ): EntityRecord<"comments"> => ({
    id,
    entityType: "TASK",
    entityId: TASK_PLAIN,
    parentId: null,
    authorId: ANA,
    authorVia: "WEB",
    body: `Comentário ${id}`,
    reactions: [],
    editedAt: null,
    editedById: null,
    deletedAt: null,
    external: null,
    importedAuthor: null,
    createdAt: T1,
    updatedAt: T1,
    ...over,
  });
  return [
    comment(COMMENT_ROOT, {
      body: "@bruno pode olhar a cláusula?",
      reactions: [{ personId: BRUNO, emoji: "👍", createdAt: T2 }],
      editedAt: T2,
      editedById: ANA_AGENT,
      updatedAt: T2,
    }),
    comment(COMMENT_REPLY, {
      parentId: COMMENT_ROOT,
      authorId: BRUNO,
      body: "Olhei, está ok.",
    }),
    comment(COMMENT_TOMBSTONE, { body: null, deletedAt: T2, updatedAt: T2 }),
    comment(COMMENT_UNDER_TOMBSTONE, {
      parentId: COMMENT_TOMBSTONE,
      authorId: CARLA,
      authorVia: "IMPORT",
      entityId: TASK_PLAIN,
      body: "Resposta que ficou sob um comentário apagado.",
      external: { source: "trello", id: "5f0c0ffee0000000000000c3" },
      importedAuthor: {
        name: "Elisa Exemplo",
        email: null,
        source: "trello",
      },
    }),
    comment(COMMENT_PROJECT, {
      entityType: "PROJECT",
      entityId: ROOT,
      body: "Projeto aberto.",
      authorVia: "MCP",
      authorId: ANA_AGENT,
    }),
  ];
}

const ATTACHMENT = "300";
const ATTACHMENT_MISSING = "301";
const ATTACHMENT_NAME = "nota.txt";
const ATTACHMENT_BYTES = new TextEncoder().encode(
  "Nota de exemplo, gerada pelo script de fixtures.\n",
);

function attachments(): EntityRecord<"attachments">[] {
  return [
    {
      id: ATTACHMENT,
      taskId: TASK_PLAIN,
      commentId: COMMENT_ROOT,
      fileName: ATTACHMENT_NAME,
      contentType: "text/plain",
      size: ATTACHMENT_BYTES.length,
      sha256: sha256(ATTACHMENT_BYTES),
      uploadedById: ANA,
      uploadedVia: "WEB",
      path: `attachments/${ATTACHMENT}/${ATTACHMENT_NAME}`,
      completedAt: T1,
      deletedAt: null,
      external: null,
      createdAt: T1,
      updatedAt: T1,
    },
    {
      id: ATTACHMENT_MISSING,
      taskId: TASK_IMPORTED,
      commentId: null,
      fileName: "recibo.pdf",
      contentType: "application/pdf",
      size: 1234,
      sha256: "0".repeat(64),
      uploadedById: null,
      uploadedVia: "IMPORT",
      path: null,
      completedAt: T1,
      deletedAt: T2,
      external: { source: "trello", id: "5f0c0ffee0000000000000f1" },
      createdAt: T1,
      updatedAt: T2,
    },
  ];
}

function reminders(): EntityRecord<"reminders">[] {
  return [
    {
      id: "400",
      taskId: TASK_PLAIN,
      userId: ANA,
      kind: "ABSOLUTE",
      remindAt: "2026-01-08T09:00:00-03:00",
      relativeTo: null,
      relativeSeconds: null,
      createdById: ANA,
      external: null,
      createdAt: T1,
    },
    {
      id: "401",
      taskId: TASK_RECURRING,
      userId: BRUNO,
      kind: "RELATIVE",
      remindAt: null,
      relativeTo: "DUE",
      relativeSeconds: -3600,
      createdById: ANA_AGENT,
      external: null,
      createdAt: T1,
    },
  ];
}

function reviews(): EntityRecord<"reviews">[] {
  return [
    {
      id: "500",
      taskId: TASK_PLAIN,
      kind: "REVIEW",
      approverId: BRUNO,
      requestedById: ANA,
      requestedVia: "WEB",
      note: "Pode aprovar quando ler a cláusula 3?",
      onApprove: "complete",
      resolvedAt: null,
      resolvedById: null,
      outcome: null,
      completionId: null,
      afterCompletionId: null,
      external: null,
      createdAt: T1,
    },
    {
      id: "501",
      taskId: TASK_RECURRING,
      kind: "REVIEW",
      approverId: ANA,
      requestedById: BRUNO,
      requestedVia: "MCP",
      note: null,
      onApprove: "complete",
      resolvedAt: T2,
      resolvedById: ANA,
      outcome: "APPROVED",
      completionId: COMPLETION,
      afterCompletionId: null,
      external: null,
      createdAt: T1,
    },
  ];
}

function links(): EntityRecord<"links">[] {
  return [
    {
      id: "600",
      fromType: "TASK",
      fromId: TASK_SUBTASK,
      toType: "TASK",
      toId: TASK_PLAIN,
      kind: "SUBTASK_OF",
      createdById: ANA,
      createdAt: T1,
    },
    {
      id: "601",
      fromType: "TASK",
      fromId: TASK_PLAIN,
      toType: "TASK",
      toId: TASK_RECURRING,
      kind: "BLOCKS",
      createdById: BRUNO,
      createdAt: T2,
    },
  ];
}

function savedViews(): EntityRecord<"saved-views">[] {
  return [
    {
      id: "700",
      ownerId: null,
      name: "Urgentes do lançamento",
      slug: "urgentes-do-lancamento",
      filter: {
        and: [
          { field: "label", op: "eq", value: LABEL_URGENT },
          { field: "project", op: "eq", value: ROOT },
        ],
      },
      sort: [{ field: "dueAt", dir: "asc" }],
      groupBy: "status",
      layout: "kanban",
      external: null,
      createdAt: T1,
      updatedAt: T1,
    },
  ];
}

const ICON_PATH = "icons/31.png";

// NOTE: A 2x2 PNG built byte by byte, its pixels in a stored (uncompressed) deflate block, so the
// bytes never depend on a zlib version and the icon still decodes as a real image.
function tinyPng(): Uint8Array {
  const raw = new Uint8Array([
    0, 0, 113, 227, 0, 113, 227, 0, 255, 255, 255, 0, 113, 227,
  ]);
  const be32 = (n: number) =>
    new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  let a = 1;
  let b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  const zlib = new Uint8Array([
    0x78,
    0x01,
    0x01,
    raw.length & 255,
    raw.length >> 8,
    ~raw.length & 255,
    (~raw.length >> 8) & 255,
    ...raw,
    ...be32(((b << 16) | a) >>> 0),
  ]);
  const chunk = (type: string, data: Uint8Array) => {
    const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
    return [...be32(data.length), ...body, ...be32(crc32(body) >>> 0)];
  };
  return new Uint8Array([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...chunk("IHDR", new Uint8Array([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0])),
    ...chunk("IDAT", zlib),
    ...chunk("IEND", new Uint8Array()),
  ]);
}

function sha256(bytes: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function toJsonLines(records: readonly unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

export function syntheticArchive(): SyntheticArchive {
  const data: SyntheticArchive["data"] = {
    people: people(),
    workflows: workflows(),
    labels: labels(),
    projects: projects(),
    tasks: tasks(),
    completions: completions(),
    comments: comments(),
    attachments: attachments(),
    reminders: reminders(),
    reviews: reviews(),
    links: links(),
    "saved-views": savedViews(),
  };
  const encoder = new TextEncoder();
  const files = new Map<string, Uint8Array>();
  files.set("schema.json", encoder.encode(renderExportSchema()));
  for (const entity of ENTITY_NAMES) {
    files.set(entityFile(entity), encoder.encode(toJsonLines(data[entity])));
  }
  files.set(`attachments/${ATTACHMENT}/${ATTACHMENT_NAME}`, ATTACHMENT_BYTES);
  files.set(ICON_PATH, tinyPng());
  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    $schema: SCHEMA_ID,
    exportedAt: "2026-01-10T03:00:00Z",
    scope: "organization",
    source: {
      instanceUrl: "https://projects.example.com",
      appVersion: "0.0.0-fixture",
      edition: "saas",
      organization: {
        uuid: "00000000-0000-4000-8000-000000000001",
        slug: "exemplo",
        oldSlugs: ["exemplo-antigo"],
        ownsLegacyUrls: false,
        name: "Organização Exemplo",
      },
    },
    requestedBy: ANA,
    counts: Object.fromEntries(
      ENTITY_NAMES.map((entity) => [entity, data[entity].length]),
    ),
    files: [...files].map(([path, bytes]) => ({
      path,
      size: bytes.length,
      sha256: sha256(bytes),
    })),
    missing: [{ attachmentId: ATTACHMENT_MISSING, reason: "object_deleted" }],
  };
  return { manifest, data, files };
}

if (import.meta.main) {
  const index = process.argv.indexOf("--out");
  const out = index >= 0 ? process.argv[index + 1] : undefined;
  if (!out) {
    console.error("usage: bun scripts/portability/fixtures.ts --out <dir>");
    process.exit(2);
  }
  const archive = syntheticArchive();
  await Bun.write(
    `${out}/manifest.json`,
    `${JSON.stringify(archive.manifest, null, 2)}\n`,
  );
  for (const [path, bytes] of archive.files) {
    await Bun.write(`${out}/${path}`, bytes);
  }
  console.error(`wrote ${archive.files.size + 1} files to ${out}`);
}
