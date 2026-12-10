// NOTE: ClickUp into the neutral model (docs/portability.md 6.2; fazer-ai/projects#674). Two pure
// functions, one per input: `parseClickUpWorkspace` reads what `readClickUpWorkspace` brought from
// the API, and `parseClickUpCsv` reads the workspace's task export. No network, no clock, so the same
// input gives the same model. Each row of the table in 6.2 is one rule below, and everything that
// does not fit lands in `losses[]` with a stable `kind`.

import {
  checklistMarkdown,
  commentMarkdown,
  plainTextMarkdown,
} from "@/shared/portability/clickup/markdown";
import {
  CLICKUP_SOURCE,
  ClickUpModelBuilder,
  type ClickUpParseOptions,
  clickUpDate,
  clickUpDuration,
  clickUpPriority,
  fieldTable,
  hexOrNull,
  join,
  msToIso,
  titleAndLead,
} from "@/shared/portability/clickup/model";
import type { ClickUpWorkspaceRead } from "@/shared/portability/clickup/reader";
import type {
  ClickUpChecklist,
  ClickUpChecklistItem,
  ClickUpComment,
  ClickUpCustomField,
  ClickUpStatus,
  ClickUpTask,
  ClickUpUser,
} from "@/shared/portability/clickup/types";
import { markdownBody } from "@/shared/portability/markdown-text";
import type {
  NeutralComment,
  NeutralCustomField,
  NeutralLink,
  NeutralModel,
} from "@/shared/portability/neutral";
import { normalizeTaskDates } from "@/shared/portability/neutral";

type Builder = ClickUpModelBuilder;

export {
  ClickUpCsvError,
  parseClickUpCsv,
} from "@/shared/portability/clickup/csv";
export {
  CLICKUP_SOURCE,
  type ClickUpParseOptions,
  clickUpCategory,
  clickUpDate,
  clickUpPriority,
} from "@/shared/portability/clickup/model";

const optionName = (o: { name?: string; label?: string } | undefined) =>
  o?.name ?? o?.label ?? null;

