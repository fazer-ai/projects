// NOTE: fazer-ai/projects#947 (docs/portability.md 4.3, 4.5, 4.6 and 5.4). `writeImport`, the only code
// that writes imported data. It takes the organization from the run, never from the archive, and
// writes in the four phases of 4.6, each a checkpoint of its own:
// 1. the workflows and labels, then project by project (parents first) one transaction that writes
//    the project and everything that hangs from it: its tasks with their final trash state, their
//    assignees, labels, subscriptions, rule, completions, reminders and reviews, and the comments;
// 2. once every project is in, the rows that can join two of them: links, the merge pointers, and
//    the shared saved views, in batches;
// 3. outside any transaction, the files: each attachment through the server write
//    (`stageAndWrite`, then `finishStaged` with its restore entry) and each uploaded project icon;
// 4. the pass of references (4.4, fazer-ai/projects#948): every markdown field the run wrote has its
//    references, mentions and links rewritten through the maps, each row in the transaction that stamps
//    its `links_resolved_at`, so a resume rewrites only what is still to do and never twice.
//
// Which row is already here is the one rule of 4.3, in its order, for every record: the record's key
// (its `external`, or the archive's source with its id), the native lookup when that origin is the
// destination itself, the external lookup, and only then a create. A found row is never updated.
// An organization's archive never writes into anyone's Pessoal: a row found inside one counts as
// already here and nothing is written under it. A skipped task keeps its own state (rule,
// completions, an open review); only what is independent of it (comments, reactions, files, links,
// subscriptions, settled reviews) may come in under it. Every activity is born dispatched, so an
// import notifies nobody, and a reminder whose moment has passed gets no job.

import { Prisma } from "@/../generated/prisma/client";
import type { StagedWrite } from "@/api/features/attachments/attachments.model";
import { holdStorageRoom } from "@/api/features/attachments/attachments.quota";
import {
  finishStaged,
  stageAndWrite,
} from "@/api/features/attachments/attachments.server-write";
import {
  bucketClient,
  deleteObject,
} from "@/api/features/attachments/attachments.storage";
import {
  activityData,
  type RecordActivityInput,
} from "@/api/features/core/activity/activity.data";
import {
  type PhotoHolder,
  publishStaged,
  stagePhoto,
} from "@/api/features/core/principals/photos.service";
import {
  closesSubtaskCycle,
  TASK_LINK_TREE_LOCK_KEY,
} from "@/api/features/tasks/links/links.tree";
import { PROJECT_TREE_LOCK_KEY } from "@/api/features/tasks/projects/projects.lock";
import { ensurePersonalInbox } from "@/api/features/tasks/projects/projects.service";
import {
  restoreCompletion,
  restoreRecurrence,
} from "@/api/features/tasks/recurrence/recurrence.service";
import { syncReminder } from "@/api/features/tasks/reminders/reminders.schedule";
import { restoreReview } from "@/api/features/tasks/reviews/reviews.service";
import { statusInWorkflow } from "@/api/features/tasks/tasks/tasks.service";
import logger from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import { RestoreRefusedError } from "@/api/lib/restore-error";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import {
  FILTER_FIELDS,
  type FilterField,
  type FilterNode,
  type FilterScalar,
} from "@/shared/filter-dsl";
import { extractMentionHandles, markdownToText } from "@/shared/markdown";
import {
  type EntityRecord,
  SOURCELESS_EXTERNAL,
} from "@/shared/portability/format";
import type { Loss, NeutralModel } from "@/shared/portability/neutral";
import type { ZipReader } from "@/shared/portability/zip";
import { savedViewGroupColumns } from "@/shared/saved-view-group";
import {
  type MissingField,
  type MissingOperand,
  missingMarker,
  missingOperands,
  readMarker,
} from "@/shared/saved-view-missing";
import type { ImportPlan } from "./imports.plan";
import {
  type RewriteContext,
  rewriteImportedMarkdown,
} from "./imports.rewrite";

export type ReportEntity =
  | "workflows"
  | "statuses"
  | "labels"
  | "projects"
  | "tasks"
  | "completions"
  | "comments"
  | "attachments"
  | "reminders"
  | "reviews"
  | "links"
  | "saved-views"
  | "icons";

export interface ImportReport {
  created: Record<ReportEntity, number>;
  skipped: Record<ReportEntity, number>;
  losses: Loss[];
}

export interface WriteTarget {
  orgId: bigint;
  importId: bigint;
  // NOTE: Whoever runs the import: the author of what an unmapped person authored (4.5).
  importerId: bigint;
  orgUuid: string;
  // NOTE: The run was asked to leave the archive's files out (4.6, the way past files over the quota).
  withoutFiles?: boolean;
  // NOTE: fazer-ai/projects#976: the shared project the archive's root projects go under, chosen in
  // review; absent or null is the organization's root.
  parentId?: bigint | null;
}

// NOTE: A personal archive's destination (4.2, 4.3): the Pessoal of its recipient, which every row lands
// in and every write is held to, and whether the recipient exported it (the native lookup's condition).
interface PersonalScope {
  recipientId: bigint;
  exporter: boolean;
  projectId: bigint;
  workflowId: bigint;
}

// NOTE: A tombstone's body: a deleted comment comes back deleted, and the column refuses a blank text.
// The app never shows a deleted comment's body, and the export writes it as null (2.2).
export const TOMBSTONE_BODY = "(comentário apagado)";

const REPORT_ENTITIES: ReportEntity[] = [
  "workflows",
  "statuses",
  "labels",
  "projects",
  "tasks",
  "completions",
  "comments",
  "attachments",
  "reminders",
  "reviews",
  "links",
  "saved-views",
  "icons",
];

export function emptyReport(): ImportReport {
  const zero = () =>
    Object.fromEntries(REPORT_ENTITIES.map((e) => [e, 0])) as Record<
      ReportEntity,
      number
    >;
  return { created: zero(), skipped: zero(), losses: [] };
}

// NOTE: `home` is the archive's own id of a record whose key has no source of its own (fazer-ai/projects
// #968): the key names no origin, so only that id finds the row when the archive comes back home.
type Key = { source: string; id: string; home?: string };

// NOTE: The origin of a key before any personal scope an earlier personal import left on it (4.3,
// step 2).
function originOf(source: string): string {
  return source.replace(/:person:\d+$/, "");
}

const date = (value: string) => new Date(value);
const dateOrNull = (value: string | null | undefined) =>
  value ? new Date(value) : null;

// NOTE: An id of the archive read as one of ours, for the native lookup; anything else is no id.
function nativeBigint(id: string): bigint | null {
  return /^\d{1,18}$/.test(id) ? BigInt(id) : null;
}

class IconTakenError extends Error {}

interface FoundTask {
  id: bigint;
  projectId: bigint;
  // NOTE: Created by this run (or by an earlier attempt of it): its own state is already complete,
  // since a task and its state are written in one transaction.
  created: boolean;
  // NOTE: Inside someone's Pessoal: counted as here, nothing written under it.
  excluded: boolean;
  doneAt: Date | null;
  deletedAt: Date | null;
}

type RewriteContextOfRun = RewriteContext & {
  userOfHandle: Map<string, bigint>;
  // NOTE: the task here each file of the archive hangs from, by the file's id there.
  fileTask: Map<string, bigint | null>;
  writtenAt: Record<
    "task" | "project" | "comment",
    Map<
      bigint,
      { at: number; text: string | null; record?: EntityRecord<"tasks"> }
    >
  >;
};

interface FoundProject {
  id: bigint;
  workflowId: bigint;
  excluded: boolean;
  created: boolean;
}

export class ImportWriter {
  readonly report = emptyReport();
  private readonly source: string;
  private readonly people = new Map<string, bigint | null>();
  private readonly personRecord = new Map<string, EntityRecord<"people">>();
  private readonly workflows = new Map<string, bigint>();
  private readonly statuses = new Map<string, bigint>();
  // NOTE: the archive's statuses a task takes under another name here (`status_merged`): near enough
  // for a task, not for a filter, which would show other tasks (fazer-ai/projects#1049).
  private readonly statusesMerged = new Set<string>();
  private readonly labels = new Map<string, bigint>();
  private readonly projects = new Map<string, FoundProject>();
  private readonly tasks = new Map<string, FoundTask>();
  private readonly comments = new Map<string, bigint>();
  // NOTE: the stored file of each archive attachment the file phase found or published, which is what
  // the rewrite's attachment links follow (Codex r1 on #975).
  private readonly files = new Map<string, bigint>();
  private readonly itemsOfRun = new Set<string>();
  // NOTE: the archive's comments found here as a reply, which no reply may take as its thread.
  private readonly notRoots = new Set<string>();
  // NOTE: the comment keys reached so far, each by the archive comment that took it.
  private readonly claimedComments = new Map<string, string>();
  private personal: PersonalScope | null = null;

  constructor(
    private readonly target: WriteTarget,
    private readonly model: NeutralModel,
    private readonly plan: ImportPlan,
    private readonly now: () => Date = () => new Date(),
    // NOTE: Asked before each phase and each project's transaction: an organization suspended or
    // scheduled for deletion while the run writes stops it there (the run stays resumable).
    private readonly guard: () => Promise<void> = async () => {},
  ) {
    this.source = model.source.key;
    for (const person of plan.people)
      this.people.set(
        person.sourceId,
        person.userId === null ? null : BigInt(person.userId),
      );
    for (const person of model.people)
      if (person.exact) this.personRecord.set(person.sourceId, person.exact);
  }

  // NOTE: 4.3, step 1. A personal archive's key is scoped to its recipient, whatever source it carries:
  // `<origin>:person:<recipient>`, an earlier scope replaced, never a second one appended.
  private keyOf(external: Key | null, id: string): Key {
    const key = external ?? { source: this.source, id };
    const home = external?.source === SOURCELESS_EXTERNAL ? { home: id } : {};
    if (!this.plan.personal) return { ...key, ...home };
    return {
      source: `${originOf(key.source)}:person:${this.plan.personal.recipientId}`,
      id: key.id,
      ...home,
    };
  }

  // NOTE: Step 2's id, when the record's origin is this organization: the archive came back home. A
  // personal archive takes this step only when its recipient is the person who exported it.
  private nativeOf(key: Key): bigint | null {
    // NOTE: a key with no source is judged by the archive's own origin and id (fazer-ai/projects#968).
    const [source, id] =
      key.home === undefined ? [key.source, key.id] : [this.source, key.home];
    if (originOf(source) !== `projects:${this.target.orgUuid}`) return null;
    // NOTE: a recipient-scoped key in an organization's archive is a personal copy someone moved to a
    // shared project: its id is the original's, a different row, so only its full key can find it.
    if (!this.plan.personal && originOf(source) !== source) return null;
    if (this.plan.personal && !this.plan.personal.exporter) return null;
    return nativeBigint(id);
  }

