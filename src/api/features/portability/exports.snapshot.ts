// NOTE: fazer-ai/projects#677 (docs/portability.md 2.2, 2.5, 2.7 and 3.3, phase 1). The records of one
// export, read in the transaction the caller opened (REPEATABLE READ, READ ONLY, in the organization's
// row-level security context), so everything in the archive is one instant. Nothing here talks to the
// bucket: the attachments and the icons stored there are collected as keys for the zip phase to copy.
//
// Which rows go in is decided by the scope:
// - `organization`: every STANDARD project (private, archived and in the trash included) with what
//   hangs from it, every workflow and label, the shared saved views, and never a PERSONAL project or
//   anything under one (2.5);
// - `personal`: the person's Pessoal in the organization with what hangs from it, the workflow it
//   uses, the labels its tasks carry and the person's own saved views (2.7).
// A link goes in only when both its ends do, so nothing outside the scope is named by one.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Prisma } from "@/../generated/prisma/client";
import { resolveMentions } from "@/api/features/core/principals/mentions";
import { projectIconKey } from "@/api/features/core/principals/photos.service";
import type { TransactionClient } from "@/api/lib/tx";
import { formatInstant } from "@/shared/dates";
import { FILTER_FIELDS, type FilterField } from "@/shared/filter-dsl";
import { attachmentPath } from "@/shared/portability/archive";
import {
  type EntityName,
  type EntityRecord,
  recurrenceIcal,
  SOURCELESS_EXTERNAL,
} from "@/shared/portability/format";
import { savedViewGroupOf } from "@/shared/saved-view-group";
import { namedOperands } from "@/shared/saved-view-missing";

export type ExportScopeName = "organization" | "personal";

export interface SnapshotTarget {
  orgId: bigint;
  scope: ExportScopeName;
  // NOTE: Whose Pessoal a personal export reads; unused by an organization's.
  personId: bigint;
  // NOTE: Who asked (the manifest's `requestedBy`), always in the people even when it is an agent
  // with no record of its own in scope.
  requesterId?: bigint | null;
}

export interface SnapshotSink {
  write<E extends EntityName>(
    entity: E,
    record: EntityRecord<E>,
  ): Promise<void> | void;
  // NOTE: A file of the staging besides the records (an icon kept in the database), by its name in
  // the staging, written as it is read so no two are held at once.
  file(name: string, bytes: Uint8Array): Promise<void> | void;
  // NOTE: Asked before every page is read, so a cancelled run stops querying even in a pass that
  // writes nothing (the first pass over the tasks). Throws to stop.
  check?(): void;
}

// NOTE: The running snapshot's check, reached by the pagers without threading it through every call.
const pageCheck = new AsyncLocalStorage<() => void>();

// NOTE: What the zip phase copies from storage besides the staged records.
export interface SnapshotFiles {
  // NOTE: Every attachment record's object, by the record's id (2.1): its bytes go under
  // `attachments/<id>/<name>`.
  attachments: Array<{
    id: string;
    storageKey: string;
    fileName: string;
    size?: number;
  }>;
  // NOTE: A project's uploaded icon, as the project record names it (`icons/<number>.webp`): either a
  // bucket key, or, for an icon kept in the database, the name of the staging file its bytes went to.
  icons: Array<{
    path: string;
    storageKey: string | null;
    staged: string | null;
  }>;
}

export interface SnapshotResult {
  counts: Record<EntityName, number>;
  files: SnapshotFiles;
}

const PAGE = 1000;
const iso = (at: Date) => at.toISOString();
const isoOrNull = (at: Date | null) => (at ? at.toISOString() : null);
const day = (at: Date) => at.toISOString().slice(0, 10);
const str = (id: bigint) => id.toString();
const strOrNull = (id: bigint | null) => (id === null ? null : id.toString());

// NOTE: `external` of a row (2.2): the row's own import origin when it has one. A key with no source
// (a status's or a view's `externalId`, which a person sets through the API, or a task's from the
// importer of phase 0 that left no source) still travels, under the source `external`, so a round
// trip keeps it.
function externalOf(source: string | null | undefined, id: string | null) {
  if (!id) return null;
  return { source: source || SOURCELESS_EXTERNAL, id };
}