// NOTE: A custom field's value as the person reads it in ClickUp, or null when it has none.
export function customFieldValue(field: ClickUpCustomField): string | null {
  const value = field.value;
  if (value === null || value === undefined || value === "") return null;
  const options = field.type_config?.options ?? [];
  switch (field.type) {
    case "drop_down": {
      const option = options.find(
        (o) =>
          o.id === value ||
          (typeof value === "number" && Number(o.orderindex) === value) ||
          (typeof value === "string" && String(o.orderindex) === value),
      );
      return optionName(option) ?? String(value);
    }
    case "labels": {
      const ids = Array.isArray(value) ? value : [value];
      const names = ids.map(
        (id) => optionName(options.find((o) => o.id === id)) ?? String(id),
      );
      return names.length ? names.join(", ") : null;
    }
    case "checkbox":
      return value === true || value === "true" ? "sim" : "não";
    case "date": {
      const at = msToIso(value as string | number);
      return at ?? String(value);
    }
    case "users":
    case "tasks": {
      const items = Array.isArray(value) ? value : [value];
      const names = items.map((v) =>
        typeof v === "object" && v
          ? String(
              (v as { username?: string; name?: string; id?: string })
                .username ??
                (v as { name?: string }).name ??
                (v as { id?: string }).id ??
                "",
            )
          : String(v),
      );
      return names.filter(Boolean).join(", ") || null;
    }
    case "location": {
      const address = (value as { formatted_address?: string })
        ?.formatted_address;
      return address ?? null;
    }
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function itemsWithDetails(
  items: ClickUpChecklistItem[],
): ClickUpChecklistItem[] {
  return items.flatMap((i) => [
    ...(i.assignee ? [i] : []),
    ...itemsWithDetails(i.children ?? []),
  ]);
}

// NOTE: The API read (6.2): Spaces, Folders and Lists as the project tree, each with the workflow of
// its own statuses; every task with its relations, comments, replies and files.
export function parseClickUpWorkspace(
  read: ClickUpWorkspaceRead,
  options: ClickUpParseOptions,
): NeutralModel {
  const workspace = read.team.name?.trim() || "ClickUp";
  const b = new ClickUpModelBuilder(`ClickUp: workspace ${workspace}`);
  for (const member of read.team.members ?? []) b.person(member.user);
  b.loss(
    "not_read",
    `workspace:${read.team.id}`,
    "Docs, Whiteboards, chat, time entries as entries and guests' permissions do not come over",
  );

  // NOTE: A task whose status its List does not list (renamed or removed since) still needs one in
  // the workflow, so the List's set is completed with what its tasks carry before it is built.
  const extra = new Map<string, ClickUpStatus[]>();
  for (const task of read.tasks) {
    const listId = task.list?.id;
    if (!listId || !task.status?.status) continue;
    const held = extra.get(listId) ?? [];
    held.push({ ...task.status, orderindex: Number.MAX_SAFE_INTEGER });
    extra.set(listId, held);
  }

  const listStatus = new Map<string, Map<string, string>>();
  const listWorkflow = new Map<string, string>();
  for (const { space, folders, lists } of read.spaces) {
    const spaceStatuses = space.statuses ?? [];
    const spaceWorkflow = b.workflow(spaceStatuses, space.name);
    const spaceRef = `space:${space.id}`;
    b.model.projects.push({
      sourceId: spaceRef,
      parentSourceId: null,
      title: space.name,
      description: null,
      color: hexOrNull(space.color),
      workflowSourceId: spaceWorkflow.sourceId,
      isPrivate: space.private === true,
      memberSourceIds: (space.members ?? []).flatMap((m) => {
        const id = b.person(m.user);
        return id ? [id] : [];
      }),
      archived: space.archived === true,
    });
    const folderStatuses = new Map<string, ClickUpStatus[]>();
    for (const folder of folders) {
      if (folder.hidden) continue;
      const statuses =
        folder.override_statuses && folder.statuses?.length
          ? folder.statuses
          : spaceStatuses;
      folderStatuses.set(folder.id, statuses);
      b.model.projects.push({
        sourceId: `folder:${folder.id}`,
        parentSourceId: spaceRef,
        title: folder.name,
        description: null,
        color: null,
        workflowSourceId: b.workflow(statuses, folder.name).sourceId,
        isPrivate: false,
        memberSourceIds: [],
        archived: folder.archived === true,
      });
    }
    for (const { list, folderId } of lists) {
      const inFolder =
        folderId && folderStatuses.has(folderId) ? folderId : null;
      const inherited = inFolder
        ? (folderStatuses.get(inFolder) ?? spaceStatuses)
        : spaceStatuses;
      const own = list.statuses?.length ? list.statuses : inherited;
      const workflow = b.workflow(
        [...own, ...(extra.get(list.id) ?? [])],
        list.name,
      );
      listStatus.set(list.id, workflow.byName);
      listWorkflow.set(list.id, workflow.sourceId);
      b.model.projects.push({
        sourceId: `list:${list.id}`,
        parentSourceId: inFolder ? `folder:${inFolder}` : spaceRef,
        title: list.name,
        description: markdownBody(list.content ?? undefined),
        color: null,
        workflowSourceId: workflow.sourceId,
        isPrivate: false,
        memberSourceIds: [],
        archived: list.archived === true,
      });
    }
  }

  const candidates: NeutralLink[] = [];
  for (const task of read.tasks) {
    const listId = task.list?.id;
    const byName = listId ? listStatus.get(listId) : undefined;
    if (!listId || !byName) {
      b.loss(
        "task_without_list",
        `task:${task.id}`,
        `"${task.name}" is in a List that was not read, and was left out`,
      );
      continue;
    }
    const statusSourceId =
      byName.get(task.status?.status?.trim().toLowerCase() ?? "") ??
      b.defaultStatus(listWorkflow.get(listId) ?? "");
    apiTask(b, task, `list:${listId}`, statusSourceId, options);
    if (task.parent)
      candidates.push({
        fromType: "task",
        fromSourceId: task.id,
        toType: "task",
        toSourceId: task.parent,
        kind: "SUBTASK_OF",
      });
    // NOTE: A dependency reads "`task_id` waits on `depends_on`" whichever task answered it, so the
    // link goes from the task depended on to the task that waits (6.2), the same from both ends.
    for (const dependency of task.dependencies ?? [])
      candidates.push({
        fromType: "task",
        fromSourceId: dependency.depends_on,
        toType: "task",
        toSourceId: dependency.task_id,
        kind: "BLOCKS",
      });
    for (const linked of task.linked_tasks ?? [])
      candidates.push({
        fromType: "task",
        fromSourceId: linked.task_id,
        toType: "task",
        toSourceId: linked.link_id,
        kind: "RELATED",
      });
  }
  const imported = new Set(b.model.tasks.map((t) => t.sourceId));
  for (const task of read.tasks)
    if (task.parent && imported.has(task.id) && !imported.has(task.parent))
      b.loss(
        "parent_not_imported",
        `task:${task.id}`,
        `"${task.name}" is a subtask of a task that did not come over`,
      );
  b.links(candidates);

  for (const task of read.tasks) {
    if (!imported.has(task.id)) continue;
    for (const comment of read.comments[task.id] ?? []) {
      b.model.comments.push(apiComment(b, comment, task.id, null));
      for (const reply of read.replies[comment.id] ?? [])
        b.model.comments.push(apiComment(b, reply, task.id, comment.id));
    }
  }
  b.recurrence(`workspace:${read.team.id}`);
  return b.model;
}

function apiTask(
  b: Builder,
  task: ClickUpTask,
  projectSourceId: string,
  statusSourceId: string,
  options: ClickUpParseOptions,
) {
  const ref = `task:${task.id}`;
  const { title, lead } = titleAndLead(task.name);
  const checklists: ClickUpChecklist[] = task.checklists ?? [];
  for (const list of checklists)
    for (const item of itemsWithDetails(list.items ?? []))
      b.loss(
        "checklist_item_details",
        ref,
        `"${item.name}" loses its own assignee`,
      );
  const customFields: NeutralCustomField[] = [];
  for (const field of task.custom_fields ?? []) {
    const value = customFieldValue(field);
    if (value !== null) customFields.push({ name: field.name, value });
  }
  const estimate = clickUpDuration(task.time_estimate);
  if (estimate)
    customFields.push({ name: "Estimativa de tempo", value: estimate });
  const spent = clickUpDuration(task.time_spent);
  if (spent) customFields.push({ name: "Tempo gasto", value: spent });
  if (task.points !== null && task.points !== undefined && task.points !== "")
    customFields.push({ name: "Pontos", value: String(task.points) });

  if (task.group_assignees?.length)
    b.loss(
      "group_assignees",
      ref,
      `${task.group_assignees.length} team assignment(s) do not come over; only people are assigned`,
    );

  const category = b.categoryOf(statusSourceId);
  const dates = normalizeTaskDates(
    clickUpDate(task.start_date, task.start_date_time, options.zone),
    clickUpDate(task.due_date, task.due_date_time, options.zone),
    options.zone,
    ref,
  );
  if (dates.loss) b.model.losses.push(dates.loss);
  const creator = b.person(task.creator);
  const people = (users: ClickUpUser[] | undefined) =>
    (users ?? []).flatMap((u) => {
      const id = b.person(u);
      return id ? [id] : [];
    });

  b.model.tasks.push({
    sourceId: task.id,
    projectSourceId,
    statusSourceId,
    title,
    description: join([
      lead,
      markdownBody(task.markdown_description ?? undefined) ??
        plainTextMarkdown(task.text_content ?? task.description),
      checklistMarkdown(checklists),
      fieldTable(customFields),
    ]),
    authorSourceId: creator,
    importedAuthor: task.creator?.username
      ? {
          name: task.creator.username,
          email: task.creator.email ?? null,
          source: CLICKUP_SOURCE,
        }
      : null,
    priority: clickUpPriority(task.priority),
    startAt: dates.startAt,
    dueAt: dates.dueAt,
    allDay: dates.allDay,
    timezone: options.zone,
    doneAt:
      category === "DONE"
        ? (msToIso(task.date_done) ??
          msToIso(task.date_closed) ??
          msToIso(task.date_updated))
        : null,
    assigneeSourceIds: people(task.assignees),
    labelSourceIds: (task.tags ?? []).flatMap((tag) => {
      const id = b.label(tag.name, tag.tag_bg);
      return id ? [id] : [];
    }),
    watcherSourceIds: people(task.watchers),
    recurrence: null,
    customFields,
    createdAt: msToIso(task.date_created),
  });

  for (const attachment of task.attachments ?? []) {
    b.model.attachments.push({
      sourceId: attachment.id,
      taskSourceId: task.id,
      commentSourceId: null,
      fileName: attachment.title?.trim() || "arquivo",
      contentType: attachment.mimetype ?? null,
      size: typeof attachment.size === "number" ? attachment.size : null,
      sha256: null,
      bytes: { kind: "url", url: attachment.url, withCredential: true },
      uploaderSourceId: b.person(attachment.user),
      createdAt: msToIso(attachment.date ?? null),
    });
  }
}

function apiComment(
  b: Builder,
  comment: ClickUpComment,
  taskId: string,
  parentSourceId: string | null,
): NeutralComment {
  if (comment.assignee)
    b.loss(
      "comment_assignment",
      `comment:${comment.id}`,
      "the comment was assigned in ClickUp; it comes over as a plain comment",
    );
  return {
    sourceId: comment.id,
    entityType: "task",
    entitySourceId: taskId,
    parentSourceId,
    authorSourceId: b.person(comment.user),
    importedAuthor: comment.user?.username
      ? {
          name: comment.user.username,
          email: comment.user.email ?? null,
          source: CLICKUP_SOURCE,
        }
      : null,
    body:
      commentMarkdown(comment.comment) ??
      plainTextMarkdown(comment.comment_text) ??
      "",
    reactions: [],
    createdAt: msToIso(comment.date) ?? new Date(0).toISOString(),
    editedAt: null,
    deletedAt: null,
  };
}
