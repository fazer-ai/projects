// NOTE: fazer-ai/projects#949 (docs/portability.md 4.6). The undo of an import: a run DONE, or FAILED
// after its apply wrote, is undone by whoever may start that run (the admin view for an organization's,
// the person alone for a personal one). Every row in `import_items` goes through its own soft removal,
// through the same service a person would use: links, reminders and open review requests first, then
// files (removed, 7 days to restore), comments and saved views, then tasks and projects (the trash, 30
// days), children before parents, and last the labels and workflows the run created that nothing uses.
// Nothing is purged. Each row is checked where it is now: an organization's run acts only outside
// anyone's Pessoal, a personal one only inside its person's, and a row elsewhere is counted as left. What
// the destination added on top (a task in an imported project, a comment on an imported task) goes to
// the trash with what holds it, and `undoPreview` lists it before the undo runs.
// The undo is a job (`import_undo`), resumable by its cursor in `options.undo`, and the run is UNDONE
// when it ends.

import { type Import, Prisma } from "@/../generated/prisma/client";
import { AttachmentNotFoundError } from "@/api/features/attachments/attachments.model";
import { removeAttachment } from "@/api/features/attachments/attachments.service";
import type { ActorVia } from "@/api/features/core/activity/activity.data";
import { recordActivities } from "@/api/features/core/activity/activity.service";
import {
  createJobIfAbsent,
  type JobResult,
  registerJobHandler,
} from "@/api/features/core/jobs/jobs.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { publishTaskChange } from "@/api/features/realtime/realtime.service";
import {
  CommentForbiddenError,
  CommentNotFoundError,
  deleteComment,
} from "@/api/features/tasks/comments/comments.service";
import {
  deleteLabel,
  LabelNotFoundError,
} from "@/api/features/tasks/labels/labels.service";
import {
  deleteTaskLink,
  LinkNotFoundError,
} from "@/api/features/tasks/links/links.service";
import {
  deleteProject,
  type ProjectChange,
  ProjectForbiddenError,
  ProjectNotFoundError,
  ProjectRuleError,
  publishChange,
} from "@/api/features/tasks/projects/projects.service";
import {
  ReminderNotFoundError,
  removeReminder,
} from "@/api/features/tasks/reminders/reminders.service";
import { cancelImportedReview } from "@/api/features/tasks/reviews/reviews.service";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import {
  applyProjectRemap,
  asImportUndo,
  deleteTask,
  planProjectRemap,
  type TaskActor,
  type TaskChange,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import {
  deleteSavedView,
  SavedViewForbiddenError,
  SavedViewNotFoundError,
} from "@/api/features/tasks/views/saved-views.service";
import {
  deleteWorkflow,
  WorkflowForbiddenError,
  WorkflowNotFoundError,
  WorkflowRuleError,
} from "@/api/features/tasks/workflows/workflows.service";
import type { Principal } from "@/api/lib/auth";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { markdownToText } from "@/shared/markdown";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";
import { type ImportView, importView, openRun } from "./imports.api";
import {
  dropOwnedArchive,
  ImportRefusedError,
  organizationClosedReason,
  undoUntil,
} from "./imports.service";

export const IMPORT_UNDO_KIND = "import_undo";

// NOTE: The order the undo goes in: what hangs from a task before the task, tasks before projects,
// and what a project uses last.
const PHASES = [
  "link",
  "reminder",
  "review",
  "attachment",
  "comment",
  "saved_view",
  "task",
  "project",
  "label",
  "workflow",
] as const;
type Phase = (typeof PHASES)[number];

// NOTE: Rows the undo leaves on purpose: a completion is history of its task, which goes to the trash
// with it (or stays on a task the run found already here), and a status lives and goes with its
// workflow.
const KEPT = ["completion", "status"] as const;

// NOTE: items that are bookkeeping, not rows: `task_subscription:<user>` and its project twin, and the
// `task_undone` and `project_undone` marks.
const BOOKKEEPING = /:|_undone$/;

interface UndoState {
  userId: string;
  visibleAs: string;
  via: ActorVia;
  at: string;
  phase?: Phase;
  after?: string;
  removed?: Record<string, number>;
  left?: Record<string, number>;
  // NOTE: stopped (its requester lost the right, or the organization closed) with its cursor kept, so
  // the run is never applied again over what was already removed (Codex r2 on #977).
  paused?: string;
}

const undoOf = (options: unknown): UndoState | null => {
  const undo = (options as { undo?: UndoState } | null)?.undo;
  return undo && typeof undo.userId === "string" ? undo : null;
};

// NOTE: a task or project this undo removed, marked in the same transaction (`task_undone`,
// `project_undone`), so the label and workflow phases act on what the undo itself removed, never on a
// row someone else had trashed (Codex r12 on #977). It takes the subscriptions the import wrote on it
// (`<kind>_subscription:<user>` items), each only as the import left it: one a person changed since
// (its `updated_at` after the item's) stays, as does one a person added (Codex r11 and r12 on #977).
async function removedByUndo(
  tx: TransactionClient,
  run: Import,
  kind: "task" | "project",
  id: bigint,
) {
  await tx.importItem.createMany({
    data: [
      {
        orgId: run.orgId,
        importId: run.id,
        entityType: `${kind}_undone`,
        entityId: id,
      },
    ],
    skipDuplicates: true,
  });
  const entityType = kind === "task" ? "TASK" : "PROJECT";
  await tx.$executeRaw`
    DELETE FROM entity_subscriptions s USING import_items i
    WHERE i.import_id = ${run.id}
      AND i.entity_type = ${`${kind}_subscription:`} || s.user_id::text
      AND i.entity_id = s.entity_id
      AND s.entity_type = ${entityType}::"EntityType" AND s.entity_id = ${id}
      AND s.updated_at <= i.created_at`;
}

// NOTE: the start of a comment, as plain text on one line.
const EXCERPT_LENGTH = 120;
// NOTE: the body comes cut to its first 2,000 characters, so a huge comment never reaches the process
// whole for 120 of them (Codex r15 on #977).
const excerptOf = (body: string) => {
  const text = markdownToText(body).replace(/\s+/g, " ").trim();
  // NOTE: by code point, so a character is never cut in half (Codex r11 on #977).
  const points = Array.from(text);
  return points.length > EXCERPT_LENGTH
    ? `${points.slice(0, EXCERPT_LENGTH - 1).join("")}…`
    : text;
};

const undoable = (run: Import) =>
  run.scope !== null &&
  (run.status === "DONE" ||
    (run.status === "FAILED" && run.appliedAt !== null));

// NOTE: fazer-ai/projects#949: an undo not asked within its window (`undoUntil`) is refused; one asked
// in time and paused since goes on when asked again, since it already removed part of the run.
function assertUndoInTime(run: Import, now = new Date()) {
  if (undoOf(run.options)) return;
  const until = undoUntil(run);
  if (until && now.getTime() > until.getTime())
    throw new ImportRefusedError("undo_expired", {
      until: until.toISOString(),
    });
}

// NOTE: What the undo would trash, and what the destination added on top of it, for the confirmation.
export async function undoPreview(principal: Principal, rawId: string) {
  const run = await openRun(principal, rawId);
  if (!undoable(run)) throw new ImportRefusedError("not_undoable");
  assertUndoInTime(run);
  const counts = await prisma.importItem.groupBy({
    by: ["entityType"],
    where: { importId: run.id },
    _count: { _all: true },
  });
  const added = await prisma.$queryRaw<
    Array<{ number: bigint; title: string }>
  >`
    SELECT t.number, t.title FROM tasks t
    JOIN import_items p ON p.import_id = ${run.id} AND p.entity_type = 'project' AND p.entity_id = t.project_id
    WHERE t.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM import_items i WHERE i.import_id = ${run.id} AND i.entity_type = 'task' AND i.entity_id = t.id)
    ORDER BY t.number LIMIT 51`;
  // NOTE: what the destination wrote on an imported task or project, removed with it and with no way
  // back (Codex r4 on #977): each comment named as a task is, by where it is (the task's or project's
  // number and title) and the start of what it says, newest first (the verifier on #977), and the
  // total from the same statement, so the two always agree (Codex r11 on #977). Only where the undo
  // itself acts (Codex r1 on #977): never inside someone's Pessoal for an organization's run, only
  // inside the person's own for a personal one.
  const commentList = await prisma.$queryRaw<
    Array<{
      kind: string;
      number: bigint;
      title: string;
      body: string;
      total: bigint;
    }>
  >`
    SELECT *, count(*) OVER () AS total FROM (
      SELECT 'task' AS kind, t.number, t.title, left(c.body, 2000) AS body, c.created_at FROM comments c
      JOIN import_items i ON i.import_id = ${run.id} AND i.entity_type = 'task' AND i.entity_id = c.entity_id
      JOIN tasks t ON t.id = c.entity_id AND t.deleted_at IS NULL
      JOIN projects p ON p.id = t.project_id
      WHERE c.entity_type = 'TASK' AND c.deleted_at IS NULL
        AND (
          (${run.scope} = 'personal' AND p.kind = 'PERSONAL' AND p.owner_id = ${run.personId})
          OR (${run.scope} <> 'personal' AND p.kind <> 'PERSONAL')
        )
        AND NOT EXISTS (SELECT 1 FROM import_items x WHERE x.import_id = ${run.id} AND x.entity_type = 'comment' AND x.entity_id = c.id)
      UNION ALL
      SELECT 'project' AS kind, p.number, p.title, left(c.body, 2000) AS body, c.created_at FROM comments c
      JOIN import_items i ON i.import_id = ${run.id} AND i.entity_type = 'project' AND i.entity_id = c.entity_id
      JOIN projects p ON p.id = c.entity_id AND p.deleted_at IS NULL
      WHERE c.entity_type = 'PROJECT' AND c.deleted_at IS NULL
        AND (
          (${run.scope} = 'personal' AND p.kind = 'PERSONAL' AND p.owner_id = ${run.personId})
          OR (${run.scope} <> 'personal' AND p.kind <> 'PERSONAL')
        )
        AND NOT EXISTS (SELECT 1 FROM import_items x WHERE x.import_id = ${run.id} AND x.entity_type = 'comment' AND x.entity_id = c.id)
    ) added ORDER BY created_at DESC LIMIT 51`;
  const total = commentList[0]?.total ?? 0n;
  // NOTE: the reactions on the comments the undo removes, which go with them for good (Codex r8 on
  // #977).
  const [reactions] = await prisma.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*)::bigint AS n FROM comment_reactions r
    JOIN import_items i ON i.import_id = ${run.id} AND i.entity_type = 'comment' AND i.entity_id = r.comment_id
    JOIN comments c ON c.id = r.comment_id AND c.deleted_at IS NULL
    LEFT JOIN tasks t ON c.entity_type = 'TASK' AND t.id = c.entity_id
    JOIN projects p ON p.id = CASE WHEN c.entity_type = 'TASK' THEN t.project_id ELSE c.entity_id END
    -- NOTE: only where the undo itself acts, as the comments above (Codex r9 on #977).
    WHERE (
      (${run.scope} = 'personal' AND p.kind = 'PERSONAL' AND p.owner_id = ${run.personId})
      OR (${run.scope} <> 'personal' AND p.kind <> 'PERSONAL')
    )`;
  return {
    run: importView(run),
    items: Object.fromEntries(
      // NOTE: the run's own bookkeeping (the subscriptions it wrote, what an undo removed) is no row
      // of the destination to count.
      counts
        .filter((c) => !BOOKKEEPING.test(c.entityType))
        .map((c) => [c.entityType, c._count._all]),
    ) as Record<string, number>,
    added: {
      tasks: added.slice(0, 50).map((t) => ({
        id: t.number.toString(),
        title: t.title,
      })),
      moreTasks: added.length > 50,
      comments: Number(total),
      commentList: commentList.slice(0, 50).map((c) => ({
        on: c.kind as "task" | "project",
        id: c.number.toString(),
        title: c.title,
        excerpt: excerptOf(c.body),
      })),
      moreComments: total > 50n,
      reactions: Number(reactions?.n ?? 0n),
    },
  };
}

// NOTE: The undo asked: the run must be undoable and not being undone already; the job is enqueued in
// the same transaction that records who asked, so a second request finds it there.
// NOTE: `seenFinishedAt`, the run's finish as the caller's preview read it: a run resumed and finished
// again since wrote what the preview did not count, so the undo is refused until it is read again (Codex
// r14 on #978). The claim below holds the run as read here, so a finish after this read fails it too.
export async function requestUndo(
  principal: Principal,
  rawId: string,
  seenFinishedAt?: string,
): Promise<ImportView> {
  const run = await openRun(principal, rawId, { change: true });
  if (!undoable(run)) throw new ImportRefusedError("not_undoable");
  assertUndoInTime(run);
  if (
    seenFinishedAt !== undefined &&
    (run.finishedAt?.toISOString() ?? "") !== seenFinishedAt
  )
    throw new ImportRefusedError("undo_preview_stale");
  const earlier = undoOf(run.options);
  // NOTE: an undo whose job is no longer pending or running (paused, or past its retries) goes on from
  // its cursor on a new request (Codex r3 on #977).
  if (earlier && !earlier.paused) {
    const live = await prisma.job.findFirst({
      where: {
        orgId: run.orgId,
        kind: IMPORT_UNDO_KIND,
        dedupeKey: `import-undo:${run.id}:${earlier.at}`,
        status: { in: ["PENDING", "CLAIMED"] },
      },
      select: { id: true },
    });
    if (live) throw new ImportRefusedError("already_undoing");
  }
  const applying = await prisma.import.findFirst({
    where: { orgId: run.orgId, status: "APPLYING" },
    select: { id: true },
  });
  if (applying) throw new ImportRefusedError("already_applying");
  // NOTE: a paused undo goes on from its cursor, under whoever asks now.
  const state: UndoState = {
    ...(earlier ?? {}),
    paused: undefined,
    userId: principal.user.id.toString(),
    visibleAs: visibilityUserIdOf(principal).toString(),
    via: principal.via,
    at: new Date().toISOString(),
  };
  await prisma.$transaction(async (tx) => {
    const changed = await tx.import.updateMany({
      where: {
        id: run.id,
        status: run.status,
        updatedAt: run.updatedAt,
      },
      data: {
        options: { ...(run.options as object), undo: state as never },
      },
    });
    if (changed.count === 0) throw new ImportRefusedError("already_undoing");
    // NOTE: a key of its own per request, so an undo asked again after one that was refused runs
    // (Codex r1 on #977).
    await createJobIfAbsent(tx, {
      kind: IMPORT_UNDO_KIND,
      dedupeKey: `import-undo:${run.id}:${state.at}`,
      orgId: run.orgId,
      payload: { importId: run.id.toString() },
      runAt: new Date(),
    });
  });
  return importView(
    await prisma.import.findUniqueOrThrow({ where: { id: run.id } }),
  );
}

// NOTE: Whether a task is where the run's view may act on it now (4.6).
async function taskInScope(
  tx: TransactionClient,
  run: Import,
  taskId: bigint,
): Promise<boolean> {
  const rows = await tx.$queryRaw<
    Array<{ kind: string; ownerId: bigint | null }>
  >`
    SELECT p.kind::text AS kind, p.owner_id AS "ownerId" FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.id = ${taskId} FOR SHARE OF t`;
  const row = rows[0];
  if (!row) return false;
  if (run.scope === "personal")
    return row.kind === "PERSONAL" && row.ownerId === run.personId;
  return row.kind !== "PERSONAL";
}

const GONE = [
  TaskNotFoundError,
  ProjectNotFoundError,
  ProjectForbiddenError,
  ProjectRuleError,
  CommentNotFoundError,
  CommentForbiddenError,
  AttachmentNotFoundError,
  LinkNotFoundError,
  ReminderNotFoundError,
  SavedViewNotFoundError,
  SavedViewForbiddenError,
  LabelNotFoundError,
  WorkflowNotFoundError,
  WorkflowForbiddenError,
  WorkflowRuleError,
];

const isGone = (error: unknown) => GONE.some((kind) => error instanceof kind);

// NOTE: One row, in its own transaction: true when it was removed, false when it is left (gone already,
// out of scope, or used by something else).
// NOTE: `checkpoint` writes the undo's cursor in the same transaction as the row it describes, so a
// retried job never counts or acts on a row twice (Codex r1 on #977).
async function undoRow(
  run: Import,
  actor: TaskActor,
  phase: Phase,
  id: bigint,
  checkpoint: (
    tx: TransactionClient,
    removed: boolean,
    // NOTE: what else the row's removal took, counted as removed in the same transaction: the
    // statuses that went with a workflow (Codex r12 on #977).
    also: Record<string, number>,
  ) => Promise<void>,
): Promise<boolean> {
  const taskChanges: TaskChange[] = [];
  const projectChanges: ProjectChange[] = [];
  const also: Record<string, number> = {};
  try {
    const removed = await prisma.$transaction(
      async (tx) => {
        const done = await asImportUndo(() => act(tx));
        await checkpoint(tx, done, done ? also : {});
        return done;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    for (const change of taskChanges) publishTaskChange(change);
    for (const change of projectChanges) publishChange(change);
    return removed;
  } catch (error) {
    if (!isGone(error)) throw error;
    await prisma.$transaction((tx) => checkpoint(tx, false, {}));
    return false;
  }

  async function act(tx: TransactionClient): Promise<boolean> {
    switch (phase) {
      case "link": {
        const link = await tx.entityLink.findUnique({
          where: { id },
          select: {
            fromType: true,
            fromId: true,
            toType: true,
            toId: true,
          },
        });
        if (!link) return false;
        const ends = [
          link.fromType === "TASK" ? link.fromId : null,
          link.toType === "TASK" ? link.toId : null,
        ].filter((v): v is bigint => v !== null);
        for (const end of ends)
          if (!(await taskInScope(tx, run, end))) return false;
        const taskId = ends[0];
        if (taskId === undefined) return false;
        await deleteTaskLink(taskId, id, actor, tx, taskChanges);
        return true;
      }
      case "reminder": {
        const row = await tx.reminder.findUnique({
          where: { id },
          select: { taskId: true },
        });
        if (!row || !(await taskInScope(tx, run, row.taskId))) return false;
        await removeReminder(row.taskId, id, actor, tx, taskChanges);
        return true;
      }
      case "review": {
        const row = await tx.taskWait.findUnique({
          where: { id },
          select: { taskId: true },
        });
        if (!row || !(await taskInScope(tx, run, row.taskId))) return false;
        const ended = await cancelImportedReview(tx, id, {
          userId: actor.viewer.userId,
          via: actor.via,
          orgId: actor.viewer.orgId,
        });
        return ended !== null;
      }
      case "attachment": {
        const row = await tx.attachment.findUnique({
          where: { id },
          select: { taskId: true, deletedAt: true, status: true },
        });
        if (
          !row ||
          row.deletedAt ||
          row.status !== "READY" ||
          !(await taskInScope(tx, run, row.taskId))
        )
          return false;
        await removeAttachment(id, actor, tx, taskChanges);
        return true;
      }
      case "comment": {
        const row = await tx.comment.findUnique({
          where: { id },
          select: { entityType: true, entityId: true, deletedAt: true },
        });
        if (!row || row.deletedAt) return false;
        if (
          row.entityType === "TASK" &&
          !(await taskInScope(tx, run, row.entityId))
        )
          return false;
        await deleteComment(id, actor, tx, taskChanges);
        return true;
      }
      case "saved_view": {
        const row = await tx.savedView.findUnique({
          where: { id },
          select: { deletedAt: true, ownerId: true },
        });
        if (!row || row.deletedAt) return false;
        if (run.scope === "personal" && row.ownerId !== run.personId)
          return false;
        await deleteSavedView(id, { viewer: actor.viewer, via: actor.via }, tx);
        return true;
      }
      case "task": {
        const row = await tx.task.findUnique({
          where: { id },
          select: { deletedAt: true },
        });
        if (!row || row.deletedAt) return false;
        if (!(await taskInScope(tx, run, id))) return false;
        await deleteTask(id, actor, tx, taskChanges);
        await removedByUndo(tx, run, "task", id);
        return true;
      }
      case "project": {
        const row = await tx.project.findUnique({
          where: { id },
          select: { deletedAt: true, kind: true },
        });
        if (!row || row.deletedAt || row.kind === "PERSONAL") return false;
        await deleteProject(
          id,
          { viewer: actor.viewer, via: actor.via },
          tx,
          {},
          projectChanges,
        );
        await removedByUndo(tx, run, "project", id);
        return true;
      }
      case "label": {
        // NOTE: under the label's lock, so a task tagged meanwhile keeps it (Codex r1 on #977).
        await tx.$queryRaw`SELECT id FROM labels WHERE id = ${id} FOR UPDATE`;
        // NOTE: a label some other task still carries stays, read without locking those tasks (Codex
        // r14 on #977); only one that may go has its tagged tasks locked and read again.
        const [usedBefore] = await tx.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*)::bigint AS n FROM task_labels tl
          JOIN tasks t ON t.id = tl.task_id
          WHERE tl.label_id = ${id}
            AND NOT (
              t.deleted_at IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM import_items i
                WHERE i.import_id = ${run.id} AND i.entity_type = 'task_undone' AND i.entity_id = t.id))`;
        if ((usedBefore?.n ?? 0n) > 0n) return false;
        // NOTE: the tagged tasks locked before their state is read, so a restore in flight is seen as
        // it commits (Codex r12 on #977).
        await tx.$queryRaw`
          SELECT t.id FROM tasks t JOIN task_labels tl ON tl.task_id = t.id
          WHERE tl.label_id = ${id} ORDER BY t.id FOR UPDATE OF t`;
        // NOTE: a task the undo itself put in the trash no longer uses it, so a label only the run's
        // tasks carried goes; one a task that was already here (or one written here since) carries
        // stays (the verifier on #977).
        // NOTE: only a task in the undo's own reach counts as one it trashed: one moved into someone's
        // Pessoal and trashed there keeps its label (Codex r11 on #977).
        const [used] = await tx.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*)::bigint AS n FROM task_labels tl
          JOIN tasks t ON t.id = tl.task_id
          WHERE tl.label_id = ${id}
            AND NOT (
              t.deleted_at IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM import_items i
                WHERE i.import_id = ${run.id} AND i.entity_type = 'task_undone' AND i.entity_id = t.id))`;
        if ((used?.n ?? 0n) > 0n) return false;
        await deleteLabel(id, actor, tx, taskChanges);
        return true;
      }
      case "workflow": {
        // NOTE: under the workflow's lock, a workflow holding a status the run did not write (one the
        // destination added since) stays, since its deletion takes every status with it (Codex r7 on
        // #977).
        const [self] = await tx.$queryRaw<Array<{ isDefault: boolean }>>`
          SELECT is_default AS "isDefault" FROM task_workflows WHERE id = ${id} FOR UPDATE`;
        // NOTE: the organization's default (a restore makes the archive's one) stays, decided before any
        // project is touched (Codex r14 on #977).
        if (!self || self.isDefault) return false;
        const foreign = await tx.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*)::bigint AS n FROM task_statuses s
          WHERE s.workflow_id = ${id}
            AND NOT EXISTS (SELECT 1 FROM import_items i WHERE i.import_id = ${run.id} AND i.entity_type = 'status' AND i.entity_id = s.id)`;
        if ((foreign[0]?.n ?? 0n) > 0n) return false;
        // NOTE: a project the undo removed still names the workflow: moved to the organization's
        // default, with its trashed tasks, the workflow nothing else uses goes. A project anyone
        // else has, in the trash or not, keeps it (the verifier on #977).
        // NOTE: read first without locks, so a live project (which keeps the workflow) is never locked
        // here against the order `setProjectWorkflow` takes; the eligible ones are locked and read
        // again (Codex r13 on #977).
        const eligible = (rows: Array<{ ours: boolean; deleted: boolean }>) =>
          rows.every((u) => u.ours && u.deleted);
        const read = (lock: boolean) => tx.$queryRaw<
          Array<{ id: bigint; ours: boolean; deleted: boolean }>
        >`
          SELECT p.id, p.deleted_at IS NOT NULL AS deleted,
            EXISTS (SELECT 1 FROM import_items i WHERE i.import_id = ${run.id} AND i.entity_type = 'project_undone' AND i.entity_id = p.id) AS ours
          FROM projects p WHERE p.workflow_id = ${id} ORDER BY p.id ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
        if (!eligible(await read(false))) return false;
        const users = await read(true);
        if (!eligible(users)) return false;
        // NOTE: a task written here in one of those projects keeps the workflow, so its restore maps
        // from its own status (Codex r11 on #977).
        const [local] = await tx.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*)::bigint AS n FROM tasks t
          JOIN projects p ON p.id = t.project_id
          WHERE p.workflow_id = ${id}
            AND NOT EXISTS (SELECT 1 FROM import_items i WHERE i.import_id = ${run.id} AND i.entity_type = 'task' AND i.entity_id = t.id)`;
        if ((local?.n ?? 0n) > 0n) return false;
        if (users.length > 0) {
          const target = await defaultWorkflowId(actor.viewer.orgId, tx);
          // NOTE: the target workflow locked before its statuses, as `setProjectWorkflow` does, so a
          // concurrent edit of its statuses never deadlocks with the remap (Codex r14 on #977).
          await tx.$queryRaw`SELECT id FROM task_workflows WHERE id = ${target} FOR SHARE`;
          const ctx = {
            tx,
            actorId: actor.viewer.userId,
            actorVia: actor.via,
            orgId: actor.viewer.orgId,
          };
          // NOTE: the activities are written once every project is moved, so none gets an id while
          // the rest still waits on its locks (Codex r11 on #977).
          const activities = [];
          for (const u of users) {
            const plan = await planProjectRemap(u.id, target, ctx);
            activities.push(...(await applyProjectRemap(u.id, plan, ctx)));
            await tx.project.update({
              where: { id: u.id },
              data: { workflowId: target },
            });
            // NOTE: the project's own record of the change, as `setProjectWorkflow` writes it (Codex
            // r14 on #977).
            activities.push({
              orgId: actor.viewer.orgId,
              entityType: "PROJECT" as const,
              entityId: u.id,
              actorId: actor.viewer.userId,
              actorVia: actor.via,
              action: "project.updated" as const,
              before: { workflowId: id.toString() },
              after: { workflowId: target.toString() },
            });
          }
          await recordActivities(tx, activities);
        }
        const [statuses] = await tx.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*)::bigint AS n FROM task_statuses s
          JOIN import_items i ON i.import_id = ${run.id} AND i.entity_type = 'status' AND i.entity_id = s.id
          WHERE s.workflow_id = ${id}`;
        await deleteWorkflow(id, actor, tx);
        if ((statuses?.n ?? 0n) > 0n) also.status = Number(statuses?.n);
        return true;
      }
    }
    return false;
  }
}

// NOTE: The undo itself, from where an earlier attempt stopped. Who asked is checked again first: an
// owner or admin who lost the role, or a person who left, ends the undo with nothing more removed.
// NOTE: `lease`: the job's claim, renewed by the handler; once lost the undo stops before its next row, so
// a second worker the reaper started never runs beside this one (Codex r1 on #977). The organization's
// standing is read again before each page: a suspension or a deletion scheduled meanwhile stops it
// there, resumable, as an apply stops.
export async function runUndo(
  orgId: bigint,
  importId: bigint,
  lease: { lost: boolean } = { lost: false },
) {
  const run = await prisma.import.findFirst({
    where: { id: importId, orgId },
  });
  if (!run || !undoable(run)) return;
  const state = undoOf(run.options);
  if (!state) return;
  const userId = BigInt(state.userId);
  const person = BigInt(state.visibleAs);
  const removed: Record<string, number> = { ...(state.removed ?? {}) };
  const left: Record<string, number> = { ...(state.left ?? {}) };
  let start = state.phase ? PHASES.indexOf(state.phase) : 0;
  let below: bigint | null = state.after ? BigInt(state.after) : null;
  // NOTE: who asked, read again before the first page and before each one after it: a person demoted,
  // removed or deactivated meanwhile, or the organization closed, stops the undo there with its cursor
  // kept (Codex r2 on #977).
  const authority = async () => {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { kind: true, deactivatedAt: true, timezone: true },
    });
    const role = await organizationRoleOf(prisma, orgId, person);
    // NOTE: the person too, for an undo asked through an agent: an owner deactivated since ends it
    // (Codex r3 on #977).
    const owner =
      person === userId
        ? user
        : await prisma.user.findUnique({
            where: { id: person },
            select: { deactivatedAt: true },
          });
    const allowed =
      user !== null &&
      user.deactivatedAt === null &&
      owner !== null &&
      owner.deactivatedAt === null &&
      role !== null &&
      (run.scope === "personal"
        ? run.personId === person
        : isOrganizationAdmin(role)) &&
      !(await organizationClosedReason(orgId));
    return allowed ? user : null;
  };
  const pause = async (why: string) => {
    await saveProgress(prisma, run.id, {
      phase: PHASES[start],
      after: below?.toString() ?? null,
      removed,
      left,
      paused: why,
    });
  };
  const user = await authority();
  if (!user) return pause("undo_refused");
  const actor: TaskActor = {
    viewer: {
      userId,
      visibleAs: person,
      isAdmin: run.scope === "organization",
      orgId,
    },
    via: state.via,
    kind: user.kind,
    timezone: user.timezone,
  };
  for (; start < PHASES.length; start++) {
    const phase = PHASES[start] as Phase;
    for (;;) {
      const page = await prisma.importItem.findMany({
        where: {
          importId: run.id,
          entityType: phase,
          ...(below === null ? {} : { entityId: { lt: below } }),
        },
        select: { entityId: true },
        // NOTE: newest first, so a project's children (written after it) go before it, each counted
        // as its own removal rather than taken along by its parent.
        orderBy: { entityId: "desc" },
        take: 100,
      });
      if (page.length === 0) break;
      if (!(await authority())) return pause("undo_stopped");
      for (const item of page) {
        if (lease.lost) return;
        const at = item.entityId;
        await undoRow(run, actor, phase, at, async (tx, done, also) => {
          const into = done ? removed : left;
          into[phase] = (into[phase] ?? 0) + 1;
          for (const [kind, n] of Object.entries(also))
            removed[kind] = (removed[kind] ?? 0) + n;
          await saveProgress(tx, run.id, {
            phase,
            after: at.toString(),
            removed,
            left,
          });
        });
        below = at;
      }
    }
    below = null;
  }
  const kept = await prisma.importItem.groupBy({
    by: ["entityType"],
    where: { importId: run.id, entityType: { in: [...KEPT] } },
    _count: { _all: true },
  });
  for (const k of kept) left[k.entityType] = k._count._all;
  // NOTE: a status goes with its workflow: the ones of a workflow the undo removed are not left.
  // NOTE: a status the undo removed with its workflow is counted there, the rest of the run's are
  // left, whatever became of them (Codex r12 on #977).
  if (left.status) {
    left.status -= removed.status ?? 0;
    if (left.status <= 0) delete left.status;
  }
  // NOTE: who asked is read from the row as it is now, under its lock, so an erasure that took the name
  // out meanwhile is never written back (Codex r8 on #977).
  const finished = await prisma.$transaction(async (tx) => {
    const [now] = await tx.$queryRaw<
      Array<{ by: string | null; report: unknown }>
    >`SELECT options->'undo'->>'userId' AS by, report FROM imports WHERE id = ${run.id} FOR UPDATE`;
    const report = (now?.report as Record<string, unknown> | null) ?? {};
    return tx.import.update({
      where: { id: run.id },
      data: {
        status: "UNDONE",
        finishedAt: new Date(),
        report: {
          ...report,
          undo: { removed, left, by: now?.by ?? null, at: state.at },
        } as never,
      },
    });
  });
  await dropOwnedArchive(finished);
}

// NOTE: the undo's progress merged into `options.undo` as the row holds it now: who asked, and anything
// else the row carries, is never written back from the snapshot the run started with, so an erasure
// that took the name out meanwhile stays (Codex r8 on #977).
async function saveProgress(
  client: Pick<TransactionClient, "$executeRaw">,
  id: bigint,
  progress: Record<string, unknown>,
) {
  await client.$executeRaw`
    UPDATE imports
    SET options = jsonb_set(options, '{undo}', COALESCE(options->'undo', '{}'::jsonb) || ${JSON.stringify(progress)}::jsonb)
    WHERE id = ${id}`;
}

function payloadId(raw: unknown): bigint | null {
  const value = (raw as { importId?: unknown } | null)?.importId;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  return BigInt(value);
}

export function registerImportUndo(): void {
  registerJobHandler(
    IMPORT_UNDO_KIND,
    async (job, context): Promise<JobResult> => {
      const id = payloadId(job.payload);
      if (!id || job.orgId == null)
        return { result: "fail", error: "bad payload" };
      const orgId = job.orgId;
      const lease = { lost: false };
      const timer = setInterval(
        () => {
          context
            .keepAlive?.()
            .then((held) => {
              if (held === false) lease.lost = true;
            })
            .catch(() => {});
        },
        Math.min(60_000, Math.floor(config.jobs.claimTtlMs / 3)),
      );
      try {
        await runInOrganization(orgId, null, () => runUndo(orgId, id, lease));
      } finally {
        clearInterval(timer);
      }
      return { result: "done" };
    },
  );
}