// NOTE: The column as the import wrote it (docs/portability.md 4.5); anything else is not one.
function importedAuthorOf(
  value: unknown,
): EntityRecord<"tasks">["importedAuthor"] {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== "string" || v.name === "") return null;
  if (typeof v.source !== "string" || v.source === "") return null;
  return {
    name: v.name,
    email: typeof v.email === "string" ? v.email : null,
    source: v.source,
  };
}

// NOTE: Cursor pages over a table by its global id, so a large organization is read in bounded
// batches inside the one snapshot.
async function* paged<T extends { id: bigint }>(
  fetch: (after: bigint | undefined) => Promise<T[]>,
): AsyncIterable<T> {
  let after: bigint | undefined;
  while (true) {
    pageCheck.getStore()?.();
    const rows = await fetch(after);
    for (const row of rows) yield row;
    if (rows.length < PAGE) return;
    after = rows[rows.length - 1]?.id;
  }
}

// NOTE: The rows hanging from a list of parents, by batches of parents and, inside each batch, by
// cursor pages of the rows themselves: one task with ten thousand comments is still read a page at a
// time.
async function* pagedUnder<T extends { id: bigint }>(
  parents: bigint[],
  fetch: (batch: bigint[], after: bigint | undefined) => Promise<T[]>,
): AsyncIterable<T> {
  for (const batch of chunks(parents))
    yield* paged((after) => fetch(batch, after));
}

const afterId = (id: bigint | undefined) =>
  id === undefined ? {} : { id: { gt: id } };

// NOTE: The people a saved view's filter names, through the user operands of `FILTER_FIELDS`, inside
// every nested predicate (4.5); `me` is the reader, not a person.
function filterPeople(node: unknown, into: (id: bigint) => void) {
  if (!node || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  for (const key of ["and", "or"])
    if (Array.isArray(n[key]))
      for (const child of n[key] as unknown[]) filterPeople(child, into);
  if (n.not) filterPeople(n.not, into);
  const field = n.field;
  if (
    typeof field !== "string" ||
    !Object.hasOwn(FILTER_FIELDS, field) ||
    FILTER_FIELDS[field as FilterField].kind !== "user"
  )
    return;
  const values = Array.isArray(n.value) ? n.value : [n.value];
  for (const value of values) {
    if (typeof value !== "string" && typeof value !== "number") continue;
    const text = String(value);
    if (/^\d+$/.test(text)) into(BigInt(text));
  }
}

// NOTE: fazer-ai/projects#1049. What the labels and statuses each view filters by are called, so an
// import that has no match for one can say which it was. One since deleted has no name to give.
async function operandNames(
  tx: TransactionClient,
  orgId: bigint,
  views: ReadonlyArray<{ filter: Prisma.JsonValue }>,
) {
  const named = views.map((view) => namedOperands(view.filter));
  const ids = (values: string[]) =>
    [...new Set(values.filter((id) => /^\d{1,18}$/.test(id)))].map(BigInt);
  const labels = await tx.label.findMany({
    where: { orgId, id: { in: ids(named.flatMap((n) => n.label)) } },
    select: { id: true, title: true },
  });
  const statuses = await tx.taskStatus.findMany({
    where: { orgId, id: { in: ids(named.flatMap((n) => n.status)) } },
    select: { id: true, name: true, workflow: { select: { name: true } } },
  });
  const titles = new Map(labels.map((l) => [l.id.toString(), l.title]));
  const byStatus = new Map(statuses.map((s) => [s.id.toString(), s]));
  return named.map((of) => [
    ...[...new Set(of.label)].flatMap((id) => {
      const name = titles.get(id);
      return name
        ? [{ field: "label" as const, id, name, workflow: null }]
        : [];
    }),
    ...[...new Set(of.status)].flatMap((id) => {
      const status = byStatus.get(id);
      return status
        ? [
            {
              field: "status" as const,
              id,
              name: status.name,
              workflow: status.workflow.name,
            },
          ]
        : [];
    }),
  ]);
}

function chunks<T>(values: T[], size = PAGE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size)
    out.push(values.slice(i, i + size));
  return out;
}

