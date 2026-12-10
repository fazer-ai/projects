// NOTE: fazer-ai/projects#947 (docs/portability.md 4.2, 4.5 and 5.3). The plan of an import, pure: what
// the archive brings, who each of its people is in the destination, whether this is a restore, and
// what is refused or lost, computed from the archive and one read of the destination the job makes.
// The writer applies the same rules again row by row against the live data (a run may wait while the
// destination changes), so this is a preview and a gate, never a reservation.
//
// Our own format, both scopes. An organization's archive needs the admin view and never holds a
// PERSONAL project (2.5); a personal archive (fazer-ai/projects#966) is its person's Pessoal alone, one
// PERSONAL project and nothing else, and lands in the Pessoal of whoever imports it (4.2). The limits
// of section 8 are read here, so a run over one is refused with the number before anything is written.

import { statusListProblem } from "@/api/features/tasks/statuses/statuses.rules";
import type { Manifest } from "@/shared/portability/format";
import type { Loss, NeutralModel } from "@/shared/portability/neutral";

export interface DestinationMember {
  userId: string;
  email: string | null;
}

export interface PlanDestination {
  orgUuid: string;
  // NOTE: Who runs the import, and whether they hold the admin view an organization's archive needs.
  recipient: { userId: string; isAdmin: boolean };
  // NOTE: The archive's size on disk, and the bounds of section 8 in force.
  archiveBytes: number;
  limits: { maxTasks: number; maxArchiveBytes: number };
  // NOTE: The organization's storage now and its ceiling (null: none), which the archive's files are
  // held to (4.6).
  storage: { usedBytes: string; allowedBytes: string | null };
  // NOTE: Whether the destination already has a STANDARD project; the Pessoal of each member does not
  // count (organizations.md section 8). Without one, the import is a restore (4.2).
  hasStandardProject: boolean;
  // NOTE: The human members, whom the archive's people are matched to by e-mail (4.5).
  members: DestinationMember[];
  // NOTE: The mapping by hand (4.5, fazer-ai/projects#969): a human of the archive named here is this
  // member (a user id) or nobody (null), whatever the e-mail says, and an agent follows its owner.
  mapping?: Record<string, string | null>;
}

export type PlanRefusal =
  | { code: "not_admin" }
  | { code: "personal_project"; sourceRef: string }
  | { code: "personal_archive_shape"; sourceRef: string | null }
  | { code: "archive_too_large"; size: number; limit: number }
  | { code: "too_many_tasks"; count: number; limit: number }
  | { code: "workflow_invalid"; sourceRef: string; detail: string }
  | { code: "no_projects_source" };

export interface PlannedPerson {
  sourceId: string;
  name: string | null;
  email: string | null;
  kind: "HUMAN" | "AGENT";
  // NOTE: The destination member this person is, matched by e-mail; for an agent, its owner's match,
  // since an agent is never created (4.5). Null when nobody matches.
  userId: string | null;
  // NOTE: How `userId` was decided: by e-mail, by hand (the mapping, null included), or not at all.
  matchedBy: "email" | "hand" | null;
}

export interface ImportPlan {
  source: string;
  restore: boolean;
  // NOTE: A personal archive's recipient (whose Pessoal it lands in, and whose key scopes every row,
  // 4.3) and whether they are the person who exported it, the only case the native lookup runs.
  personal: { recipientId: string; exporter: boolean } | null;
  // NOTE: The archive's files against the organization's storage (4.6): when they do not fit, the
  // apply refuses unless the run was asked to import without files.
  files: {
    count: number;
    bytes: number;
    usedBytes: string;
    allowedBytes: string | null;
    fits: boolean;
  };
  people: PlannedPerson[];
  counts: Record<string, number>;
  // NOTE: The saved views left out by the plan. Since fazer-ai/projects#948 none: the writer maps every
  // operand of a view's filter (4.4) and leaves out only a view with one it cannot map. A plan made
  // before that release may still list some, which the writer honors.
  viewsSkipped: Array<{ sourceId: string; name: string; reason: string }>;
  losses: Loss[];
  refused: PlanRefusal | null;
}

