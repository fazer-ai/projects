// NOTE: The Asana API's read into the neutral model, one rule per row of the table in
// docs/portability.md 6.3. Pure: what it reads came through `readAsanaProjects`, and it writes nothing.

import { plainTextMarkdown } from "@/shared/portability/clickup/markdown";
import { fileLink } from "@/shared/portability/markdown-text";
import {
  type NeutralCustomField,
  type NeutralLink,
  type NeutralModel,
  normalizeTaskDates,
} from "@/shared/portability/neutral";
import { asanaHtmlMarkdown } from "./html";
import {
  ASANA_SOURCE,
  AsanaModelBuilder,
  type AsanaParseOptions,
  asanaDate,
  asanaPriority,
  fieldTable,
  isoOrNull,
  isPriorityField,
  join,
  titleAndLead,
} from "./model";
import type {
  AsanaAttachment,
  AsanaCustomField,
  AsanaRead,
  AsanaStory,
  AsanaTask,
  AsanaUser,
} from "./types";

export { AsanaCsvError, parseAsanaCsv } from "./csv";
export { ASANA_SOURCE, type AsanaParseOptions } from "./model";

const APPROVAL: Record<string, string> = {
  pending: "pendente",
  approved: "aprovada",
  rejected: "rejeitada",
  changes_requested: "alterações pedidas",
};

const LIKE = "👍";

export function customFieldValue(field: AsanaCustomField): string | null {
  const display = field.display_value?.trim();
  if (display) return display;
  if (field.enum_value?.name?.trim()) return field.enum_value.name.trim();
  const many = (field.multi_enum_values ?? [])
    .map((o) => o.name?.trim())
    .filter(Boolean);
  if (many.length) return many.join(", ");
  if (field.text_value?.trim()) return field.text_value.trim();
  if (typeof field.number_value === "number") return String(field.number_value);
  return null;
}