  // NOTE: The recipient's Pessoal, created if they have none yet (its first read would), for a
  // personal archive.
  private async openPersonal(): Promise<void> {
    const scope = this.plan.personal;
    if (!scope) return;
    const recipientId = BigInt(scope.recipientId);
    // NOTE: an archive of views only maps onto no project, so it opens none: the views are the
    // recipient's, and no Pessoal appears that the archive did not have (0n names no project).
    if (this.model.projects.length === 0) {
      this.personal = {
        recipientId,
        exporter: scope.exporter,
        projectId: 0n,
        workflowId: 0n,
      };
      return;
    }
    const projectId = await ensurePersonalInbox(recipientId, this.target.orgId);
    if (projectId === null) throw new Error("the recipient has no Pessoal");
    const row = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { workflowId: true },
    });
    this.personal = {
      recipientId,
      exporter: scope.exporter,
      projectId,
      workflowId: row.workflowId,
    };
  }

  private person(sourceId: string | null | undefined): bigint | null {
    if (!sourceId) return null;
    return this.people.get(sourceId) ?? null;
  }

  // NOTE: The original author of what an unmapped person (or an agent, 4.5) authored: kept from the
  // archive when it already names one, built from the archive's person otherwise.
  private importedAuthorFor(
    authorSourceId: string,
    kept: EntityRecord<"tasks">["importedAuthor"],
  ) {
    if (kept) return kept;
    const record = this.personRecord.get(authorSourceId);
    const mapped = this.person(authorSourceId);
    if (mapped !== null && record?.kind !== "AGENT") return null;
    return {
      name: record?.name || record?.handle || authorSourceId,
      email: record?.kind === "HUMAN" ? (record.email ?? null) : null,
      source: this.model.source.label,
    };
  }

  // NOTE: What a loss says about an error the destination raised: a sentence of ours, never the error's
  // own text (a database or storage message the report would hand to its reader), which goes to the
  // log (Codex r3 on #973).
  private refusal(error: unknown, detail: string): string {
    logger.warn({ err: error, importId: this.target.importId }, detail);
    return detail;
  }

  private loss(kind: string, sourceRef: string, detail: string) {
    this.report.losses.push({ kind, sourceRef, detail });
  }

  // NOTE: How the report names a person of the archive: their name, else their handle, else the id.
  private personName(sourceId: string): string {
    const p = this.personRecord.get(sourceId);
    return p?.name || p?.handle || sourceId;
  }

  // NOTE: 4.5: an unmapped person loses their assignments, reminders, subscriptions and review
  // requests, and the report lists every one. A task this run created in an attempt that died is found
  // on resume, its rows already in, so its losses are listed again from the archive: a resumed run
  // reports what one run would.
  private assignmentLosses(record: EntityRecord<"tasks">) {
    for (const a of record.assigneeIds) {
      if (this.person(a.personId) !== null) continue;
      this.loss(
        "assignment_unmapped",
        `tasks:${record.id}`,
        `the assignee ${this.personName(a.personId)} is nobody here`,
      );
    }
  }

  private memberLosses(record: EntityRecord<"projects">) {
    for (const member of record.memberIds) {
      if (this.person(member.personId) !== null) continue;
      this.loss(
        "member_unmapped",
        `projects:${record.id}`,
        `the member ${this.personName(member.personId)} is nobody here`,
      );
    }
  }

  private reminderLosses(taskSourceId: string) {
    for (const reminder of this.model.reminders) {
      const r = reminder.exact;
      if (!r || r.taskId !== taskSourceId) continue;
      const userId = this.person(r.userId);
      if (userId === null)
        this.loss(
          "reminder_unmapped",
          `reminders:${r.id}`,
          "the person it was for is nobody here",
        );
      // NOTE: A Pessoal is its owner's alone (projects.md), so a reminder for anyone else could never
      // fire there: it is a loss, not a row.
      else if (this.personal && userId !== this.personal.recipientId)
        this.loss(
          "reminder_not_visible",
          `reminders:${r.id}`,
          "the person it was for cannot see a task in someone else's Pessoal",
        );
    }
  }

  private async item(
    tx: TransactionClient,
    entityType: string,
    entityId: bigint,
  ) {
    await tx.importItem.createMany({
      data: [
        {
          orgId: this.target.orgId,
          importId: this.target.importId,
          entityType,
          entityId,
        },
      ],
      skipDuplicates: true,
    });
  }

  // NOTE: Whether a found row was created by this run, in an attempt that died after committing it:
  // it counts as created, not skipped, so a resumed run reports what one run would.
  private ofRun(entityType: string, id: bigint): boolean {
    return this.itemsOfRun.has(`${entityType}:${id}`);
  }

  private async activity(tx: TransactionClient, input: RecordActivityInput) {
    const at = this.now();
    await tx.activity.create({
      data: {
        ...(activityData(input) as object),
        dispatchedAt: at,
        fannedOutAt: at,
      } as never,
    });
  }

  private meta(extra: Record<string, unknown> = {}) {
    return {
      ...extra,
      source: this.source,
      importId: this.target.importId.toString(),
    };
  }

  async run(zip: ZipReader | null): Promise<ImportReport> {
    const items = await prisma.importItem.findMany({
      where: { importId: this.target.importId },
      select: { entityType: true, entityId: true },
    });
    for (const item of items)
      this.itemsOfRun.add(`${item.entityType}:${item.entityId}`);
    await this.guard();
    await this.openPersonal();
    await this.writeWorkflowsAndLabels();
    for (const project of this.projectOrder()) {
      await this.guard();
      await prisma.$transaction((tx) => this.writeProject(tx, project), {
        timeout: 5 * 60_000,
        maxWait: 10_000,
      });
    }
    await this.guard();
    await this.writeLinks();
    await this.writeMergePointers();
    await this.guard();
    await this.writeSavedViews();
    await this.guard();
    await this.writeAttachments(zip);
    await this.writeIcons(zip);
    await this.guard();
    await this.rewriteReferences();
    return this.report;
  }

  // NOTE: Phase 1a. A workflow is the organization's, so it is looked up and created on its own, with
  // its statuses; only a restore makes the archive's default the destination's (4.2).
  private async writeWorkflowsAndLabels() {
    await prisma.$transaction(
      async (tx) => {
        for (const workflow of this.model.workflows) {
          const exact = workflow.exact;
          if (!exact) continue;
          if (this.personal) {
            await this.mapOntoPersonal(tx, exact, this.personal.workflowId);
            continue;
          }
          const key = this.keyOf(exact.external, exact.id);
          const native = this.nativeOf(key);
          const found =
            (native !== null &&
              (await tx.taskWorkflow.findFirst({
                where: { orgId: this.target.orgId, id: native },
                select: { id: true },
              }))) ||
            (await tx.taskWorkflow.findFirst({
              where: {
                orgId: this.target.orgId,
                externalSource: key.source,
                externalId: key.id,
              },
              select: { id: true },
            }));
          if (found) {
            this.workflows.set(exact.id, found.id);
            this.report[
              this.ofRun("workflow", found.id) ? "created" : "skipped"
            ].workflows += 1;
            for (const status of exact.statuses) {
              const statusKey = this.keyOf(status.external, status.id);
              const statusNative = this.nativeOf(statusKey);
              const hit =
                (statusNative !== null &&
                  (await tx.taskStatus.findFirst({
                    where: {
                      orgId: this.target.orgId,
                      id: statusNative,
                      workflowId: found.id,
                    },
                    select: { id: true },
                  }))) ||
                (await tx.taskStatus.findFirst({
                  where: {
                    orgId: this.target.orgId,
                    externalSource: statusKey.source,
                    externalId: statusKey.id,
                  },
                  select: { id: true },
                }));
              if (hit) {
                this.statuses.set(status.id, hit.id);
                this.report.skipped.statuses += 1;
                continue;
              }
              // NOTE: A status the found workflow no longer has: its tasks go to the status of the same
              // category there, as a move between workflows does.
              const same = await tx.taskStatus.findFirst({
                where: { workflowId: found.id, category: status.category },
                orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
                select: { id: true },
              });
              const fallback =
                same ??
                (await tx.taskStatus.findFirst({
                  where: { workflowId: found.id, isDefault: true },
                  select: { id: true },
                }));
              if (fallback) this.statuses.set(status.id, fallback.id);
              this.statusesMerged.add(status.id);
              this.loss(
                "status_merged",
                `workflows.statuses:${status.id}`,
                `the status "${status.name}" is no longer in its workflow here; its tasks take one of the same category`,
              );
            }
            continue;
          }
          const created = await tx.taskWorkflow.create({
            data: {
              orgId: this.target.orgId,
              name: exact.name,
              isDefault: false,
              externalSource: key.source,
              externalId: key.id,
              createdAt: date(exact.createdAt),
              updatedAt: date(exact.updatedAt),
            },
            select: { id: true },
          });
          this.workflows.set(exact.id, created.id);
          this.report.created.workflows += 1;
          await this.item(tx, "workflow", created.id);
          for (const status of exact.statuses) {
            const statusKey = this.keyOf(status.external, status.id);
            const row = await tx.taskStatus.create({
              data: {
                orgId: this.target.orgId,
                workflowId: created.id,
                name: status.name,
                category: status.category,
                color: status.color,
                sortOrder: status.sortOrder,
                isDefault: status.isDefault,
                externalSource: statusKey.source,
                externalId: statusKey.id,
                createdAt: date(status.createdAt),
                updatedAt: date(status.updatedAt),
              },
              select: { id: true },
            });
            this.statuses.set(status.id, row.id);
            this.report.created.statuses += 1;
            await this.item(tx, "status", row.id);
          }
          if (exact.isDefault && (await this.stillRestore(tx))) {
            await tx.taskWorkflow.updateMany({
              where: { orgId: this.target.orgId, isDefault: true },
              data: { isDefault: false },
            });
            await tx.taskWorkflow.update({
              where: { id: created.id },
              data: { isDefault: true, updatedAt: date(exact.updatedAt) },
            });
          }
          await this.activity(tx, {
            orgId: this.target.orgId,
            entityType: "WORKFLOW",
            entityId: created.id,
            actorId: this.target.importerId,
            actorVia: "IMPORT",
            action: "workflow.created",
            meta: this.meta(),
          });
        }
        // NOTE: A label's title is its key in an organization (4.3): the archive's merges into the
        // destination's of the same title, which keeps its color.
        for (const label of this.model.labels) {
          const exact = label.exact;
          if (!exact) continue;
          const [found] = await tx.$queryRaw<Array<{ id: bigint }>>`
            SELECT id FROM labels
            WHERE org_id = ${this.target.orgId} AND lower(title) = lower(${exact.title})`;
          if (found) {
            this.labels.set(exact.id, found.id);
            this.report[
              this.ofRun("label", found.id) ? "created" : "skipped"
            ].labels += 1;
            continue;
          }
          // NOTE: A label is the organization's, listed to every member, so a personal archive never
          // publishes one: its tasks take the labels already here by title, and lose the others.
          if (this.personal) {
            this.loss(
              "label_not_published",
              `labels:${exact.id}`,
              `the label "${exact.title}" is not in this organization, and a Pessoal does not create one`,
            );
            continue;
          }
          const created = await tx.label.create({
            data: {
              orgId: this.target.orgId,
              title: exact.title,
              color: exact.color,
              createdAt: date(exact.createdAt),
              updatedAt: date(exact.updatedAt),
            },
            select: { id: true },
          });
          this.labels.set(exact.id, created.id);
          this.report.created.labels += 1;
          await this.item(tx, "label", created.id);
        }
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
  }

  // NOTE: 4.2: a personal archive's workflow is never created. Each of its statuses takes the Pessoal's
  // status as a move between workflows picks one (`statusInWorkflow`): the same name and category, else
  // the first of the same category, else the default; each that lands on a status of another name is
  // in the report.
  private async mapOntoPersonal(
    tx: TransactionClient,
    workflow: EntityRecord<"workflows">,
    workflowId: bigint,
  ) {
    for (const status of workflow.statuses) {
      const [hit] = await tx.$queryRaw<
        Array<{ id: bigint; name: string; category: string }>
      >`
        SELECT s.id, s.name, s.category::text AS category FROM task_statuses s
        WHERE s.workflow_id = ${workflowId}
        ORDER BY
          (lower(btrim(s.name)) = lower(btrim(${status.name})) AND s.category::text = ${status.category}) DESC,
          (s.category::text = ${status.category}) DESC,
          (s.category::text <> ${status.category} AND s.is_default) DESC,
          s.sort_order ASC, s.id ASC
        LIMIT 1`;
      if (!hit) throw new Error(`no status in workflow ${workflowId}`);
      this.statuses.set(status.id, hit.id);
      this.report.skipped.statuses += 1;
      if (
        hit.category !== status.category ||
        hit.name.trim().toLowerCase() !== status.name.trim().toLowerCase()
      ) {
        this.statusesMerged.add(status.id);
        this.loss(
          "status_merged",
          `workflows.statuses:${status.id}`,
          `the status "${status.name}" became "${hit.name}" in the Pessoal`,
        );
      }
    }
    this.workflows.set(workflow.id, workflowId);
    this.report.skipped.workflows += 1;
  }

  // NOTE: Parents before children, so a child's parent is always resolved when its turn comes.
  private projectOrder(): EntityRecord<"projects">[] {
    const records = this.model.projects
      .map((p) => p.exact)
      .filter((p): p is EntityRecord<"projects"> => p !== undefined);
    const byId = new Map(records.map((p) => [p.id, p]));
    const depth = (p: EntityRecord<"projects">): number => {
      let d = 0;
      let at = p.parentId;
      const seen = new Set<string>();
      while (at && byId.has(at) && !seen.has(at)) {
        seen.add(at);
        d += 1;
        at = byId.get(at)?.parentId ?? null;
      }
      return d;
    };
    return records
      .map((p, i) => ({ p, d: depth(p), i }))
      .sort((a, b) => a.d - b.d || a.i - b.i)
      .map((x) => x.p);
  }

  private async findProject(
    tx: TransactionClient,
    key: Key,
  ): Promise<{ id: bigint; workflowId: bigint; kind: string } | null> {
    const native = this.nativeOf(key);
    const select = { id: true, workflowId: true, kind: true } as const;
    if (native !== null) {
      const row = await tx.project.findFirst({
        where: { orgId: this.target.orgId, number: native },
        select,
      });
      if (row) return row;
    }
    return tx.project.findFirst({
      where: {
        orgId: this.target.orgId,
        externalSource: key.source,
        externalId: key.id,
      },
      select,
    });
  }

  private async findTask(tx: TransactionClient, key: Key) {
    const native = this.nativeOf(key);
    const select = {
      id: true,
      projectId: true,
      doneAt: true,
      deletedAt: true,
      project: { select: { kind: true } },
    } as const;
    if (native !== null) {
      // NOTE: A personal archive's native lookup matches only inside the recipient's Pessoal (4.3).
      const row = await tx.task.findFirst({
        where: {
          orgId: this.target.orgId,
          number: native,
          ...(this.personal ? { projectId: this.personal.projectId } : {}),
        },
        select,
      });
      if (row) return row;
    }
    return tx.task.findFirst({
      where: {
        orgId: this.target.orgId,
        externalSource: key.source,
        externalId: key.id,
      },
      select,
    });
  }

  // NOTE: A row of a table keyed by its global id (comments, reminders, reviews, attachments, views).
  // NOTE: `within` is the parent the row must hang from for a personal archive's native lookup, which
  // matches only rows inside the recipient's Pessoal (4.3): the parent is already resolved there.
  private async findByKey(
    table: "comment" | "reminder" | "taskWait" | "attachment" | "savedView",
    tx: TransactionClient,
    key: Key,
    within: Record<string, unknown> = {},
  ): Promise<bigint | null> {
    const native = this.nativeOf(key);
    const delegate = tx[table] as unknown as {
      findFirst(args: unknown): Promise<{ id: bigint } | null>;
    };
    // NOTE: A file's staging row (PENDING, which carries the run's key from its first statement) is
    // not a stored file: it is an attempt that died, which `dropStaged` clears before the next one.
    const stored = table === "attachment" ? { status: "READY" } : {};
    if (native !== null) {
      const row = await delegate.findFirst({
        where: {
          orgId: this.target.orgId,
          id: native,
          ...stored,
          ...(this.personal ? within : {}),
        },
        select: { id: true },
      });
      if (row) return row.id;
    }
    return this.findByExternal(table, tx, key);
  }

  // NOTE: Step 3 alone, by the record's key. Under a task outside the recipient's Pessoal the native
  // step does not apply (it holds only inside the Pessoal), so whether a row there is found tells only
  // what this recipient imported, never what else hangs from a task they may no longer read.
  private async findByExternal(
    table: "comment" | "reminder" | "taskWait" | "attachment" | "savedView",
    tx: TransactionClient,
    key: Key,
  ): Promise<bigint | null> {
    const delegate = tx[table] as unknown as {
      findFirst(args: unknown): Promise<{ id: bigint } | null>;
    };
    const row = await delegate.findFirst({
      where: {
        orgId: this.target.orgId,
        externalSource: key.source,
        externalId: key.id,
        ...(table === "attachment" ? { status: "READY" } : {}),
      },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  private async subscribe(
    tx: TransactionClient,
    entityType: "TASK" | "PROJECT",
    entityId: bigint,
    sourceId: string,
    subscribers: EntityRecord<"tasks">["subscriberIds"],
  ) {
    for (const s of subscribers) {
      const userId = this.person(s.personId);
      if (userId === null) {
        this.loss(
          "subscription_unmapped",
          `${entityType === "TASK" ? "tasks" : "projects"}:${sourceId}`,
          `the subscriber ${this.personName(s.personId)} is nobody here`,
        );
        continue;
      }
      // NOTE: a subscription this run wrote is recorded (`<kind>_subscription:<user>`), so the undo takes
      // that one and never one a person had or added (Codex r11 and r12 on #977).
      // NOTE: in the insert's own statement, so a subscription costs one round trip (Codex r15 on #977).
      await tx.$executeRaw`
        WITH inserted AS (
          INSERT INTO entity_subscriptions (org_id, entity_type, entity_id, user_id, reasons, created_at, updated_at)
          VALUES (${this.target.orgId}, ${entityType}::"EntityType", ${entityId}, ${userId},
            ${s.reasons}::"SubscriptionReason"[], ${date(s.createdAt)}, ${date(s.updatedAt)})
          ON CONFLICT DO NOTHING
          RETURNING user_id
        )
        INSERT INTO import_items (org_id, import_id, entity_type, entity_id)
        SELECT ${this.target.orgId}, ${this.target.importId},
          ${`${entityType.toLowerCase()}_subscription:`} || inserted.user_id::text, ${entityId}
        FROM inserted
        ON CONFLICT DO NOTHING`;
    }
  }

  private async destinationParent(tx: TransactionClient) {
    const id = this.target.parentId ?? null;
    if (id === null || this.personal) return null;
    // NOTE: the tree's lock first, as every move, merge and delete of a project takes it before the
    // row, so the parent's row lock never waits on one of them holding the tree (Codex r18 on #978).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_TREE_LOCK_KEY}::bigint)`;
    const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM projects
      WHERE org_id = ${this.target.orgId} AND id = ${id} AND kind = 'STANDARD'
        AND deleted_at IS NULL AND merged_into_id IS NULL
      FOR SHARE`;
    // NOTE: the run's error reads `parent_gone`, as the service's refusal (`publicError`).
    if (rows.length === 0) throw new Error("import refused: parent_gone");
    return id;
  }

  private async writeProject(
    tx: TransactionClient,
    record: EntityRecord<"projects">,
  ) {
    const key = this.keyOf(record.external, record.id);
    // NOTE: 4.2: a personal archive's PERSONAL project is never created; it is the recipient's Pessoal.
    const found = this.personal
      ? {
          id: this.personal.projectId,
          workflowId: this.personal.workflowId,
          kind: "PERSONAL",
        }
      : await this.findProject(tx, key);
    let project: FoundProject;
    if (this.personal && found) {
      project = {
        id: found.id,
        workflowId: found.workflowId,
        excluded: false,
        created: false,
      };
      this.report.skipped.projects += 1;
    } else if (found) {
      project = {
        id: found.id,
        workflowId: found.workflowId,
        excluded: found.kind === "PERSONAL",
        created: this.ofRun("project", found.id),
      };
      this.report[project.created ? "created" : "skipped"].projects += 1;
      if (project.created) this.memberLosses(record);
    } else {
      const parent = record.parentId
        ? this.projects.get(record.parentId)
        : undefined;
      if (record.parentId && (!parent || parent.excluded)) {
        this.loss(
          "parent_not_imported",
          `projects:${record.id}`,
          "its parent project did not come in, so neither does it nor anything under it",
        );
        return;
      }
      const workflowId = this.workflows.get(record.workflowId);
      if (workflowId === undefined) {
        this.loss(
          "workflow_missing",
          `projects:${record.id}`,
          "its workflow is not in the archive",
        );
        return;
      }
      // NOTE: a root project of the archive goes under the parent chosen in review, read under a lock so
      // a trash or a merge of it meanwhile fails the run instead of filing projects under it.
      const destination = parent?.id ?? (await this.destinationParent(tx));
      const created = await tx.project.create({
        data: {
          orgId: this.target.orgId,
          kind: "STANDARD",
          ownerId: this.person(record.ownerId),
          parentId: destination,
          title: record.title,
          description: record.description,
          color: record.color,
          iconEmoji: record.iconEmoji,
          sortOrder: record.sortOrder,
          isPrivate: record.isPrivate,
          workflowId,
          archivedAt: dateOrNull(record.archivedAt),
          deletedAt: dateOrNull(record.deletedAt),
          externalSource: key.source,
          externalId: key.id,
          createdAt: date(record.createdAt),
          updatedAt: date(record.updatedAt),
        },
        select: { id: true },
      });
      project = { id: created.id, workflowId, excluded: false, created: true };
      this.report.created.projects += 1;
      await this.item(tx, "project", created.id);
      this.memberLosses(record);
      for (const member of record.memberIds) {
        const userId = this.person(member.personId);
        if (userId === null) continue;
        await tx.projectMember.createMany({
          data: [
            {
              orgId: this.target.orgId,
              projectId: created.id,
              userId,
              createdAt: date(member.createdAt),
            },
          ],
          skipDuplicates: true,
        });
      }
      await this.activity(tx, {
        orgId: this.target.orgId,
        entityType: "PROJECT",
        entityId: created.id,
        actorId: this.target.importerId,
        actorVia: "IMPORT",
        action: "project.created",
        meta: this.meta({ title: record.title }),
      });
    }
    this.projects.set(record.id, project);
    if (!project.excluded)
      await this.subscribe(
        tx,
        "PROJECT",
        project.id,
        record.id,
        record.subscriberIds,
      );
    for (const task of this.model.tasks) {
      if (task.exact && task.exact.projectId === record.id)
        await this.writeTask(tx, task.exact, project);
    }
    await this.writeComments(
      tx,
      "PROJECT",
      record.id,
      project.excluded ? null : project.id,
    );
  }

  private readonly collisions = new Map<string, Set<string>>();

  // NOTE: The records of one kind whose key repeats one an earlier record of the archive already has.
  private colliding(kind: "tasks" | "savedViews"): Set<string> {
    const cached = this.collisions.get(kind);
    if (cached) return cached;
    const seen = new Set<string>();
    const out = new Set<string>();
    // NOTE: a view left out by the plan writes nothing, so it takes no key from one that comes in.
    const skippedViews = new Set(this.plan.viewsSkipped.map((v) => v.sourceId));
    for (const record of this.model[kind]) {
      const r = record.exact as
        | { id: string; external: Key | null }
        | undefined;
      if (!r) continue;
      if (kind === "savedViews" && skippedViews.has(r.id)) continue;
      const key = this.keyOf(r.external, r.id);
      const id = `${key.source}\u0000${key.id}`;
      if (seen.has(id)) out.add(r.id);
      seen.add(id);
    }
    this.collisions.set(kind, out);
    return out;
  }

  // NOTE: 4.5: a task that loses an assignee says who it was at the origin. The description the import
  // writes, which the rewrite also reads to know the row is still the import's.
  private taskDescription(
    record: EntityRecord<"tasks">,
    description: string | null = record.description,
  ): string | null {
    const lostAssignees = record.assigneeIds
      .filter((a) => this.person(a.personId) === null)
      .map((a) => this.personName(a.personId));
    return lostAssignees.length === 0
      ? description
      : [
          description,
          ...lostAssignees.map((name) => `Responsável na origem: ${name}`),
        ]
          .filter((part) => part)
          .join("\n\n");
  }

  private async writeTask(
    tx: TransactionClient,
    record: EntityRecord<"tasks">,
    project: FoundProject,
  ) {
    const key = this.keyOf(record.external, record.id);
    // NOTE: Two records of one archive with the same key (a personal archive holding both a task and a
    // copy of it an earlier restore made, once the scope is applied): the second is not "already here",
    // it is another task, so it does not come in and the report names it.
    if (this.colliding("tasks").has(record.id)) {
      this.loss(
        "key_collision",
        `tasks:${record.id}`,
        "another task of the archive has the same key here, so this one does not come in",
      );
      return;
    }
    const found = await this.findTask(tx, key);
    if (found) {
      const task: FoundTask = {
        id: found.id,
        projectId: found.projectId,
        created: this.ofRun("task", found.id),
        // NOTE: read with the task's row locked to the end of this transaction, so a move into a
        // Pessoal cannot land between this check and the writes under it (Codex r2 on #967).
        excluded: !(await this.inScope(tx, found.id)),
        doneAt: found.doneAt,
        deletedAt: found.deletedAt,
      };
      this.tasks.set(record.id, task);
      this.report[task.created ? "created" : "skipped"].tasks += 1;
      // NOTE: 4.3: a personal archive's task found outside the recipient's Pessoal (imported before and
      // moved to a shared project since) takes nothing more, and the report says so.
      if (this.personal && task.excluded) {
        this.loss(
          "outside_pessoal",
          `tasks:${record.id}`,
          "it was imported before and is no longer in the Pessoal, so nothing of this archive is written under it",
        );
        await this.outsideChildren(tx, record.id);
      }
      if (!task.excluded) {
        await this.subscribe(
          tx,
          "TASK",
          task.id,
          record.id,
          record.subscriberIds,
        );
        if (task.created) {
          this.assignmentLosses(record);
          this.reminderLosses(record.id);
        }
        await this.writeTaskReviews(tx, record.id, task, !task.created);
        await this.writeComments(tx, "TASK", record.id, task.id);
      }
      if (!task.created) this.skipState(record);
      return;
    }
    if (project.excluded) {
      this.loss(
        "parent_not_imported",
        `tasks:${record.id}`,
        "its project is someone's Pessoal here, which an organization's archive never writes into",
      );
      return;
    }
    let statusId = this.statuses.get(record.statusId);
    if (statusId === undefined) {
      this.loss(
        "status_missing",
        `tasks:${record.id}`,
        "its status is not in the archive",
      );
      return;
    }
    const status = await tx.taskStatus.findUniqueOrThrow({
      where: { id: statusId },
      select: { workflowId: true },
    });
    if (status.workflowId !== project.workflowId)
      statusId = (await statusInWorkflow(tx, statusId, project.workflowId)).id;
    const authorId = this.person(record.createdById);
    this.assignmentLosses(record);
    const description = this.taskDescription(record);
    const created = await tx.task.create({
      data: {
        orgId: this.target.orgId,
        projectId: project.id,
        statusId,
        title: record.title,
        description,
        descriptionFormat: "MARKDOWN",
        descriptionText:
          description === null ? null : markdownToText(description),
        priority: record.priority,
        startAt: dateOrNull(record.startAt),
        dueAt: dateOrNull(record.dueAt),
        allDay: record.allDay,
        timezone: record.timezone,
        doneAt: dateOrNull(record.doneAt),
        doneById: this.person(record.doneById),
        sortOrder: record.sortOrder,
        createdById: authorId ?? this.target.importerId,
        createdVia: authorId === null ? "IMPORT" : record.createdVia,
        externalSource: key.source,
        externalId: key.id,
        importedAuthor: this.importedAuthorFor(
          record.createdById,
          record.importedAuthor,
        ) as never,
        deletedAt: dateOrNull(record.deletedAt),
        deletedById: this.person(record.deletedById),
        createdAt: date(record.createdAt),
        updatedAt: date(record.updatedAt),
      },
      select: { id: true, doneAt: true, deletedAt: true },
    });
    const task: FoundTask = {
      id: created.id,
      projectId: project.id,
      created: true,
      excluded: false,
      doneAt: created.doneAt,
      deletedAt: created.deletedAt,
    };
    this.tasks.set(record.id, task);
    this.report.created.tasks += 1;
    await this.item(tx, "task", created.id);
    for (const a of record.assigneeIds) {
      const userId = this.person(a.personId);
      if (userId === null) continue;
      await tx.taskAssignee.createMany({
        data: [
          {
            orgId: this.target.orgId,
            taskId: created.id,
            userId,
            assignedById: this.person(a.assignedById),
            createdAt: date(a.createdAt),
          },
        ],
        skipDuplicates: true,
      });
    }
    for (const l of record.labelIds) {
      const labelId = this.labels.get(l.labelId);
      if (labelId === undefined) continue;
      await tx.taskLabel.createMany({
        data: [
          {
            orgId: this.target.orgId,
            taskId: created.id,
            labelId,
            createdAt: date(l.createdAt),
          },
        ],
        skipDuplicates: true,
      });
    }
    await this.subscribe(
      tx,
      "TASK",
      created.id,
      record.id,
      record.subscriberIds,
    );
    await this.activity(tx, {
      orgId: this.target.orgId,
      entityType: "TASK",
      entityId: created.id,
      actorId: this.target.importerId,
      actorVia: "IMPORT",
      action: "task.created",
      meta: this.meta({ title: record.title }),
    });
    const completions = await this.writeTaskState(tx, record, created.id);
    this.reminderLosses(record.id);
    await this.writeReminders(tx, record.id, created.id);
    await this.writeTaskReviews(tx, record.id, task, false, completions);
    await this.writeComments(tx, "TASK", record.id, created.id);
  }

  // NOTE: 4.3: under a personal archive's task found outside the Pessoal nothing is written, so each
  // comment and settled review the archive brings under it is either already there (skipped, as under
  // any skipped task) or left out, and then the report names it with the task's loss kind. Its open
  // reviews are skipped as under any skipped task; its files are named in `writeFiles`.
  private async outsideChildren(tx: TransactionClient, taskSourceId: string) {
    const detail =
      "its task was imported before and is no longer in the Pessoal, so it is not written";
    const children = this.childrenOf(taskSourceId);
    for (const c of children.comments) {
      if (
        this.accountFor(
          "comment",
          await this.findByExternal(
            "comment",
            tx,
            this.keyOf(c.external, c.id),
          ),
        )
      )
        this.report.skipped.comments += 1;
      else this.loss("outside_pessoal", `comments:${c.id}`, detail);
    }
    for (const w of children.reviews) {
      if (
        w.resolvedAt === null ||
        this.accountFor(
          "taskWait",
          await this.findByExternal(
            "taskWait",
            tx,
            this.keyOf(w.external, w.id),
          ),
        )
      )
        this.report.skipped.reviews += 1;
      else this.loss("outside_pessoal", `reviews:${w.id}`, detail);
    }
  }

  // NOTE: Under tasks outside the Pessoal, one stored row accounts for one record of the archive, per
  // table and across the whole run: a second record with the same key (a `key_collision` when it was
  // written) is not there, and the report names it.
  private readonly accounted = {
    comment: new Set<bigint>(),
    taskWait: new Set<bigint>(),
    attachment: new Set<bigint>(),
  };

  private accountFor(
    table: "comment" | "taskWait" | "attachment",
    id: bigint | null,
  ): boolean {
    if (id === null || this.accounted[table].has(id)) return false;
    this.accounted[table].add(id);
    return true;
  }

  private children: Map<
    string,
    {
      comments: EntityRecord<"comments">[];
      reviews: EntityRecord<"reviews">[];
    }
  > | null = null;

  // NOTE: The archive's comments and reviews of each task, indexed once, so naming what an excluded
  // task leaves out visits only its own.
  private childrenOf(taskSourceId: string) {
    if (!this.children) {
      const index = new Map<
        string,
        {
          comments: EntityRecord<"comments">[];
          reviews: EntityRecord<"reviews">[];
        }
      >();
      const at = (id: string) => {
        let entry = index.get(id);
        if (!entry) {
          entry = { comments: [], reviews: [] };
          index.set(id, entry);
        }
        return entry;
      };
      for (const { exact: c } of this.model.comments)
        if (c?.entityType === "TASK") at(c.entityId).comments.push(c);
      for (const { exact: w } of this.model.reviews)
        if (w) at(w.taskId).reviews.push(w);
      this.children = index;
    }
    return this.children.get(taskSourceId) ?? { comments: [], reviews: [] };
  }

  // NOTE: 4.3: a skipped task keeps its own state, so its rule, completions and open review stay out
  // whatever their keys say; the report counts them.
  private skipState(record: EntityRecord<"tasks">) {
    const completions = this.model.completions.filter(
      (c) => c.exact?.taskId === record.id,
    ).length;
    this.report.skipped.completions += completions;
    this.report.skipped.reminders += this.model.reminders.filter(
      (r) => r.exact?.taskId === record.id,
    ).length;
  }

  private async writeTaskState(
    tx: TransactionClient,
    record: EntityRecord<"tasks">,
    taskId: bigint,
  ): Promise<Map<string, bigint>> {
    const completionIds = new Map<string, bigint>();
    let ruleId: bigint | null = null;
    const rule = record.recurrence;
    if (rule) {
      try {
        ruleId = (
          await restoreRecurrence(tx, this.target.orgId, taskId, {
            rrule: rule.rrule,
            dtstart: rule.dtstart,
            timezone: rule.timezone,
            mode: rule.mode,
            offsetDays: rule.offsetDays,
            shorthand: rule.shorthand,
            rollSeq: rule.rollSeq,
            lastRolledAt: dateOrNull(rule.lastRolledAt),
            createdAt: dateOrNull(rule.createdAt) ?? this.now(),
            updatedAt: dateOrNull(rule.updatedAt) ?? this.now(),
          })
        ).id;
      } catch (error) {
        this.loss(
          "recurrence_refused",
          `tasks:${record.id}`,
          this.refusal(error, "its recurrence was refused here"),
        );
      }
    }
    for (const completion of this.model.completions) {
      const c = completion.exact;
      if (!c || c.taskId !== record.id) continue;
      try {
        const row = await restoreCompletion(tx, this.target.orgId, taskId, {
          recurrenceId:
            ruleId !== null &&
            rule?.id !== undefined &&
            c.recurrenceId === rule.id
              ? ruleId
              : null,
          occurrenceDueAt: date(c.occurrenceDueAt),
          precedingDueAt: dateOrNull(c.precedingDueAt),
          seq: c.seq,
          hadDueAt: c.hadDueAt,
          timezone: c.timezone,
          allDay: c.allDay,
          completedAt: date(c.completedAt),
          completedById: this.person(c.completedById),
          via: c.via,
          nextDueAt: dateOrNull(c.nextDueAt),
          previousStartAt: dateOrNull(c.previousStartAt),
          nextStartAt: dateOrNull(c.nextStartAt),
          note: c.note,
          previousDtstart: c.previousDtstart,
          createdAt: date(c.createdAt),
        });
        completionIds.set(c.id, row.id);
        this.report.created.completions += 1;
        await this.item(tx, "completion", row.id);
      } catch (error) {
        this.loss(
          "completion_refused",
          `completions:${c.id}`,
          this.refusal(error, "its completion was refused here"),
        );
      }
    }
    return completionIds;
  }

  private async writeReminders(
    tx: TransactionClient,
    taskSourceId: string,
    taskId: bigint,
  ) {
    for (const reminder of this.model.reminders) {
      const r = reminder.exact;
      if (!r || r.taskId !== taskSourceId) continue;
      const userId = this.person(r.userId);
      if (userId === null) continue;
      // NOTE: the loss is `reminderLosses`', shared with a resume.
      if (this.personal && userId !== this.personal.recipientId) continue;
      const key = this.keyOf(r.external, r.id);
      if (await this.findByKey("reminder", tx, key, { taskId })) {
        this.report.skipped.reminders += 1;
        continue;
      }
      const row = await tx.reminder.create({
        data: {
          orgId: this.target.orgId,
          taskId,
          userId,
          kind: r.kind,
          remindAt: dateOrNull(r.remindAt),
          relativeTo: r.relativeTo,
          relativeSeconds: r.relativeSeconds,
          createdById: this.person(r.createdById) ?? this.target.importerId,
          externalSource: key.source,
          externalId: key.id,
          createdAt: date(r.createdAt),
        },
      });
      this.report.created.reminders += 1;
      await this.item(tx, "reminder", row.id);
      // NOTE: Only a moment still ahead gets its job; a past one is restored without one (5.4).
      const task = await tx.task.findUniqueOrThrow({
        where: { id: taskId },
        select: {
          dueAt: true,
          startAt: true,
          doneAt: true,
          deletedAt: true,
          status: { select: { category: true } },
        },
      });
      await syncReminder(
        tx,
        { ...row, orgId: this.target.orgId },
        task,
        this.now(),
      );
    }
  }

  private async writeTaskReviews(
    tx: TransactionClient,
    taskSourceId: string,
    task: FoundTask,
    settledOnly: boolean,
    completions: Map<string, bigint> = new Map(),
  ) {
    for (const review of this.model.reviews) {
      const w = review.exact;
      if (!w || w.taskId !== taskSourceId) continue;
      const open = w.resolvedAt === null;
      const key = this.keyOf(w.external, w.id);
      if (await this.findByKey("taskWait", tx, key, { taskId: task.id })) {
        this.report.skipped.reviews += 1;
        continue;
      }
      if (open && settledOnly) {
        this.report.skipped.reviews += 1;
        continue;
      }
      const approverId = this.person(w.approverId);
      const requestedById = this.person(w.requestedById);
      // NOTE: an open request on an occurrence whose completion did not come in would lose its
      // occurrence check (null is "not checked", docs/reviews.md), so it does not come in.
      if (
        open &&
        w.afterCompletionId !== null &&
        w.afterCompletionId !== "0" &&
        !completions.has(w.afterCompletionId)
      ) {
        this.loss(
          "review_occurrence_missing",
          `reviews:${w.id}`,
          "the occurrence it was asked on is not in the archive",
        );
        continue;
      }
      // NOTE: An open request in a Pessoal can only be answered by its owner, who alone sees it.
      if (
        open &&
        this.personal &&
        approverId !== null &&
        approverId !== this.personal.recipientId
      ) {
        this.loss(
          "review_not_visible",
          `reviews:${w.id}`,
          "its approver cannot see a task in someone else's Pessoal",
        );
        continue;
      }
      // NOTE: an agent asking its owner maps both to the owner, who cannot ask themselves (reviews.md).
      if (open && approverId !== null && approverId === requestedById) {
        this.loss(
          "review_self",
          `reviews:${w.id}`,
          "its requester and approver are the same person here",
        );
        continue;
      }
      if (open && (approverId === null || requestedById === null)) {
        this.loss(
          "review_unmapped",
          `reviews:${w.id}`,
          "an open request needs both of its people here",
        );
        continue;
      }
      try {
        const row = await restoreReview(
          tx,
          this.target.orgId,
          task,
          {
            approverId,
            requestedById: requestedById ?? this.target.importerId,
            requestedVia: requestedById === null ? "IMPORT" : w.requestedVia,
            note: w.note,
            onApprove: w.onApprove,
            createdAt: date(w.createdAt),
            resolvedAt: dateOrNull(w.resolvedAt),
            resolvedById: this.person(w.resolvedById),
            outcome: w.outcome,
            completionId: w.completionId
              ? (completions.get(w.completionId) ?? null)
              : null,
            // NOTE: docs/reviews.md: 0 is "the task had no completion when the request was made", a
            // value the answer checks, so it is kept; a completion id goes through the map, and one
            // that did not come in is null, the request from before the column that is not checked.
            afterCompletionId:
              w.afterCompletionId === null
                ? null
                : w.afterCompletionId === "0"
                  ? 0n
                  : (completions.get(w.afterCompletionId) ?? null),
            externalSource: key.source,
            externalId: key.id,
          },
          this.now(),
        );
        this.report.created.reviews += 1;
        await this.item(tx, "review", row.id);
      } catch (error) {
        if (!(error instanceof RestoreRefusedError)) throw error;
        this.loss("review_refused", `reviews:${w.id}`, error.reason);
      }
    }
  }

  // NOTE: The comments of one task or project, roots before replies (the archive is in id order, and
  // a reply's id is always above its root's). `entityId` null: the target did not come in, or is in
  // someone's Pessoal, so nothing of it is written.
  private async writeComments(
    tx: TransactionClient,
    entityType: "TASK" | "PROJECT",
    entitySourceId: string,
    entityId: bigint | null,
  ) {
    for (const comment of this.model.comments) {
      const c = comment.exact;
      if (!c || c.entityType !== entityType || c.entityId !== entitySourceId)
        continue;
      if (entityId === null) {
        this.report.skipped.comments += 1;
        continue;
      }
      const key = this.keyOf(c.external, c.id);
      // NOTE: as for tasks, a second comment of the archive with the same key is another comment, so it
      // and its replies do not come in. The key is claimed when a comment is reached here, under a
      // task or project that came in, so one under a skipped task never takes it from another.
      const claim = `${key.source}\u0000${key.id}`;
      const claimed = this.claimedComments.get(claim);
      if (claimed !== undefined && claimed !== c.id) {
        this.loss(
          "key_collision",
          `comments:${c.id}`,
          "another comment of the archive has the same key here, so this one does not come in",
        );
        continue;
      }
      const found = await this.findByKey("comment", tx, key, {
        entityType,
        entityId,
      });
      if (found) {
        this.claimedComments.set(claim, c.id);
        // NOTE: a comment found by its key on another task or project (the one it was on moved away and
        // this one was recreated) counts as here, but is no thread a reply here could join.
        const where = await tx.comment.findUnique({
          where: { id: found },
          select: { entityType: true, entityId: true, parentId: true },
        });
        // NOTE: on the same task or project it is this comment here (a file posted with it keeps it);
        // it is a thread for a reply only while it is a root, whatever the archive says it was.
        if (where?.entityType === entityType && where.entityId === entityId) {
          this.comments.set(c.id, found);
          if (where.parentId !== null) this.notRoots.add(c.id);
        }
        this.report[
          this.ofRun("comment", found) ? "created" : "skipped"
        ].comments += 1;
        continue;
      }
      const parentId =
        c.parentId && !this.notRoots.has(c.parentId)
          ? this.comments.get(c.parentId)
          : c.parentId
            ? undefined
            : null;
      if (c.parentId && parentId === undefined) {
        this.loss(
          "comment_parent_missing",
          `comments:${c.id}`,
          "its thread did not come in",
        );
        continue;
      }
      const authorId = this.person(c.authorId);
      const row = await tx.comment.create({
        data: {
          orgId: this.target.orgId,
          entityType,
          entityId,
          authorId: authorId ?? this.target.importerId,
          authorVia: authorId === null ? "IMPORT" : c.authorVia,
          body: c.body ?? TOMBSTONE_BODY,
          editedAt: dateOrNull(c.editedAt),
          editedById: this.person(c.editedById),
          deletedAt: dateOrNull(c.deletedAt),
          parentId: parentId ?? null,
          externalSource: key.source,
          externalId: key.id,
          importedAuthor: this.importedAuthorFor(
            c.authorId,
            c.importedAuthor,
          ) as never,
          createdAt: date(c.createdAt),
          updatedAt: date(c.updatedAt),
        },
        select: { id: true },
      });
      this.comments.set(c.id, row.id);
      this.claimedComments.set(claim, c.id);
      this.report.created.comments += 1;
      await this.item(tx, "comment", row.id);
      if (!c.deletedAt)
        for (const r of c.reactions) {
          const userId = this.person(r.personId);
          if (userId === null) continue;
          await tx.commentReaction.createMany({
            data: [
              {
                orgId: this.target.orgId,
                commentId: row.id,
                userId,
                emoji: r.emoji,
                createdAt: date(r.createdAt),
              },
            ],
            skipDuplicates: true,
          });
        }
      await this.activity(tx, {
        orgId: this.target.orgId,
        entityType,
        entityId,
        actorId: this.target.importerId,
        actorVia: "IMPORT",
        action: "comment.created",
        meta: this.meta({ commentId: row.id.toString() }),
      });
    }
  }

  private endOf(type: "TASK" | "PROJECT", sourceId: string): bigint | null {
    if (type === "TASK") {
      const t = this.tasks.get(sourceId);
      return t && !t.excluded ? t.id : null;
    }
    const p = this.projects.get(sourceId);
    return p && !p.excluded ? p.id : null;
  }

  // NOTE: Whether this run still restores, read in the workflow phase's transaction: the plan's answer
  // is from the parse, and a person may have created a STANDARD project since. Its own projects, from
  // an earlier attempt of the run, do not count (Codex r2 on #967).
  private async stillRestore(tx: TransactionClient): Promise<boolean> {
    if (!this.plan.restore) return false;
    const [row] = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM projects p
      WHERE p.org_id = ${this.target.orgId} AND p.kind = 'STANDARD'
        AND NOT EXISTS (
          SELECT 1 FROM import_items i
          WHERE i.import_id = ${this.target.importId} AND i.entity_type = 'project' AND i.entity_id = p.id)`;
    if ((row?.n ?? 0) === 0) return true;
    this.loss(
      "restore_withdrawn",
      "workflows",
      "the organization has projects of its own since the archive was read, so its default workflow stays",
    );
    return false;
  }

  // NOTE: Whether a task of this run is still outside anyone's Pessoal, read with its row locked so a
  // move into a Pessoal (an UPDATE of the row) waits for this transaction, or this one for it. The
  // project phase's answer is cached for the run, and a person may move a task between that phase and
  // a later write that hangs off it (Codex r1 on #967).
  // NOTE: For a personal archive the mirror rule (4.3): the task must still be inside the recipient's
  // Pessoal, so nothing of it is ever written where other people see it.
  private async inScope(
    tx: TransactionClient,
    taskId: bigint,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ kind: string; projectId: bigint }>>`
      SELECT p.kind::text AS kind, p.id AS "projectId" FROM tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.id = ${taskId} FOR SHARE OF t`;
    const row = rows[0];
    if (!row) return false;
    if (this.personal) return row.projectId === this.personal.projectId;
    return row.kind !== "PERSONAL";
  }

  // NOTE: Phase 2. A link is its own key (both ends and the kind), written in its canonical direction;
  // both ends must be in, and neither in someone's Pessoal.
  private async writeLinks() {
    const links = this.model.links
      .map((l) => l.exact)
      .filter((l): l is EntityRecord<"links"> => l !== undefined);
    // NOTE: a subtask link takes the tree lock every organization's SUBTASK_OF writes share, so each
    // goes in its own short transaction, and the others in batches that never hold it.
    const subtask = links.filter((l) => l.kind === "SUBTASK_OF");
    const others = links.filter((l) => l.kind !== "SUBTASK_OF");
    await this.writeLinkBatches(others, 500);
    await this.writeLinkBatches(subtask, 1);
  }

  private async writeLinkBatches(links: EntityRecord<"links">[], size: number) {
    for (let i = 0; i < links.length; i += size) {
      await this.guard();
      await prisma.$transaction(
        async (tx) => {
          for (const link of links.slice(i, i + size)) {
            let from = this.endOf(link.fromType, link.fromId);
            let to = this.endOf(link.toType, link.toId);
            let fromType = link.fromType;
            let toType = link.toType;
            if (
              from === null ||
              to === null ||
              (fromType === "TASK" && !(await this.inScope(tx, from))) ||
              (toType === "TASK" && !(await this.inScope(tx, to)))
            ) {
              this.report.skipped.links += 1;
              continue;
            }
            if (link.kind === "RELATED" && fromType === toType && to < from) {
              [from, to] = [to, from];
              [fromType, toType] = [toType, fromType];
            }
            // NOTE: a subtask link the tree here already has the other way round would close a cycle:
            // under the lock every SUBTASK_OF write takes, the current hierarchy wins and the report
            // names the link (links.tree.ts, as `createTaskLink`).
            // NOTE: a task is never its own parent (`entity_links_not_self_check`), which the ancestor
            // walk does not see, so it is a loss before the insert.
            if (fromType === toType && from === to) {
              this.report.skipped.links += 1;
              this.loss(
                "link_self",
                `links:${link.id}`,
                "it links a task or project to itself",
              );
              continue;
            }
            if (
              link.kind === "SUBTASK_OF" &&
              fromType === "TASK" &&
              toType === "TASK"
            ) {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`;
              // NOTE: a link already here needs no walk; only a new edge can close a cycle.
              const [here] = await tx.$queryRaw<Array<{ id: bigint }>>`
                SELECT id FROM entity_links
                WHERE kind = 'SUBTASK_OF' AND from_type = 'TASK' AND to_type = 'TASK'
                  AND from_id = ${from} AND to_id = ${to}`;
              if (here) {
                this.report.skipped.links += 1;
                continue;
              }
              if (await closesSubtaskCycle(tx, { fromId: from, toId: to })) {
                this.report.skipped.links += 1;
                this.loss(
                  "link_cycle",
                  `links:${link.id}`,
                  "it would make a task its own ancestor here, so the current hierarchy stays",
                );
                continue;
              }
            }
            const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
              INSERT INTO entity_links (org_id, from_type, from_id, to_type, to_id, kind, created_by_id, created_at)
              VALUES (${this.target.orgId}, ${fromType}::"EntityType", ${from}, ${toType}::"EntityType", ${to},
                ${link.kind}::"LinkKind", ${this.person(link.createdById) ?? this.target.importerId}, ${date(link.createdAt)})
              ON CONFLICT DO NOTHING
              RETURNING id`;
            const created = rows[0];
            if (!created) {
              this.report.skipped.links += 1;
              continue;
            }
            this.report.created.links += 1;
            await this.item(tx, "link", created.id);
          }
        },
        { timeout: 60_000, maxWait: 10_000 },
      );
    }
  }

  // NOTE: fazer-ai/projects#1317. One redirect, with both tasks locked (in id order, as the merge
  // locks them) and read again: a run resumed hours later finds them as people left them, and a task
  // merged since, a target that now points back or is merged itself (a cycle, or a chain the one-hop
  // rule forbids), or an end moved out of the run's scope is never overwritten. Returns why it was
  // refused, null once written (or found already written).
  private async writeMergePointer(
    tx: TransactionClient,
    selfId: bigint,
    intoId: bigint,
    updatedAt: Date,
  ): Promise<string | null> {
    const rows = await tx.$queryRaw<
      Array<{ id: bigint; mergedIntoId: bigint | null }>
    >`SELECT "id", "merged_into_id" AS "mergedIntoId" FROM "tasks"
      WHERE "id" IN (${selfId}, ${intoId}) ORDER BY "id" FOR UPDATE`;
    const self = rows.find((row) => row.id === selfId);
    const into = rows.find((row) => row.id === intoId);
    if (!self || !into) return "one of the two tasks is gone";
    if (self.mergedIntoId === intoId) return null;
    if (self.mergedIntoId !== null)
      return "it was merged into another task since";
    if (into.mergedIntoId !== null)
      return into.mergedIntoId === selfId
        ? "its target was merged into it since"
        : "its target was merged into another task since";
    // NOTE: a task merged into this one since would be left pointing at a redirect, the chain the
    // one-hop rule forbids. A merge into it takes its row lock, held here, so none lands meanwhile.
    const [reaching] = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT "id" FROM "tasks" WHERE "merged_into_id" = ${selfId} LIMIT 1`;
    if (reaching) return "another task was merged into it since";
    if (!(await this.inScope(tx, selfId)) || !(await this.inScope(tx, intoId)))
      return "one of the two tasks left the import's scope";
    await tx.task.update({
      where: { id: selfId },
      data: { mergedIntoId: intoId, updatedAt },
    });
    return null;
  }

  // NOTE: A merged project points at the one it went into, which may come after it in the archive.
  private async writeMergePointers() {
    for (const project of this.model.projects) {
      const p = project.exact;
      if (!p?.mergedIntoId) continue;
      const self = this.projects.get(p.id);
      const into = this.projects.get(p.mergedIntoId);
      if (!self?.created || !into || into.excluded) continue;
      await prisma.project.updateMany({
        where: { id: self.id, mergedIntoId: null },
        data: { mergedIntoId: into.id, updatedAt: date(p.updatedAt) },
      });
    }
    // NOTE: fazer-ai/projects#1241. A merged task the same way, and the mark of a comment a merge
    // brought, both written only on what this run created. A target outside the archive leaves the
    // task unmerged here: a redirect to nothing would hide it from every list.
    for (const task of this.model.tasks) {
      const t = task.exact;
      if (!t?.mergedIntoId) continue;
      const self = this.tasks.get(t.id);
      const into = this.tasks.get(t.mergedIntoId);
      if (!self?.created || self.excluded || !into || into.excluded) continue;
      if (self.id === into.id) continue;
      const refused = await prisma.$transaction((tx) =>
        this.writeMergePointer(tx, self.id, into.id, date(t.updatedAt)),
      );
      if (refused) {
        this.loss(
          "merge_pointer_conflict",
          `tasks:${t.id}`,
          `the task was not merged into tasks:${t.mergedIntoId}: ${refused}`,
        );
      }
    }
    const marks = new Map<bigint, bigint>();
    for (const comment of this.model.comments) {
      const c = comment.exact;
      if (!c?.mergedFromTaskId) continue;
      const self = this.comments.get(c.id);
      const from = this.tasks.get(c.mergedFromTaskId);
      if (self !== undefined && from) marks.set(self, from.id);
    }
    if (marks.size === 0) return;
    const ofRun = await prisma.importItem.findMany({
      where: {
        importId: this.target.importId,
        entityType: "comment",
        entityId: { in: [...marks.keys()] },
      },
      select: { entityId: true },
    });
    for (const { entityId } of ofRun) {
      await prisma.comment.updateMany({
        where: { id: entityId, mergedFromTaskId: null },
        data: { mergedFromTaskId: marks.get(entityId) as bigint },
      });
    }
  }

  private async writeSavedViews() {
    const skipped = new Set(this.plan.viewsSkipped.map((v) => v.sourceId));
    for (const view of this.model.savedViews) {
      const v = view.exact;
      if (!v) continue;
      if (skipped.has(v.id)) {
        this.report.skipped["saved-views"] += 1;
        this.loss(
          "view_filter_names_ids",
          `saved-views:${v.id}`,
          `the view "${v.name}" filters by ids, which arrive with the rewrite of a later release`,
        );
        continue;
      }
      // NOTE: An organization's archive holds only shared views (2.5), and a personal one only its
      // person's own (2.7), which become the recipient's.
      const ownerId = this.personal?.recipientId ?? null;
      if ((v.ownerId !== null) !== (ownerId !== null)) {
        this.report.skipped["saved-views"] += 1;
        continue;
      }
      // NOTE: 4.4. The filter's operands through the maps, over its tree. A label or a status that is
      // nothing here leaves a marker in its place, and the view comes in incomplete, for its reader to
      // choose one (fazer-ai/projects#1049); with a person or a project that does not map it is not
      // imported. A condition is never dropped nor pointed elsewhere, which would show other tasks
      // under the same name.
      const remapped = await this.remapFilter(v);
      if ("unmapped" in remapped) {
        this.report.skipped["saved-views"] += 1;
        this.loss(
          "view_operand_unmapped",
          `saved-views:${v.id}`,
          `the view "${v.name}" filters by ${remapped.unmapped}, which is nothing here`,
        );
        continue;
      }
      await this.guard();
      await prisma.$transaction(async (tx) => {
        const key = this.keyOf(v.external, v.id);
        if (this.colliding("savedViews").has(v.id)) {
          this.loss(
            "key_collision",
            `saved-views:${v.id}`,
            "another view of the archive has the same key here, so this one does not come in",
          );
          return;
        }
        const found = await this.findByKey("savedView", tx, key, {
          ownerId: this.personal?.recipientId,
        });
        // NOTE: also of a view an attempt that died wrote: a resumed run reports what one run would.
        const sayIncomplete = () => {
          const missing = missingOperands(remapped.filter);
          if (missing.length > 0)
            this.loss(
              "view_incomplete",
              `saved-views:${v.id}`,
              `the view "${v.name}" came in incomplete, with nothing here for ${missing
                .map((m) =>
                  m.name ? `the ${m.field} "${m.name}"` : `a ${m.field}`,
                )
                .join(", ")}`,
            );
        };
        if (found) {
          const ofRun = this.ofRun("saved_view", found);
          this.report[ofRun ? "created" : "skipped"]["saved-views"] += 1;
          if (ofRun) sayIncomplete();
          return;
        }
        const taken = new Set(
          (
            await tx.savedView.findMany({
              where: {
                orgId: this.target.orgId,
                ownerId,
                deletedAt: null,
                slug: { startsWith: v.slug.slice(0, 40) },
              },
              select: { slug: true },
            })
          ).map((row) => row.slug),
        );
        // NOTE: the suffix fits inside the slug's 64 characters, cutting the base to make room.
        let slug = v.slug;
        for (let n = 2; taken.has(slug); n++) {
          const suffix = `-${n}`;
          slug = `${v.slug.slice(0, 64 - suffix.length).replace(/-+$/, "")}${suffix}`;
        }
        if (slug !== v.slug)
          this.loss(
            "view_slug_taken",
            `saved-views:${v.id}`,
            `the address "${v.slug}" was taken here, so the view is "${slug}"`,
          );
        const row = await tx.savedView.create({
          data: {
            orgId: this.target.orgId,
            ownerId,
            name: v.name,
            slug,
            filter: remapped.filter as never,
            sort: (v.sort ?? []) as never,
            ...savedViewGroupColumns(v.groupBy),
            layout: v.layout,
            externalSource: key.source,
            externalId: key.id,
            createdAt: date(v.createdAt),
            updatedAt: date(v.updatedAt),
          },
          select: { id: true },
        });
        this.report.created["saved-views"] += 1;
        sayIncomplete();
        await this.item(tx, "saved_view", row.id);
      });
    }
  }

  // NOTE: Phase 3. Each file through the server write, outside any transaction: the staging row
  // commits on its own, the bytes go up, and `finishStaged` publishes it with its restore entry. Its
  // external key is the checkpoint, so a file already stored is skipped on resume. The writer's own
  // check: the task must be one this run resolved (4.6), in the trash or not, never one in someone's
  // Pessoal.
  private async writeAttachments(zip: ZipReader | null) {
    const records = this.model.attachments.filter((a) => a.exact);
    if (records.length === 0) return;
    if (this.target.withoutFiles) {
      for (const a of records)
        this.loss(
          "attachments_left_out",
          `attachments:${a.sourceId}`,
          "the run was asked to import without files",
        );
      return;
    }
    if (!config.attachments || !zip) {
      for (const a of records)
        this.loss(
          "attachments_off",
          `attachments:${a.sourceId}`,
          "this instance has no bucket for files, so the file did not come in",
        );
      return;
    }
    const s3 = bucketClient();
    for (const attachment of records) {
      // NOTE: asked before every file: an organization closed, or a personal run's person removed,
      // while the files go up stops the run there.
      await this.guard();
      const a = attachment.exact as EntityRecord<"attachments">;
      const task = this.tasks.get(a.taskId);
      const key = this.keyOf(a.external, a.id);
      // NOTE: under a personal archive's task found outside the Pessoal, a file not already there is
      // named, as its task's comments are (`outsideChildren`).
      if (
        this.personal &&
        task?.excluded &&
        !this.accountFor(
          "attachment",
          await this.findByExternal("attachment", prisma, key),
        )
      ) {
        this.loss(
          "outside_pessoal",
          `attachments:${a.id}`,
          "its task was imported before and is no longer in the Pessoal, so it is not written",
        );
        continue;
      }
      if (!task || task.excluded) {
        this.report.skipped.attachments += 1;
        continue;
      }
      const stored = await this.findByKey("attachment", prisma, key, {
        taskId: task.id,
      });
      if (stored) {
        this.files.set(a.id, stored);
        this.report.skipped.attachments += 1;
        continue;
      }
      const entry = a.path ? zip.get(a.path) : undefined;
      if (!entry) {
        this.loss(
          "attachment_missing",
          `attachments:${a.id}`,
          "its file is not in the archive",
        );
        continue;
      }
      const bytes = await zip.readAll(entry, a.size + 1);
      const uploaderId = this.person(a.uploadedById);
      // NOTE: The staging row of an attempt that died here (the bucket out, a crash) goes first, with
      // its object, so the file is written once and nothing of the failed attempt stays PENDING.
      await this.dropStaged({ key }, task.id);
      // NOTE: a file posted with a comment that did not come in here comes in on its own, and the
      // report says it left its thread.
      if (a.commentId && !this.comments.has(a.commentId))
        this.loss(
          "attachment_comment_missing",
          `attachments:${a.id}`,
          "the comment it was posted with did not come in, so the file is on the task alone",
        );
      const published = await this.publishFile(task, a, key, uploaderId, () =>
        stageAndWrite(
          prisma as never,
          s3,
          task.id,
          {
            fileName: a.fileName,
            contentType: attachment.contentType ?? a.contentType,
            size: a.size,
            sha256: a.sha256,
          },
          bytes,
          {
            uploadedById: uploaderId,
            // NOTE: How the file was uploaded is the archive's, as a task keeps its `createdVia`;
            // only a file whose uploader is nobody here is the importer's, IMPORT. The activity of
            // the write is the importer's either way (`finishStaged` below).
            via: uploaderId === null ? "IMPORT" : a.uploadedVia,
            orgId: this.target.orgId,
            externalSource: key.source,
            externalId: key.id,
          },
        ),
      );
      // NOTE: a file not published left out by the scope check (its task moved out of the Pessoal
      // after its phase): for a personal archive the report names it, as when the move came first.
      if (!published && this.personal)
        this.loss(
          "outside_pessoal",
          `attachments:${a.id}`,
          "its task was moved out of the Pessoal while the import ran, so it is not written",
        );
      else this.report[published ? "created" : "skipped"].attachments += 1;
    }
  }

  // NOTE: One file's two halves. Any way it does not publish (the write or its transaction threw, or
  // the task moved into a Pessoal since its phase) drops its staging row here, so no row of the run is
  // left PENDING; a throw still ends the run, which a resume finishes.
  private async publishFile(
    task: FoundTask,
    a: EntityRecord<"attachments">,
    key: Key,
    uploaderId: bigint | null,
    stage: () => Promise<StagedWrite>,
  ): Promise<boolean> {
    let published = false;
    let staged: StagedWrite | null = null;
    try {
      staged = await stage();
      const write = staged;
      published = await prisma.$transaction(async (tx) => {
        if (!(await this.inScope(tx, task.id))) return false;
        await finishStaged(
          tx,
          write,
          task,
          {
            uploadedById: uploaderId,
            via: "IMPORT",
            orgId: this.target.orgId,
            externalSource: key.source,
            externalId: key.id,
            createdAt: date(a.createdAt),
            restore: {
              commentId: a.commentId
                ? (this.comments.get(a.commentId) ?? null)
                : null,
              completedAt: dateOrNull(a.completedAt),
              deletedAt: dateOrNull(a.deletedAt),
              updatedAt: date(a.updatedAt),
            },
          },
          {
            record: (client, input) =>
              this.activity(client, {
                ...input,
                meta: this.meta(input.meta as never),
              }),
            holdRoom: holdStorageRoom,
          },
        );
        await this.item(tx, "attachment", write.id);
        return true;
      });
      if (published) this.files.set(a.id, write.id);
      return published;
    } finally {
      // NOTE: By the row's id when the staging returned it, so a failure here never touches another
      // attempt's row of the same key; by the key only when the staging itself threw.
      if (!published)
        await this.dropStaged(staged ? { id: staged.id } : { key }, task.id);
    }
  }

  // NOTE: The staging rows of this run's key for one file, which only this run writes (one apply per
  // organization at a time), made tombstones in one statement as the sweep makes them. Then every
  // tombstone of the task whose object delete has not returned yet, this one and one an earlier
  // attempt made while the bucket was out, has its keys deleted now and is stamped: exactly what the
  // sweep's next pass would do to it (attachments.jobs.ts), done here so the run leaves nothing of a
  // failed attempt in the bucket. A delete the bucket refuses stays for the sweep, which also deletes
  // the key once more a day later and forgets the row, as for any tombstone.
  private async dropStaged(
    which: { key: Key } | { id: bigint },
    taskId: bigint,
  ) {
    const at = this.now();
    const row =
      "id" in which
        ? Prisma.sql`id = ${which.id}`
        : Prisma.sql`external_source = ${which.key.source} AND external_id = ${which.key.id}`;
    await prisma.$executeRaw`
      UPDATE attachments
      SET swept_at = ${at}, deleted_at = COALESCE(deleted_at, ${at}),
          external_source = NULL, external_id = NULL
      WHERE org_id = ${this.target.orgId} AND ${row}
        AND status = 'PENDING' AND swept_at IS NULL
    `;
    const rows = await prisma.$queryRaw<
      Array<{ id: bigint; storage_key: string; upload_key: string | null }>
    >`
      SELECT id, storage_key, upload_key FROM attachments
      WHERE org_id = ${this.target.orgId} AND task_id = ${taskId}
        AND swept_at IS NOT NULL AND object_deleted_at IS NULL
    `;
    for (const row of rows) {
      try {
        await deleteObject(row.storage_key);
        if (row.upload_key !== null) await deleteObject(row.upload_key);
      } catch {
        continue;
      }
      await prisma.$executeRaw`
        UPDATE attachments SET object_deleted_at = ${this.now()}
        WHERE id = ${row.id} AND object_deleted_at IS NULL
      `;
    }
  }

  // NOTE: Phase 3 too: a created project's uploaded icon, through the photo pipeline (staged with its
  // objects outside any transaction, published in one), pointed at with the project's own stamp kept.
  private async writeIcons(zip: ZipReader | null) {
    if (!zip) return;
    if (this.target.withoutFiles) {
      for (const project of this.model.projects)
        if (project.exact?.icon)
          this.loss(
            "icon_left_out",
            `projects:${project.exact.id}`,
            "the run was asked to import without files",
          );
      return;
    }
    for (const project of this.model.projects) {
      const p = project.exact;
      if (!p?.icon) continue;
      const mine = this.projects.get(p.id);
      if (!mine?.created) continue;
      // NOTE: as before every file: a closed organization or a lost claim stops the run here.
      await this.guard();
      const current = await prisma.project.findUnique({
        where: { id: mine.id },
        select: { iconId: true },
      });
      if (current?.iconId) {
        this.report.skipped.icons += 1;
        continue;
      }
      const entry = zip.get(p.icon);
      if (!entry) continue;
      try {
        const bytes = await zip.readAll(entry, 16 * 1024 * 1024);
        const staged = await stagePhoto(
          { projectId: mine.id, orgId: this.target.orgId },
          bytes,
        );
        const holder: PhotoHolder<null> = {
          owner: { projectId: mine.id, orgId: this.target.orgId },
          // NOTE: the project's row locked and its slot read again: an icon a person saved while the
          // bytes went up stays, and the staged photo is left for the sweep (Codex r2 on #967).
          lock: async (tx) => {
            const [row] = await tx.$queryRaw<Array<{ icon_id: string | null }>>`
              SELECT icon_id FROM projects WHERE id = ${mine.id} FOR UPDATE`;
            if (row?.icon_id) throw new IconTakenError();
            return null;
          },
          point: async (tx, _row, iconId) => {
            await tx.project.update({
              where: { id: mine.id },
              data: { iconId, updatedAt: date(p.updatedAt) },
            });
            return { replaced: null };
          },
        };
        await prisma.$transaction((tx) =>
          publishStaged(tx, holder, staged, this.now()),
        );
        this.report.created.icons += 1;
      } catch (error) {
        if (error instanceof IconTakenError) {
          this.report.skipped.icons += 1;
          continue;
        }
        this.loss(
          "icon_refused",
          `projects:${p.id}`,
          this.refusal(error, "its icon could not be stored"),
        );
      }
    }
  }

  // NOTE: The destination numbers of the tasks and projects of the archive that are here, by their
  // archive id (their number at the source). One found in someone's Pessoal is not here for this.
  private numbersCache: {
    tasks: Map<string, string>;
    projects: Map<string, string>;
  } | null = null;

  private async numbers() {
    if (this.numbersCache) return this.numbersCache;
    const ids = <T extends { id: bigint; excluded: boolean }>(
      m: Map<string, T>,
    ) => [...m.values()].filter((v) => !v.excluded).map((v) => v.id);
    const [tasks, projects] = await Promise.all([
      prisma.task.findMany({
        where: { orgId: this.target.orgId, id: { in: ids(this.tasks) } },
        select: { id: true, number: true },
      }),
      prisma.project.findMany({
        where: { orgId: this.target.orgId, id: { in: ids(this.projects) } },
        select: { id: true, number: true },
      }),
    ]);
    const byId = (rows: Array<{ id: bigint; number: bigint }>) =>
      new Map(rows.map((r) => [r.id, r.number.toString()]));
    const of = <T extends { id: bigint; excluded: boolean }>(
      m: Map<string, T>,
      found: Map<bigint, string>,
    ) => {
      const out = new Map<string, string>();
      for (const [source, v] of m) {
        const number = v.excluded ? undefined : found.get(v.id);
        if (number) out.set(source, number);
      }
      return out;
    };
    this.numbersCache = {
      tasks: of(this.tasks, byId(tasks)),
      projects: of(this.projects, byId(projects)),
    };
    return this.numbersCache;
  }

  // NOTE: fazer-ai/projects#1049. What of this organization a view's operand can be besides what the
  // archive's records map to: a label by its title, as `writeWorkflowsAndLabels` finds one, and, when a
  // personal archive is restored here by the person who exported it, a status or a label by its own id,
  // which is still the same row. In any other import the same number would be something else.
  private hereCache: {
    statuses: Set<string>;
    labels: Set<string>;
    titles: Map<string, string>;
  } | null = null;

  private async operandsHere() {
    if (this.hereCache) return this.hereCache;
    const home =
      this.plan.personal?.exporter === true &&
      originOf(this.source) === `projects:${this.target.orgUuid}`;
    const where = { orgId: this.target.orgId };
    const labels = await prisma.label.findMany({
      where,
      select: { id: true, title: true },
    });
    const statuses = home
      ? await prisma.taskStatus.findMany({ where, select: { id: true } })
      : [];
    this.hereCache = {
      statuses: new Set(statuses.map((s) => s.id.toString())),
      labels: new Set(home ? labels.map((l) => l.id.toString()) : []),
      titles: new Map(
        labels.map((l) => [l.title.toLowerCase(), l.id.toString()]),
      ),
    };
    return this.hereCache;
  }

  // NOTE: What the archive calls a label or a status: the view's own `operands` (format 1.1), else its
  // record, which an older archive has for the ones its tasks use.
  private operandName(
    view: EntityRecord<"saved-views">,
    field: MissingField,
    id: string,
  ): Pick<MissingOperand, "name" | "workflow"> {
    const said = view.operands?.find((o) => o.field === field && o.id === id);
    if (said) return { name: said.name, workflow: said.workflow };
    if (field === "label") {
      const label = this.model.labels.find((l) => l.exact?.id === id)?.exact;
      return { name: label?.title ?? null, workflow: null };
    }
    for (const { exact } of this.model.workflows) {
      const status = exact?.statuses.find((s) => s.id === id);
      if (exact && status) return { name: status.name, workflow: exact.name };
    }
    return { name: null, workflow: null };
  }

  // NOTE: 4.4. A saved view's filter with every operand mapped: a project through the projects (by its
  // number), a status and a label through theirs, a person through the people mapping, inside every
  // nested predicate; `me` is the reader and stays. A label or a status that is nothing here becomes a
  // marker (`saved-view-missing.ts`), and so does one that was already missing where the archive was
  // made. The first person or project that maps to nothing is named.
  private async remapFilter(
    view: EntityRecord<"saved-views">,
  ): Promise<{ filter: unknown } | { unmapped: string }> {
    const { projects } = await this.numbers();
    const here = await this.operandsHere();
    const people = this.people;
    let unmapped: string | null = null;
    const refs = new Map<string, number>();
    const operand = (field: MissingField, value: unknown): unknown => {
      const marker = readMarker(value);
      if (!marker && typeof value !== "string" && typeof value !== "number")
        return value;
      const id = marker ? null : String(value);
      const named = marker ?? this.operandName(view, field, id as string);
      let mapped: string | undefined;
      if (id !== null) {
        // NOTE: the same row before one of its old title, which may name another label by now.
        if (field === "label")
          mapped = here.labels.has(id) ? id : this.labels.get(id)?.toString();
        else if (here.statuses.has(id)) mapped = id;
        else if (!this.statusesMerged.has(id))
          mapped = this.statuses.get(id)?.toString();
      }
      if (!mapped && field === "label" && named.name)
        mapped = here.titles.get(named.name.toLowerCase());
      if (mapped) return typeof value === "number" ? Number(mapped) : mapped;
      const key = `${field}:${marker ? `#${marker.missing}` : id}`;
      const ref = refs.get(key) ?? refs.size + 1;
      refs.set(key, ref);
      return missingMarker({
        ref,
        field,
        name: named.name,
        workflow: named.workflow,
      });
    };
    const one = (field: FilterField, value: FilterScalar): unknown => {
      if (field === "label" || field === "status") return operand(field, value);
      if (typeof value !== "string" && typeof value !== "number") return value;
      const id = String(value);
      const kind = FILTER_FIELDS[field].kind;
      let mapped: string | null | undefined;
      if (kind === "user") {
        if (id === "me") return value;
        mapped = people.get(id)?.toString();
      } else if (field === "project") mapped = projects.get(id);
      else return value;
      if (!mapped) {
        unmapped ??= `${field} ${id}`;
        return value;
      }
      return typeof value === "number" ? Number(mapped) : mapped;
    };
    const walk = (node: unknown): unknown => {
      if (!node || typeof node !== "object") return node;
      const n = node as Record<string, unknown>;
      if (Array.isArray(n.and)) return { ...n, and: n.and.map(walk) };
      if (Array.isArray(n.or)) return { ...n, or: n.or.map(walk) };
      if (n.not !== undefined) return { ...n, not: walk(n.not) };
      const field = n.field;
      if (
        typeof field !== "string" ||
        !Object.hasOwn(FILTER_FIELDS, field) ||
        n.value === undefined
      )
        return n;
      const kind = FILTER_FIELDS[field as FilterField].kind;
      if (kind !== "id" && kind !== "user") return n;
      const value = n.value as FilterScalar | FilterScalar[];
      return {
        ...n,
        value: Array.isArray(value)
          ? value.map((v) => one(field as FilterField, v))
          : one(field as FilterField, value),
      };
    };
    const out = walk(view.filter) as FilterNode;
    return unmapped ? { unmapped } : { filter: out };
  }

  // NOTE: Phase 4 (4.4, fazer-ai/projects#948). Every row of the run not yet stamped: its markdown
  // (a task's or a project's description, a comment's body, a review's note) rewritten through the
  // maps and the row stamped in one transaction, a batch at a time, so a resume finds only what is
  // still to do and a rewritten text is never rewritten again. A row with no markdown is only stamped.
  // The batch's items are claimed inside the transaction (`FOR UPDATE`, then read again), so two
  // attempts that overlap never rewrite one row twice (Codex r1 on #975).
  private async rewriteReferences() {
    const context = await this.rewriteContext();
    for (;;) {
      await this.guard();
      const batch = await prisma.importItem.findMany({
        where: { importId: this.target.importId, linksResolvedAt: null },
        select: { entityType: true, entityId: true },
        take: 200,
      });
      if (batch.length === 0) return;
      await prisma.$transaction(
        async (tx) => {
          const claimed = await tx.$queryRaw<
            Array<{ entityType: string; entityId: bigint }>
          >`
            SELECT entity_type AS "entityType", entity_id AS "entityId" FROM import_items
            WHERE import_id = ${this.target.importId} AND links_resolved_at IS NULL
              AND (entity_type, entity_id) IN (${Prisma.join(
                batch.map(
                  (item) => Prisma.sql`(${item.entityType}, ${item.entityId})`,
                ),
              )})
            FOR UPDATE`;
          for (const item of claimed)
            await this.rewriteRow(tx, item.entityType, item.entityId, context);
          if (claimed.length === 0) return;
          await tx.importItem.updateMany({
            where: {
              importId: this.target.importId,
              linksResolvedAt: null,
              OR: claimed.map((item) => ({
                entityType: item.entityType,
                entityId: item.entityId,
              })),
            },
            data: { linksResolvedAt: this.now() },
          });
        },
        { timeout: 5 * 60_000, maxWait: 10_000 },
      );
    }
  }

  // NOTE: One row of the run. It is rewritten only while it is still what the import wrote: its
  // `updated_at` is the archive's (an edit here, or a move, advances it, and the rewrite itself leaves
  // it a millisecond past), and the update is conditional on it, so nothing a member wrote is read as
  // the source's or overwritten (Codex r1 on #975). A row under a task no longer in the run's scope
  // (4.1: moved into someone's Pessoal, or out of the recipient's) is left as it is.
  private async rewriteRow(
    tx: TransactionClient,
    entityType: string,
    id: bigint,
    run: RewriteContextOfRun,
  ) {
    // NOTE: a file's name, when the file did not come in, is shown only on its own task (the task's
    // description, its comments and its reviews): another row may be read by people who never saw that
    // task, so there the link says only what it said (Codex r7 on #975).
    const on = (taskId: bigint | null): RewriteContextOfRun => ({
      ...run,
      attachment: (fileId) => {
        const found = run.attachment(fileId);
        if (!found || !("name" in found)) return found;
        const owner = run.fileTask.get(fileId) ?? null;
        return taskId !== null && owner === taskId ? found : { hidden: true };
      },
    });
    let context = on(null);
    const mentions = (text: string) => [
      ...new Set(
        extractMentionHandles(text).flatMap((h) => {
          const user = context.userOfHandle.get(h);
          return user === undefined ? [] : [user];
        }),
      ),
    ];
    const same = (a: bigint[], b: bigint[]) =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    const asWritten = (
      at: Date,
      text: string | null,
      expected: { at: number; text: string | null } | undefined,
    ) =>
      expected !== undefined &&
      at.getTime() === expected.at &&
      text === expected.text;
    if (entityType === "task") {
      const row = await tx.task.findUnique({
        where: { id },
        select: { description: true, updatedAt: true, mentionUserIds: true },
      });
      if (!row?.description) return;
      if (
        !asWritten(
          row.updatedAt,
          row.description,
          context.writtenAt.task.get(id),
        )
      )
        return;
      if (!(await this.inScope(tx, id))) return;
      context = on(id);
      // NOTE: the archive's text is what is rewritten, and the lines naming who was assigned at the
      // origin are appended to it as they are, so a name is never read as a reference or a mention
      // (Codex r4 on #975).
      const record = context.writtenAt.task.get(id)?.record;
      const own = record
        ? rewriteImportedMarkdown(record.description ?? "", context)
        : rewriteImportedMarkdown(row.description, context);
      const description = record
        ? (this.taskDescription(record, own || null) ?? "")
        : own;
      const mentioned = mentions(own);
      if (
        description === row.description &&
        same(mentioned, row.mentionUserIds)
      )
        return;
      await tx.task.updateMany({
        where: { id, updatedAt: row.updatedAt, description: row.description },
        data: {
          description,
          descriptionText: markdownToText(description),
          mentionUserIds: mentioned,
          // NOTE: the archive's moment stays: the rewrite is part of writing the row, not an edit.
          updatedAt: row.updatedAt,
        },
      });
    } else if (entityType === "project") {
      const row = await tx.project.findUnique({
        where: { id },
        select: { description: true, updatedAt: true },
      });
      if (!row?.description) return;
      if (
        !asWritten(
          row.updatedAt,
          row.description,
          context.writtenAt.project.get(id),
        )
      )
        return;
      const description = rewriteImportedMarkdown(row.description, context);
      if (description !== row.description)
        await tx.project.updateMany({
          where: { id, updatedAt: row.updatedAt, description: row.description },
          data: { description, updatedAt: row.updatedAt },
        });
    } else if (entityType === "comment") {
      const row = await tx.comment.findUnique({
        where: { id },
        select: {
          body: true,
          deletedAt: true,
          updatedAt: true,
          mentionUserIds: true,
          entityType: true,
          entityId: true,
        },
      });
      if (!row || row.deletedAt) return;
      if (
        !asWritten(row.updatedAt, row.body, context.writtenAt.comment.get(id))
      )
        return;
      if (row.entityType === "TASK" && !(await this.inScope(tx, row.entityId)))
        return;
      if (row.entityType === "TASK") context = on(row.entityId);
      const body = rewriteImportedMarkdown(row.body, context);
      const mentioned = mentions(body);
      if (body === row.body && same(mentioned, row.mentionUserIds)) return;
      await tx.comment.updateMany({
        where: {
          id,
          updatedAt: row.updatedAt,
          body: row.body,
          deletedAt: null,
        },
        data: { body, mentionUserIds: mentioned, updatedAt: row.updatedAt },
      });
    } else if (entityType === "review") {
      const row = await tx.taskWait.findUnique({
        where: { id },
        select: { note: true, taskId: true },
      });
      if (!row?.note) return;
      if (!(await this.inScope(tx, row.taskId))) return;
      context = on(row.taskId);
      const note = rewriteImportedMarkdown(row.note, context);
      if (note !== row.note)
        await tx.taskWait.updateMany({
          where: { id, note: row.note },
          data: { note },
        });
    }
  }

  // NOTE: The maps the rewrite reads, built once from what the run resolved: the numbers here, the
  // comments, the files found by their key, and each person of the archive by their handle there.
  private async rewriteContext(): Promise<RewriteContextOfRun> {
    const { tasks, projects } = await this.numbers();
    // NOTE: a file follows what the file phase found or published, under the rules it applied (in
    // scope, READY, by native id on a restore); any other is the archive's name (Codex r1 on #975).
    const attachments = new Map<string, { id: string } | { name: string }>();
    const fileTask = new Map<string, bigint | null>();
    // NOTE: a task here two tasks of the archive resolved to is no one file's own: its rows never show
    // a left-out file's name (Codex r9 on #975).
    const sharers = new Map<bigint, number>();
    for (const t of this.tasks.values())
      sharers.set(t.id, (sharers.get(t.id) ?? 0) + 1);
    const ownTask = (sourceId: string) => {
      const id = this.tasks.get(sourceId)?.id;
      return id !== undefined && sharers.get(id) === 1 ? id : null;
    };
    // NOTE: a file the archive names but does not carry is named too, never linked to the source (s7
    // of the verifier on #975).
    for (const left of this.model.filesLeftOut ?? []) {
      attachments.set(left.sourceId, { name: left.fileName });
      fileTask.set(left.sourceId, ownTask(left.taskSourceId));
    }
    for (const a of this.model.attachments) {
      fileTask.set(a.sourceId, ownTask(a.taskSourceId));
      if (!a.exact) continue;
      const id = this.files.get(a.exact.id);
      attachments.set(
        a.exact.id,
        id === undefined ? { name: a.exact.fileName } : { id: id.toString() },
      );
    }
    // NOTE: what the import wrote in each row of the run, by the row's id here: the archive's moment
    // and the text itself, since a later phase may write the moment back (a project's icon).
    const writtenAt: RewriteContextOfRun["writtenAt"] = {
      task: new Map(),
      project: new Map(),
      comment: new Map(),
    };
    for (const t of this.model.tasks) {
      const found = t.exact ? this.tasks.get(t.exact.id) : undefined;
      if (t.exact && found?.created)
        writtenAt.task.set(found.id, {
          at: date(t.exact.updatedAt).getTime(),
          text: this.taskDescription(t.exact),
          record: t.exact,
        });
    }
    for (const p of this.model.projects) {
      const found = p.exact ? this.projects.get(p.exact.id) : undefined;
      if (p.exact && found?.created)
        writtenAt.project.set(found.id, {
          at: date(p.exact.updatedAt).getTime(),
          text: p.exact.description,
        });
    }
    for (const c of this.model.comments) {
      const found = c.exact ? this.comments.get(c.exact.id) : undefined;
      if (c.exact && found !== undefined)
        writtenAt.comment.set(found, {
          at: date(c.exact.updatedAt).getTime(),
          text: c.exact.body,
        });
    }
    const mapped = [...this.people.values()].filter(
      (v): v is bigint => v !== null,
    );
    const users = await prisma.user.findMany({
      where: { id: { in: mapped } },
      select: { id: true, handle: true },
    });
    const handleOf = new Map(users.map((u) => [u.id, u.handle]));
    const personOfHandle = new Map<string, string | null>();
    for (const person of this.model.people) {
      const handle = person.exact?.handle ?? person.handleHint;
      if (!handle) continue;
      const user = this.people.get(person.sourceId) ?? null;
      personOfHandle.set(
        handle.toLowerCase(),
        user === null ? null : (handleOf.get(user) ?? null),
      );
    }
    const userOfHandle = new Map(
      users.map((u) => [u.handle.toLowerCase(), u.id]),
    );
    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: this.target.orgId },
      select: { slug: true },
    });
    const links = this.model.source.links;
    let origin: string | null = null;
    try {
      origin = links ? new URL(links.instanceUrl).origin : null;
    } catch {
      origin = null;
    }
    return {
      task: (n) => tasks.get(n) ?? null,
      project: (n) => projects.get(n) ?? null,
      comment: (id) => this.comments.get(id)?.toString() ?? null,
      attachment: (id) => attachments.get(id) ?? null,
      fileTask,
      person: (handle) => personOfHandle.get(handle.toLowerCase()) ?? null,
      source: {
        origin,
        slug: links?.slug ?? "",
        slugs: links
          ? [links.slug, ...links.oldSlugs].map((slug) => slug.toLowerCase())
          : [],
        ownsLegacyUrls: links?.ownsLegacyUrls ?? false,
      },
      destination: { origin: new URL(config.publicUrl).origin, slug: org.slug },
      userOfHandle,
      writtenAt,
    };
  }
}