// NOTE: Whose Pessoal a personal archive is: its PERSONAL project's owner, or the owner of its own
// views when it has no project. Not the manifest's `requestedBy`, which is whoever asked (an agent
// asks for its owner's Pessoal). A person's id is their identity across organizations, so a Pessoal
// exported from A, imported into B and exported again from B still names its person.
function archivedOwner(model: NeutralModel): string | null {
  const project = model.projects.find((p) => p.exact?.kind === "PERSONAL");
  if (project?.exact?.ownerId) return project.exact.ownerId;
  return model.savedViews.find((v) => v.exact?.ownerId)?.exact?.ownerId ?? null;
}

// NOTE: Every file of the archive counts, a removed one too: it comes back removed with its 7 days to
// restore, stored like any other (attachments.md).
function filesOf(
  model: NeutralModel,
  destination: PlanDestination,
): ImportPlan["files"] {
  const records = model.attachments.filter((a) => a.exact);
  const bytes = records.reduce((sum, a) => sum + (a.exact?.size ?? 0), 0);
  const { usedBytes, allowedBytes } = destination.storage;
  return {
    count: records.length,
    bytes,
    usedBytes,
    allowedBytes,
    fits:
      bytes === 0 ||
      allowedBytes === null ||
      BigInt(usedBytes) + BigInt(bytes) <= BigInt(allowedBytes),
  };
}