export async function readSnapshot(
  tx: TransactionClient,
  target: SnapshotTarget,
  sink: SnapshotSink,
): Promise<SnapshotResult> {
  return pageCheck.run(
    () => sink.check?.(),
    () => readSnapshotIn(tx, target, sink),
  );
}

async function readSnapshotIn(
  tx: TransactionClient,
  target: SnapshotTarget,
  sink: SnapshotSink,
): Promise<SnapshotResult> {
  const { orgId } = target;
  const counts = {
    people: 0,
    workflows: 0,
    labels: 0,
    projects: 0,
    tasks: 0,
    completions: 0,
    comments: 0,
    attachments: 0,
    reminders: 0,
    reviews: 0,
    links: 0,
    "saved-views": 0,
  } satisfies Record<EntityName, number>;
  const write = async <E extends EntityName>(
    entity: E,
    record: EntityRecord<E>,
  ) => {
    counts[entity] += 1;
    await sink.write(entity, record);
  };
  const files: SnapshotFiles = { attachments: [], icons: [] };
  const people = new Set<bigint>();
  const person = (id: bigint | null) => {
    if (id !== null) people.add(id);
    return strOrNull(id);
  };

  // NOTE: Projects first, since every other entity is chosen by the projects it hangs from.
  const projectWhere: Prisma.ProjectWhereInput =
    target.scope === "organization"
      ? { orgId, kind: "STANDARD" }
      : { orgId, kind: "PERSONAL", ownerId: target.personId };
  // NOTE: Only what references need, for every project in scope; the payloads (description, members,
  // icon, subscribers) are read and written a page at a time below.
  const projectRefs = await tx.project.findMany({
    where: projectWhere,
    orderBy: { id: "asc" },
    select: { id: true, number: true, workflowId: true },
  });
  const projectNumber = new Map<bigint, bigint>(
    projectRefs.map((p) => [p.id, p.number]),
  );
  const projectIds = projectRefs.map((p) => p.id);
  const workflowIds = new Set(projectRefs.map((p) => p.workflowId));

  // NOTE: Tasks, read once to learn their numbers and the labels and statuses they use; written
  // after the workflows and labels, in the order of the archive (format.ts, ENTITIES).
  const taskWhere: Prisma.TaskWhereInput =
    target.scope === "organization"
      ? { orgId, project: { kind: "STANDARD" } }
      : { orgId, projectId: { in: projectIds } };
  const taskNumber = new Map<bigint, bigint>();
  const labelIds = new Set<bigint>();
  for await (const task of paged((after) =>
    tx.task.findMany({
      where: { ...taskWhere, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take: PAGE,
      select: {
        id: true,
        number: true,
        status: { select: { workflowId: true } },
        labels: { select: { labelId: true } },
      },
    }),
  )) {
    taskNumber.set(task.id, task.number);
    workflowIds.add(task.status.workflowId);
    for (const label of task.labels) labelIds.add(label.labelId);
  }
  const taskIds = [...taskNumber.keys()];
  const entityNumber = (type: string, id: bigint) =>
    type === "TASK"
      ? taskNumber.get(id)
      : type === "PROJECT"
        ? projectNumber.get(id)
        : undefined;

  // NOTE: Workflows: every one of an organization's (they are the organization's, not a project's);
  // for a personal export, the ones its projects and tasks use.
  const workflows = await tx.taskWorkflow.findMany({
    where:
      target.scope === "organization"
        ? { orgId }
        : { orgId, id: { in: [...workflowIds] } },
    orderBy: { id: "asc" },
    include: { statuses: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] } },
  });
  for (const workflow of workflows) {
    await write("workflows", {
      id: str(workflow.id),
      name: workflow.name,
      isDefault: workflow.isDefault,
      statuses: workflow.statuses.map((status) => ({
        id: str(status.id),
        name: status.name,
        category: status.category,
        color: status.color,
        sortOrder: status.sortOrder,
        isDefault: status.isDefault,
        external: externalOf(status.externalSource, status.externalId),
        createdAt: iso(status.createdAt),
        updatedAt: iso(status.updatedAt),
      })),
      external: externalOf(workflow.externalSource, workflow.externalId),
      createdAt: iso(workflow.createdAt),
      updatedAt: iso(workflow.updatedAt),
    });
  }

  const labels = await tx.label.findMany({
    where:
      target.scope === "organization"
        ? { orgId }
        : { orgId, id: { in: [...labelIds] } },
    orderBy: { id: "asc" },
  });
  for (const label of labels) {
    await write("labels", {
      id: str(label.id),
      title: label.title,
      color: label.color,
      createdAt: iso(label.createdAt),
      updatedAt: iso(label.updatedAt),
    });
  }

  for (const batch of chunks(projectIds)) {
    const [projects, projectSubscribers] = await Promise.all([
      tx.project.findMany({
        where: { orgId, id: { in: batch } },
        orderBy: { id: "asc" },
        include: {
          members: { orderBy: { userId: "asc" } },
          // NOTE: Never the bytes here: an icon kept in the database is read on its own below and
          // written to the staging, so no page of projects holds them.
          icon: {
            select: {
              id: true,
              storage: true,
              publishedAt: true,
              removedAt: true,
            },
          },
        },
      }),
      subscriptionsOf(tx, "PROJECT", batch),
    ]);
    for (const project of projects) {
      // NOTE: A project's description and a review's note keep no mention ids of their own, so the
      // handles in them are read by the app's one resolver, for the same reason as a task's (4.4).
      if (project.description)
        for (const id of (await resolveMentions(tx, project.description, orgId))
          .userIds)
          person(id);
      // NOTE: An icon is exported only while it is the project's published one; an emoji travels in
      // `iconEmoji`. A rendition kept in the database goes as its bytes, one in the bucket as its key.
      const icon =
        project.icon?.publishedAt && !project.icon.removedAt
          ? project.icon
          : null;
      let iconPath: string | null = null;
      if (icon?.storage === "BUCKET") {
        iconPath = `icons/${project.number}.webp`;
        files.icons.push({
          path: iconPath,
          storageKey: projectIconKey(icon.id, "large"),
          staged: null,
        });
      } else if (icon) {
        const stored = await tx.profilePhoto.findUnique({
          where: { id: icon.id },
          select: { large: true },
        });
        if (stored?.large) {
          iconPath = `icons/${project.number}.webp`;
          await sink.file(iconPath, new Uint8Array(stored.large));
          files.icons.push({
            path: iconPath,
            storageKey: null,
            staged: iconPath,
          });
        }
      }
      await write("projects", {
        id: str(project.number),
        parentId:
          project.parentId === null
            ? null
            : strOrNull(projectNumber.get(project.parentId) ?? null),
        kind: project.kind === "PERSONAL" ? "PERSONAL" : "STANDARD",
        title: project.title,
        description: project.description,
        color: project.color,
        iconEmoji: project.iconEmoji,
        icon: iconPath,
        sortOrder: project.sortOrder,
        isPrivate: project.isPrivate,
        ownerId: person(project.ownerId),
        memberIds: project.members.map((m) => ({
          personId: person(m.userId) as string,
          createdAt: iso(m.createdAt),
        })),
        subscriberIds: (projectSubscribers.get(project.id) ?? []).map((s) => ({
          personId: person(s.userId) as string,
          reasons: s.reasons,
          createdAt: iso(s.createdAt),
          updatedAt: iso(s.updatedAt),
        })),
        workflowId: str(project.workflowId),
        archivedAt: isoOrNull(project.archivedAt),
        mergedIntoId:
          project.mergedIntoId === null
            ? null
            : strOrNull(projectNumber.get(project.mergedIntoId) ?? null),
        deletedAt: isoOrNull(project.deletedAt),
        external: externalOf(project.externalSource, project.externalId),
        createdAt: iso(project.createdAt),
        updatedAt: iso(project.updatedAt),
      });
    }
  }

  for (const batch of chunks(taskIds)) {
    const [tasks, subscribers] = await Promise.all([
      tx.task.findMany({
        where: { orgId, id: { in: batch } },
        orderBy: { id: "asc" },
        include: {
          assignees: { orderBy: { userId: "asc" } },
          labels: { orderBy: { labelId: "asc" } },
          recurrence: true,
        },
      }),
      subscriptionsOf(tx, "TASK", batch),
    ]);
    for (const task of tasks) {
      // NOTE: Whoever the description mentions is in the people, so the import maps the handle in
      // the markdown even for an agent with nothing else in scope (4.4); the column itself is derived
      // and stays out.
      for (const id of task.mentionUserIds) person(id);
      const zone = task.timezone;
      const at = (value: Date | null) =>
        value ? formatInstant(value, zone) : null;
      const rule = task.recurrence;
      await write("tasks", {
        id: str(task.number),
        projectId: str(projectNumber.get(task.projectId) ?? task.projectId),
        statusId: str(task.statusId),
        title: task.title,
        description: task.description,
        descriptionFormat: "MARKDOWN",
        priority: task.priority,
        startAt: at(task.startAt),
        dueAt: at(task.dueAt),
        allDay: task.allDay,
        timezone: zone,
        doneAt: at(task.doneAt),
        doneById: person(task.doneById),
        sortOrder: task.sortOrder,
        createdById: person(task.createdById) as string,
        createdVia: task.createdVia,
        assigneeIds: task.assignees.map((a) => ({
          personId: person(a.userId) as string,
          assignedById: person(a.assignedById),
          createdAt: iso(a.createdAt),
        })),
        labelIds: task.labels.map((l) => ({
          labelId: str(l.labelId),
          createdAt: iso(l.createdAt),
        })),
        subscriberIds: (subscribers.get(task.id) ?? []).map((s) => ({
          personId: person(s.userId) as string,
          reasons: s.reasons,
          createdAt: iso(s.createdAt),
          updatedAt: iso(s.updatedAt),
        })),
        recurrence: rule
          ? {
              id: str(rule.id),
              rrule: rule.rrule,
              dtstart: day(rule.dtstart),
              timezone: rule.timezone,
              mode: rule.mode,
              offsetDays: rule.offsetDays,
              shorthand: rule.shorthand,
              rollSeq: rule.rollSeq,
              lastRolledAt: isoOrNull(rule.lastRolledAt),
              ical: recurrenceIcal({
                rrule: rule.rrule,
                dtstart: day(rule.dtstart),
                timezone: rule.timezone,
                mode: rule.mode,
              }),
              createdAt: iso(rule.createdAt),
              updatedAt: iso(rule.updatedAt),
            }
          : null,
        deletedAt: isoOrNull(task.deletedAt),
        deletedById: person(task.deletedById),
        external: externalOf(task.externalSource, task.externalId),
        importedAuthor: importedAuthorOf(task.importedAuthor),
        // NOTE: fazer-ai/projects#1241. A task merged into one outside the export's scope says only
        // that it was merged: null, as a project's `mergedIntoId`.
        mergedIntoId:
          task.mergedIntoId === null
            ? null
            : strOrNull(taskNumber.get(task.mergedIntoId) ?? null),
        createdAt: iso(task.createdAt),
        updatedAt: iso(task.updatedAt),
      });
    }
  }

  {
    const completions = pagedUnder(taskIds, (batch, last) =>
      tx.taskCompletion.findMany({
        where: { orgId, taskId: { in: batch }, ...afterId(last) },
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    );
    for await (const c of completions) {
      await write("completions", {
        id: str(c.id),
        taskId: str(taskNumber.get(c.taskId) ?? c.taskId),
        recurrenceId: strOrNull(c.recurrenceId),
        occurrenceDueAt: iso(c.occurrenceDueAt),
        precedingDueAt: isoOrNull(c.precedingDueAt),
        seq: c.seq,
        hadDueAt: c.hadDueAt,
        timezone: c.timezone,
        allDay: c.allDay,
        completedAt: iso(c.completedAt),
        completedById: person(c.completedById),
        via: c.via,
        nextDueAt: isoOrNull(c.nextDueAt),
        previousStartAt: isoOrNull(c.previousStartAt),
        nextStartAt: isoOrNull(c.nextStartAt),
        note: c.note,
        previousDtstart: day(c.previousDtstart),
        createdAt: iso(c.createdAt),
      });
    }
  }

  // NOTE: Comments on the tasks and projects in scope. A deleted comment is a tombstone with no body
  // (2.2): a person deleted that text, and an export is not a way around it.
  const commentTargets: Array<{ type: "TASK" | "PROJECT"; ids: bigint[] }> = [
    { type: "PROJECT", ids: projectIds },
    { type: "TASK", ids: taskIds },
  ];
  const commentIds = new Set<bigint>();
  for (const { type, ids } of commentTargets) {
    {
      const comments = pagedUnder(ids, (batch, last) =>
        tx.comment.findMany({
          where: {
            orgId,
            entityType: type,
            entityId: { in: batch },
            ...afterId(last),
          },
          orderBy: { id: "asc" },
          take: PAGE,
          include: {
            reactions: { orderBy: [{ createdAt: "asc" }, { userId: "asc" }] },
          },
        }),
      );
      for await (const c of comments) {
        commentIds.add(c.id);
        if (!c.deletedAt) for (const id of c.mentionUserIds) person(id);
        await write("comments", {
          id: str(c.id),
          entityType: type,
          entityId: str(entityNumber(type, c.entityId) ?? c.entityId),
          parentId: strOrNull(c.parentId),
          authorId: person(c.authorId) as string,
          authorVia: c.authorVia,
          body: c.deletedAt ? null : c.body,
          reactions: c.reactions.map((r) => ({
            personId: person(r.userId) as string,
            emoji: r.emoji,
            createdAt: iso(r.createdAt),
          })),
          editedAt: isoOrNull(c.editedAt),
          editedById: person(c.editedById),
          deletedAt: isoOrNull(c.deletedAt),
          external: externalOf(c.externalSource, c.externalId),
          importedAuthor: importedAuthorOf(c.importedAuthor),
          mergedFromTaskId:
            c.mergedFromTaskId === null
              ? null
              : strOrNull(taskNumber.get(c.mergedFromTaskId) ?? null),
          createdAt: iso(c.createdAt),
          updatedAt: iso(c.updatedAt),
        });
      }
    }
  }

  // NOTE: Only files whose object is still in the bucket: READY, not taken by the sweep. A removed
  // file inside its 7 days of retention is still restorable, so it goes, with `deletedAt` (2.2).
  {
    const attachments = pagedUnder(taskIds, (batch, last) =>
      tx.attachment.findMany({
        where: {
          orgId,
          taskId: { in: batch },
          status: "READY",
          sweptAt: null,
          objectDeletedAt: null,
          sha256: { not: null },
          ...afterId(last),
        },
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    );
    for await (const a of attachments) {
      const id = str(a.id);
      files.attachments.push({
        id,
        storageKey: a.storageKey,
        fileName: a.fileName,
        size: a.size,
      });
      await write("attachments", {
        id,
        taskId: str(taskNumber.get(a.taskId) ?? a.taskId),
        commentId:
          a.commentId !== null && commentIds.has(a.commentId)
            ? str(a.commentId)
            : null,
        fileName: a.fileName,
        contentType: a.contentType,
        size: a.size,
        sha256: a.sha256 as string,
        uploadedById: person(a.uploadedById),
        uploadedVia: a.uploadedVia,
        // NOTE: Where the file will sit in the zip; the zip phase writes null when the export was
        // asked without files or the object could not be read (3.3).
        path: attachmentPath(id, a.fileName),
        completedAt: isoOrNull(a.completedAt),
        deletedAt: isoOrNull(a.deletedAt),
        external: externalOf(a.externalSource, a.externalId),
        createdAt: iso(a.createdAt),
        updatedAt: iso(a.updatedAt),
      });
    }
  }

  {
    const reminders = pagedUnder(taskIds, (batch, last) =>
      tx.reminder.findMany({
        where: { orgId, taskId: { in: batch }, ...afterId(last) },
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    );
    for await (const r of reminders) {
      await write("reminders", {
        id: str(r.id),
        taskId: str(taskNumber.get(r.taskId) ?? r.taskId),
        userId: person(r.userId) as string,
        kind: r.kind,
        remindAt: isoOrNull(r.remindAt),
        relativeTo: r.relativeTo,
        relativeSeconds: r.relativeSeconds,
        createdById: person(r.createdById) as string,
        external: externalOf(r.externalSource, r.externalId),
        createdAt: iso(r.createdAt),
      });
    }
  }

  {
    const reviews = pagedUnder(taskIds, (batch, last) =>
      tx.taskWait.findMany({
        where: { orgId, taskId: { in: batch }, ...afterId(last) },
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    );
    for await (const w of reviews) {
      if (w.note)
        for (const id of (await resolveMentions(tx, w.note, orgId)).userIds)
          person(id);
      await write("reviews", {
        id: str(w.id),
        taskId: str(taskNumber.get(w.taskId) ?? w.taskId),
        kind: w.kind,
        approverId: person(w.approverId),
        requestedById: person(w.requestedById) as string,
        requestedVia: w.requestedVia,
        note: w.note,
        onApprove: w.onApprove,
        resolvedAt: isoOrNull(w.resolvedAt),
        resolvedById: person(w.resolvedById),
        outcome: w.outcome,
        completionId: strOrNull(w.completionId),
        afterCompletionId: strOrNull(w.afterCompletionId),
        external: externalOf(w.externalSource, w.externalId),
        createdAt: iso(w.createdAt),
      });
    }
  }

  // NOTE: A link only when both of its ends are in scope: a link from a shared task to a task in
  // someone's Pessoal would otherwise name it. The organization's export reads every link of the
  // organization; a personal one reads only the links from its own tasks and project, by batches, so
  // a small Pessoal does not scan the organization's.
  const writeLink = async (link: {
    id: bigint;
    fromType: string;
    fromId: bigint;
    toType: string;
    toId: bigint;
    kind: EntityRecord<"links">["kind"];
    createdById: bigint;
    createdAt: Date;
  }) => {
    const from = entityNumber(link.fromType, link.fromId);
    const to = entityNumber(link.toType, link.toId);
    if (from === undefined || to === undefined) return;
    await write("links", {
      id: str(link.id),
      fromType: link.fromType as "TASK" | "PROJECT",
      fromId: str(from),
      toType: link.toType as "TASK" | "PROJECT",
      toId: str(to),
      kind: link.kind,
      createdById: person(link.createdById) as string,
      createdAt: iso(link.createdAt),
    });
  };
  if (target.scope === "organization") {
    for await (const link of paged((after) =>
      tx.entityLink.findMany({
        where: {
          orgId,
          fromType: { in: ["TASK", "PROJECT"] },
          toType: { in: ["TASK", "PROJECT"] },
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    ))
      await writeLink(link);
  } else {
    for (const [type, ids] of [
      ["PROJECT", projectIds],
      ["TASK", taskIds],
    ] as const)
      for await (const link of pagedUnder(ids, (batch, last) =>
        tx.entityLink.findMany({
          where: {
            orgId,
            fromType: type,
            fromId: { in: batch },
            toType: { in: ["TASK", "PROJECT"] },
            ...afterId(last),
          },
          orderBy: { id: "asc" },
          take: PAGE,
        }),
      ))
        await writeLink(link);
  }

  const views = await tx.savedView.findMany({
    where: {
      orgId,
      deletedAt: null,
      ownerId: target.scope === "organization" ? null : target.personId,
    },
    orderBy: { id: "asc" },
  });
  // NOTE: Only members of the organization: a filter's operand is checked for its shape, not its
  // membership, and the people of an archive are never someone from the global table who was never
  // here (the record of anything they did in scope is what brings in a former member).
  const filterIds = new Set<bigint>();
  for (const view of views)
    filterPeople(view.filter, (id) => filterIds.add(id));
  if (filterIds.size > 0) {
    // NOTE: A member, or an agent whose owner is one (an agent is never a member itself).
    const agents = await tx.user.findMany({
      where: { id: { in: [...filterIds] }, kind: "AGENT" },
      select: { id: true, ownerId: true },
    });
    const candidates = [
      ...filterIds,
      ...agents.flatMap((a) => (a.ownerId === null ? [] : [a.ownerId])),
    ];
    const members = new Set(
      (
        await tx.organizationMember.findMany({
          where: { orgId, userId: { in: candidates } },
          select: { userId: true },
        })
      ).map((m) => m.userId),
    );
    for (const id of filterIds) if (members.has(id)) people.add(id);
    for (const a of agents)
      if (a.ownerId !== null && members.has(a.ownerId)) people.add(a.id);
  }
  const operands = await operandNames(tx, orgId, views);
  for (const [i, view] of views.entries()) {
    const named = operands[i] ?? [];
    await write("saved-views", {
      id: str(view.id),
      ownerId: person(view.ownerId),
      name: view.name,
      slug: view.slug,
      filter: view.filter,
      ...(named.length > 0 ? { operands: named } : {}),
      sort: view.sort,
      groupBy: savedViewGroupOf(view),
      layout: view.layout,
      external: externalOf(view.externalSource, view.externalId),
      createdAt: iso(view.createdAt),
      updatedAt: iso(view.updatedAt),
    });
  }

  // NOTE: People last, once every record named its own: everyone referenced, plus, for an
  // organization, every member (with their role), and the owner of each agent among them, so an
  // import can map an agent's work to its person (4.5).
  const memberships = await tx.organizationMember.findMany({
    where: { orgId },
    select: { userId: true, role: true },
  });
  const roleOf = new Map(memberships.map((m) => [m.userId, m.role]));
  if (target.scope === "organization")
    for (const m of memberships) people.add(m.userId);
  else people.add(target.personId);
  if (target.requesterId) people.add(target.requesterId);
  const users = new Map<bigint, PersonRow>();
  let pending = [...people];
  while (pending.length > 0) {
    const rows = await tx.user.findMany({
      where: { id: { in: pending } },
      select: PERSON_SELECT,
    });
    pending = [];
    for (const row of rows) {
      users.set(row.id, row);
      if (
        row.ownerId !== null &&
        !users.has(row.ownerId) &&
        !people.has(row.ownerId)
      ) {
        people.add(row.ownerId);
        pending.push(row.ownerId);
      }
    }
  }
  for (const row of [...users.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )) {
    await write("people", {
      id: str(row.id),
      kind: row.kind,
      handle: row.handle,
      name: row.name,
      email: row.kind === "HUMAN" ? row.email : null,
      timezone: row.timezone,
      ownerId: strOrNull(row.ownerId),
      isDefaultAgent: row.isDefaultAgent,
      orgRole: roleOf.get(row.id) ?? null,
      deactivatedAt: isoOrNull(row.deactivatedAt),
    });
  }

  return { counts, files };
}

const PERSON_SELECT = {
  id: true,
  kind: true,
  handle: true,
  name: true,
  email: true,
  timezone: true,
  ownerId: true,
  isDefaultAgent: true,
  deactivatedAt: true,
} as const;

type PersonRow = {
  id: bigint;
  kind: "HUMAN" | "AGENT";
  handle: string;
  name: string | null;
  email: string | null;
  timezone: string;
  ownerId: bigint | null;
  isDefaultAgent: boolean;
  deactivatedAt: Date | null;
};

async function subscriptionsOf(
  tx: TransactionClient,
  entityType: "TASK" | "PROJECT",
  ids: bigint[],
) {
  const out = new Map<
    bigint,
    Array<{
      userId: bigint;
      reasons: EntityRecord<"tasks">["subscriberIds"][number]["reasons"];
      createdAt: Date;
      updatedAt: Date;
    }>
  >();
  for (const batch of chunks(ids)) {
    const rows = await tx.entitySubscription.findMany({
      where: { entityType, entityId: { in: batch } },
      orderBy: [{ entityId: "asc" }, { userId: "asc" }],
    });
    for (const row of rows) {
      // NOTE: A subscription with no reason left is not one (the app deletes those); the format
      // requires at least one.
      if (row.reasons.length === 0) continue;
      const list = out.get(row.entityId) ?? [];
      list.push({
        userId: row.userId,
        reasons: [...new Set(row.reasons)],
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
      out.set(row.entityId, list);
    }
  }
  return out;
}