export function parseAsanaProjects(
  read: AsanaRead,
  options: AsanaParseOptions,
): NeutralModel {
  const names = read.projects
    .map((p) => p.project.name?.trim())
    .filter(Boolean);
  const b = new AsanaModelBuilder(
    `Asana: ${names.length === 1 ? `projeto ${names[0]}` : `${names.length} projetos`}`,
  );
  const workspaceRef = `workspace:${read.workspace?.gid ?? "?"}`;

  // NOTE: The team is a parent project only when several of the projects read belong to it.
  const byTeam = new Map<string, number>();
  for (const { project } of read.projects)
    if (project.team?.gid)
      byTeam.set(project.team.gid, (byTeam.get(project.team.gid) ?? 0) + 1);
  const teams = new Set<string>();
  // NOTE: Below a parent, a public project inherits the parent's access, so the team's parent project
  // is public when any project of it read is, and a private one stays restricted to its own members
  // under it. Only a team of private projects is private, to all of their members, so nobody who saw
  // a child in Asana loses the parent above it.
  const privacyOf = new Map<string, ReturnType<typeof b.privacy>>();
  for (const { project } of read.projects)
    privacyOf.set(project.gid, b.privacy(project));
  const teamPrivacy = new Map<
    string,
    { isPrivate: boolean; memberSourceIds: string[] }
  >();
  for (const { project } of read.projects) {
    const gid = project.team?.gid;
    const own = privacyOf.get(project.gid);
    if (!gid || !own) continue;
    const team = teamPrivacy.get(gid) ?? {
      isPrivate: true,
      memberSourceIds: [],
    };
    team.isPrivate &&= own.isPrivate;
    team.memberSourceIds = [
      ...new Set([...team.memberSourceIds, ...own.memberSourceIds]),
    ];
    teamPrivacy.set(gid, team);
  }

  const importedIn = new Map<string, string>();
  const candidates: NeutralLink[] = [];
  const parents = new Map<string, string>();

  for (const { project, sections, tasks } of read.projects) {
    const projectSourceId = `project:${project.gid}`;
    const title = project.name?.trim() || "Projeto sem nome";
    const workflow = b.workflow(
      `project:${project.gid}`,
      title,
      sections.map((s) => ({
        sourceId: `section:${s.gid}`,
        name: s.name ?? "",
      })),
    );
    const team = project.team?.gid ? project.team : null;
    let parentSourceId: string | null = null;
    if (team && (byTeam.get(team.gid) ?? 0) > 1) {
      parentSourceId = `team:${team.gid}`;
      if (!teams.has(team.gid)) {
        teams.add(team.gid);
        b.model.projects.push({
          sourceId: parentSourceId,
          parentSourceId: null,
          title: team.name?.trim() || "Time",
          description: null,
          color: null,
          workflowSourceId: workflow.sourceId,
          isPrivate: teamPrivacy.get(team.gid)?.isPrivate ?? true,
          memberSourceIds: teamPrivacy.get(team.gid)?.memberSourceIds ?? [],
          archived: false,
        });
      }
    }
    b.model.projects.push({
      sourceId: projectSourceId,
      parentSourceId,
      title,
      description:
        asanaHtmlMarkdown(project.html_notes) ??
        plainTextMarkdown(project.notes),
      color: null,
      workflowSourceId: workflow.sourceId,
      isPrivate: privacyOf.get(project.gid)?.isPrivate ?? true,
      memberSourceIds: privacyOf.get(project.gid)?.memberSourceIds ?? [],
      archived: project.archived === true,
    });

    for (const task of tasks) {
      const earlier = importedIn.get(task.gid);
      if (earlier) {
        b.loss(
          "other_project",
          `task:${task.gid}`,
          `"${task.name ?? ""}" is also in the project "${title}"; it came over once, in the first project read`,
        );
        continue;
      }
      importedIn.set(task.gid, projectSourceId);
      // NOTE: A membership in a project that was not read is the same loss: the task lives in one.
      for (const membership of task.memberships ?? []) {
        const other = membership.project;
        if (!other?.gid || other.gid === project.gid) continue;
        if (read.projects.some((p) => p.project.gid === other.gid)) continue;
        b.loss(
          "other_project",
          `task:${task.gid}`,
          `"${task.name ?? ""}" is also in the project "${other.name ?? other.gid}", which was not imported`,
        );
      }
      const section = (task.memberships ?? []).find(
        (m) => m.project?.gid === project.gid,
      )?.section?.gid;
      const statusSourceId = task.completed
        ? workflow.done
        : ((section && workflow.bySection.get(`section:${section}`)) ??
          workflow.first);
      apiTask(b, task, projectSourceId, statusSourceId, read, options);
      if (task.parent?.gid) {
        parents.set(task.gid, task.parent.gid);
        candidates.push({
          fromType: "task",
          fromSourceId: task.gid,
          toType: "task",
          toSourceId: task.parent.gid,
          kind: "SUBTASK_OF",
        });
      }
      // NOTE: "T depends on D" is D blocking T, whichever of the two tasks answered it.
      for (const dependency of task.dependencies ?? [])
        if (dependency.gid)
          candidates.push({
            fromType: "task",
            fromSourceId: dependency.gid,
            toType: "task",
            toSourceId: task.gid,
            kind: "BLOCKS",
          });
      for (const dependent of task.dependents ?? [])
        if (dependent.gid)
          candidates.push({
            fromType: "task",
            fromSourceId: task.gid,
            toType: "task",
            toSourceId: dependent.gid,
            kind: "BLOCKS",
          });
    }
  }

  for (const [child, parent] of parents)
    if (!importedIn.has(parent))
      b.loss(
        "parent_not_imported",
        `task:${child}`,
        "a subtask whose parent task did not come over",
      );
  b.links(candidates);
  b.loss(
    "not_read",
    workspaceRef,
    "Asana's activity (system stories), portfolios, goals, forms and status updates do not come over",
  );
  b.recurrence(workspaceRef);
  return b.model;
}