export function planImport(
  manifest: Manifest,
  model: NeutralModel,
  destination: PlanDestination,
): ImportPlan {
  const plan: ImportPlan = {
    source: model.source.key,
    restore:
      manifest.scope === "organization" && !destination.hasStandardProject,
    personal:
      manifest.scope === "personal"
        ? {
            recipientId: destination.recipient.userId,
            exporter: false,
          }
        : null,
    files: filesOf(model, destination),
    people: [],
    counts: {
      people: model.people.length,
      workflows: model.workflows.length,
      labels: model.labels.length,
      projects: model.projects.length,
      tasks: model.tasks.length,
      completions: model.completions.length,
      comments: model.comments.length,
      attachments: model.attachments.length,
      reminders: model.reminders.length,
      reviews: model.reviews.length,
      links: model.links.length,
      "saved-views": model.savedViews.length,
    },
    viewsSkipped: [],
    losses: [...model.losses],
    refused: null,
  };
  if (model.source.kind !== "projects") {
    plan.refused = { code: "no_projects_source" };
    return plan;
  }
  if (destination.archiveBytes > destination.limits.maxArchiveBytes) {
    plan.refused = {
      code: "archive_too_large",
      size: destination.archiveBytes,
      limit: destination.limits.maxArchiveBytes,
    };
    return plan;
  }
  if (model.tasks.length > destination.limits.maxTasks) {
    plan.refused = {
      code: "too_many_tasks",
      count: model.tasks.length,
      limit: destination.limits.maxTasks,
    };
    return plan;
  }
  if (manifest.scope === "personal") {
    // NOTE: 2.7: a personal export is the person's Pessoal and what hangs from it, so its only project
    // is that PERSONAL one; anything else is not an archive this app wrote.
    // A member whose Pessoal was never opened exports none: only their own saved views, and nothing
    // that would need a project.
    const other = model.projects.find((p) => p.exact?.kind !== "PERSONAL");
    const empty =
      model.projects.length === 0 &&
      model.tasks.length === 0 &&
      model.comments.length === 0 &&
      model.labels.length === 0 &&
      model.workflows.length === 0 &&
      model.reviews.length === 0 &&
      model.completions.length === 0 &&
      model.reminders.length === 0 &&
      model.attachments.length === 0 &&
      model.links.length === 0;
    // NOTE: and every task hangs from that one project.
    const only = model.projects[0]?.sourceId;
    const stray = model.tasks.find((t) => t.exact?.projectId !== only);
    // NOTE: and every view is that person's own: one owner, the project's when there is one.
    const owners = new Set(
      model.savedViews.map((v) => v.exact?.ownerId ?? null),
    );
    const projectOwner = model.projects[0]?.exact?.ownerId ?? null;
    // NOTE: a Pessoal is private, at the root, live and has no members (projects.md).
    const project = model.projects[0]?.exact;
    if (
      project &&
      (!project.isPrivate ||
        project.parentId !== null ||
        project.archivedAt !== null ||
        project.deletedAt !== null ||
        project.mergedIntoId !== null ||
        project.memberIds.length > 0)
    ) {
      plan.refused = {
        code: "personal_archive_shape",
        sourceRef: `projects:${project.id}`,
      };
      return plan;
    }
    // A PERSONAL project always has its owner (projects.md), so one without is no archive of ours.
    const oneOwner =
      !owners.has(null) &&
      owners.size <= 1 &&
      (model.projects.length === 0 || projectOwner !== null) &&
      (projectOwner === null || owners.size === 0 || owners.has(projectOwner));
    // NOTE: and everything else hangs from what the archive holds: a record naming a task or project
    // it does not bring would be left out silently.
    const taskIds = new Set(model.tasks.map((t) => t.exact?.id));
    const projectIds = new Set(model.projects.map((p) => p.exact?.id));
    const has = (type: string, id: string) =>
      type === "TASK" ? taskIds.has(id) : projectIds.has(id);
    const comments = new Map(model.comments.map((c) => [c.exact?.id, c.exact]));
    // NOTE: every task's status is one of its project's workflow, and every label it carries is one the
    // archive holds.
    const workflowId = model.projects[0]?.exact?.workflowId;
    const statusIds = new Set(
      (
        model.workflows.find((w) => w.exact?.id === workflowId)?.exact
          ?.statuses ?? []
      ).map((s) => s.id),
    );
    const labelIds = new Set(model.labels.map((l) => l.exact?.id));
    // NOTE: and the archive holds that one workflow only, its status ids each once.
    const allStatusIds = model.workflows.flatMap((w) =>
      (w.exact?.statuses ?? []).map((st) => st.id),
    );
    const workflowShape =
      model.workflows.length === (model.projects.length === 0 ? 0 : 1) &&
      (model.projects.length === 0 ||
        model.workflows[0]?.exact?.id === workflowId) &&
      new Set(allStatusIds).size === allStatusIds.length;
    if (!workflowShape) {
      plan.refused = {
        code: "personal_archive_shape",
        sourceRef: "workflows",
      };
      return plan;
    }
    const orphan =
      model.tasks.find(
        (t) =>
          t.exact &&
          (!statusIds.has(t.exact.statusId) ||
            t.exact.labelIds.some((l) => !labelIds.has(l.labelId))),
      )?.sourceId ??
      model.comments.find(
        (c) => c.exact && !has(c.exact.entityType, c.exact.entityId),
      )?.sourceId ??
      // NOTE: a reply's parent is a root comment on the same task or project.
      model.comments.find((c) => {
        const parentId = c.exact?.parentId;
        if (!c.exact || !parentId) return false;
        const parent = comments.get(parentId);
        return (
          !parent ||
          parent.parentId !== null ||
          parent.entityType !== c.exact.entityType ||
          parent.entityId !== c.exact.entityId
        );
      })?.sourceId ??
      [
        ...model.reviews,
        ...model.reminders,
        ...model.completions,
        ...model.attachments,
      ].find((r) => r.exact && !taskIds.has(r.exact.taskId))?.sourceId ??
      // NOTE: a file posted with a comment names a comment of its own task.
      model.attachments.find((a) => {
        const commentId = a.exact?.commentId;
        if (!a.exact || !commentId) return false;
        const comment = comments.get(commentId);
        return (
          comment?.entityType !== "TASK" || comment.entityId !== a.exact.taskId
        );
      })?.sourceId ??
      model.links.find(
        (l) =>
          l.exact &&
          (!has(l.exact.fromType, l.exact.fromId) ||
            !has(l.exact.toType, l.exact.toId)),
      )?.exact?.id;
    if (orphan !== undefined) {
      plan.refused = { code: "personal_archive_shape", sourceRef: orphan };
      return plan;
    }
    // NOTE: and that one owner is a human of the archive's people.
    const owner = archivedOwner(model);
    const humanOwner =
      owner === null
        ? model.projects.length === 0 && model.savedViews.length === 0
        : model.people.some(
            (p) =>
              p.sourceId === owner && (p.exact?.kind ?? "HUMAN") === "HUMAN",
          );
    if (
      other ||
      (model.projects.length !== 1 && !empty) ||
      (model.projects.length === 1 && stray) ||
      !oneOwner ||
      !humanOwner
    ) {
      plan.refused = {
        code: "personal_archive_shape",
        sourceRef: other ? `projects:${other.sourceId}` : null,
      };
      return plan;
    }
  } else {
    if (!destination.recipient.isAdmin) {
      plan.refused = { code: "not_admin" };
      return plan;
    }
    const personal = model.projects.find((p) => p.exact?.kind === "PERSONAL");
    if (personal) {
      plan.refused = {
        code: "personal_project",
        sourceRef: `projects:${personal.sourceId}`,
      };
      return plan;
    }
  }
  for (const workflow of model.workflows) {
    const statuses = workflow.exact?.statuses ?? [];
    const problem = statusListProblem(
      statuses.map((s) => ({
        name: s.name,
        category: s.category,
        isDefault: s.isDefault,
      })),
    );
    if (problem) {
      plan.refused = {
        code: "workflow_invalid",
        sourceRef: `workflows:${workflow.sourceId}`,
        detail: problem,
      };
      return plan;
    }
  }

  const byEmail = new Map<string, string>();
  for (const member of destination.members)
    if (member.email)
      byEmail.set(member.email.trim().toLowerCase(), member.userId);
  const humanMatch = new Map<
    string,
    { userId: string | null; by: PlannedPerson["matchedBy"] }
  >();
  const mapping = destination.mapping ?? {};
  // NOTE: who each human is by e-mail alone, whatever the mapping by hand says: whether the recipient
  // exported the archive is a fact about the archive, not an editable attribution (Codex r1 on #969).
  const byEmailOnly = new Map<string, string | null>();
  for (const person of model.people) {
    if (person.exact?.kind === "AGENT") continue;
    const email = person.email?.trim().toLowerCase();
    const userId = (email && byEmail.get(email)) || null;
    byEmailOnly.set(person.sourceId, userId);
    if (Object.hasOwn(mapping, person.sourceId)) {
      humanMatch.set(person.sourceId, {
        userId: mapping[person.sourceId] ?? null,
        by: "hand",
      });
      continue;
    }
    humanMatch.set(person.sourceId, {
      userId,
      by: userId === null ? null : "email",
    });
  }
  for (const person of model.people) {
    const kind = person.exact?.kind ?? "HUMAN";
    const owner = person.exact?.ownerId ?? null;
    const match =
      kind === "AGENT"
        ? owner === null
          ? undefined
          : humanMatch.get(owner)
        : humanMatch.get(person.sourceId);
    plan.people.push({
      sourceId: person.sourceId,
      name: person.name,
      email: person.email,
      kind,
      userId: match?.userId ?? null,
      matchedBy: match?.by ?? null,
    });
  }

  // NOTE: Whether the recipient is the person whose Pessoal this is, through the people mapping (their
  // e-mail), which holds across installations where the numeric ids differ.
  if (plan.personal) {
    const owner = archivedOwner(model);
    plan.personal.exporter =
      owner !== null && byEmailOnly.get(owner) === destination.recipient.userId;
  }

  return plan;
}