function apiTask(
  b: AsanaModelBuilder,
  task: AsanaTask,
  projectSourceId: string,
  statusSourceId: string,
  read: AsanaRead,
  options: AsanaParseOptions,
) {
  const ref = `task:${task.gid}`;
  const { title, lead } = titleAndLead(task.name ?? "");
  const customFields: NeutralCustomField[] = [];
  let priority = 0;
  for (const field of task.custom_fields ?? []) {
    const value = customFieldValue(field);
    const mapped = isPriorityField(field.name)
      ? asanaPriority(field.enum_value?.name ?? value)
      : null;
    if (mapped !== null) {
      priority = mapped;
      continue;
    }
    if (value !== null && field.name?.trim())
      customFields.push({ name: field.name.trim(), value });
  }
  if (task.resource_subtype === "milestone")
    customFields.push({ name: "Tipo", value: "Marco" });
  const approval =
    task.resource_subtype === "approval"
      ? `Aprovação no Asana: ${APPROVAL[task.approval_status ?? ""] ?? task.approval_status ?? "sem estado"}.`
      : null;

  const dates = normalizeTaskDates(
    asanaDate(task.start_on, task.start_at),
    asanaDate(task.due_on, task.due_at),
    options.zone,
    ref,
  );
  if (dates.loss) b.model.losses.push(dates.loss);

  const attachments = read.attachments[task.gid] ?? [];
  const links: string[] = [];
  for (const attachment of attachments) attach(b, attachment, task.gid, links);

  const people = (users: AsanaUser[] | null | undefined) =>
    (users ?? []).flatMap((u) => {
      const id = b.person(u);
      return id ? [id] : [];
    });
  const assignee = b.person(task.assignee);
  const creator = b.person(task.created_by);
  b.model.tasks.push({
    sourceId: task.gid,
    projectSourceId,
    statusSourceId,
    title,
    description: join([
      lead,
      approval,
      asanaHtmlMarkdown(task.html_notes) ?? plainTextMarkdown(task.notes),
      links.length ? links.join("\n") : null,
      fieldTable(customFields),
    ]),
    authorSourceId: creator,
    importedAuthor: task.created_by?.name
      ? {
          name: task.created_by.name,
          email: task.created_by.email ?? null,
          source: ASANA_SOURCE,
        }
      : null,
    priority,
    startAt: dates.startAt,
    dueAt: dates.dueAt,
    allDay: dates.allDay,
    timezone: options.zone,
    doneAt: task.completed ? isoOrNull(task.completed_at) : null,
    assigneeSourceIds: assignee ? [assignee] : [],
    labelSourceIds: [
      ...new Set(
        (task.tags ?? []).flatMap((tag) => {
          const id = b.label(tag.name, tag.color);
          return id ? [id] : [];
        }),
      ),
    ],
    watcherSourceIds: [...new Set(people(task.followers))],
    recurrence: null,
    customFields,
    createdAt: isoOrNull(task.created_at),
  });

  for (const story of read.stories[task.gid] ?? []) comment(b, story, task.gid);
}

// NOTE: A file Asana hosts comes over as a file, its bytes already in the run's staging under its gid;
// one on another host (Google Drive, Dropbox, Box...) is a link in the description.
function attach(
  b: AsanaModelBuilder,
  attachment: AsanaAttachment,
  taskGid: string,
  links: string[],
) {
  const name = attachment.name?.trim() || "arquivo";
  if (attachment.host === "asana" && attachment.download_url) {
    b.model.attachments.push({
      sourceId: attachment.gid,
      taskSourceId: taskGid,
      commentSourceId: null,
      fileName: name,
      contentType: null,
      size: typeof attachment.size === "number" ? attachment.size : null,
      sha256: attachment.sha256 ?? null,
      bytes: {
        kind: "url",
        url: attachment.download_url,
        withCredential: false,
      },
      uploaderSourceId: null,
      createdAt: isoOrNull(attachment.created_at),
    });
    return;
  }
  const url =
    attachment.view_url || attachment.permanent_url || attachment.download_url;
  if (url && /^https?:\/\//i.test(url)) links.push(fileLink(name, url));
  else
    b.loss(
      "attachment_without_link",
      `attachment:${attachment.gid}`,
      `"${name}" on ${attachment.host ?? "an unknown host"} has no address to link to`,
    );
}

function comment(b: AsanaModelBuilder, story: AsanaStory, taskGid: string) {
  if (story.resource_subtype !== "comment_added") return;
  const body =
    asanaHtmlMarkdown(story.html_text) ?? plainTextMarkdown(story.text);
  const author = b.person(story.created_by);
  const reactions = [
    ...new Map(
      (story.likes ?? []).flatMap((like) => {
        const id = b.person(like.user);
        return id ? [[id, id] as const] : [];
      }),
    ).keys(),
  ].map((personSourceId) => ({
    personSourceId,
    emoji: LIKE,
    createdAt: null,
  }));
  b.model.comments.push({
    sourceId: story.gid,
    entityType: "task",
    entitySourceId: taskGid,
    parentSourceId: null,
    authorSourceId: author,
    importedAuthor: story.created_by?.name
      ? {
          name: story.created_by.name,
          email: story.created_by.email ?? null,
          source: ASANA_SOURCE,
        }
      : null,
    body,
    reactions,
    createdAt: isoOrNull(story.created_at) ?? new Date(0).toISOString(),
    editedAt: null,
    deletedAt: null,
  });
}
