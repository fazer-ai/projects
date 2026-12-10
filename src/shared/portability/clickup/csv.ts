// NOTE: The ClickUp task CSV (Settings, Imports / Exports, Export Items) into the neutral model
// (docs/portability.md 6.2), for whoever cannot make a token. A pure function of the file's bytes.
// The columns are the ones the help center documents (https://help.clickup.com/hc/en-us/articles/
// 6310551109527): Task ID, Task Name, Task Content, Status, Date Created, Due Date (+ Text), Start
// Date (+ Text), Parent ID, Attachments, Assignees, Tags, Priority, List Name, Folder Name/Path,
// Space Name, Time Estimated, Checklists, Comments, Assigned Comments, Time Spent. Headers are
// matched without case or extra spaces; a column the list does not name is a custom field. What the
// file lacks against the API is a loss: statuses without their type, people without e-mail (so none
// is matched automatically), comments as text, and every relation but the parent.

import {
  checklistMarkdown,
  plainTextMarkdown,
} from "@/shared/portability/clickup/markdown";
import {
  CLICKUP_SOURCE,
  ClickUpModelBuilder,
  type ClickUpParseOptions,
  clickUpCategory,
  clickUpDate,
  clickUpDuration,
  clickUpPriority,
  contentIds,
  fieldTable,
  join,
  msToIso,
  titleAndLead,
} from "@/shared/portability/clickup/model";
import type {
  ClickUpChecklist,
  ClickUpChecklistItem,
} from "@/shared/portability/clickup/types";
import type {
  NeutralCustomField,
  NeutralLink,
  NeutralModel,
} from "@/shared/portability/neutral";
import { noonIn, normalizeTaskDates } from "@/shared/portability/neutral";

export class ClickUpCsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClickUpCsvError";
  }
}

// NOTE: RFC 4180: quoted fields with doubled quotes, commas and line breaks inside them, CRLF or LF
// between records, one pass over the text. A quote that never closes is an error, not a silent
// swallow of the rest of the file.
export function readCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const source = text.startsWith("﻿") ? text.slice(1) : text;
  while (i < source.length) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += char;
      i++;
      continue;
    }
    if (char === '"' && field === "") {
      quoted = true;
      i++;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (char === "\r" || char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += char === "\r" && source[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += char;
    i++;
  }
  if (quoted) throw new ClickUpCsvError("a quoted field never closes");
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

const headerKey = (name: string) =>
  name.trim().toLowerCase().replace(/\s+/g, " ");

// NOTE: Each documented column by every spelling the export is known to use for it.
const COLUMNS = {
  id: ["task id"],
  name: ["task name"],
  content: ["task content", "task description"],
  status: ["status"],
  created: ["date created"],
  due: ["due date"],
  dueText: ["due date text"],
  start: ["start date"],
  startText: ["start date text"],
  parent: ["parent id"],
  attachments: ["attachments"],
  assignees: ["assignees"],
  tags: ["tags"],
  priority: ["priority"],
  list: ["list name", "list"],
  folder: ["folder name/path", "folder name", "folder path", "folder"],
  space: ["space name", "space"],
  estimate: ["time estimated"],
  spent: ["time spent"],
  checklists: ["checklists"],
  comments: ["comments"],
  assignedComments: ["assigned comments"],
} as const;

// NOTE: Documented columns that carry nothing the model takes (a link, a derived text, a sum of the
// subtasks), so they are neither read nor turned into custom fields.
const IGNORED = new Set([
  "task link",
  "task type",
  "task custom id",
  "subtask ids",
  "date created text",
  "time estimated text",
  "time spent text",
  "rolled up time",
  "rolled up time text",
  "latest comment",
]);

type Column = keyof typeof COLUMNS;

// NOTE: A list cell as the export writes it, `[a,b,c]`; a cell without brackets is one value.
function listCell(cell: string): string[] {
  const trimmed = cell.trim();
  if (!trimmed) return [];
  if (!(trimmed.startsWith("[") && trimmed.endsWith("]"))) return [trimmed];
  return trimmed
    .slice(1, -1)
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function json(cell: string): unknown {
  const trimmed = cell.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

// NOTE: Whether a date's Text column shows a time of day; null when the column is absent or empty.
const textHasTime = (text: string | undefined) =>
  text?.trim() ? /\d{1,2}:\d{2}/.test(text) : null;

function checklistsOf(cell: string): ClickUpChecklist[] | string | null {
  if (!cell.trim()) return null;
  const parsed = json(cell);
  // NOTE: An item's id is the one the cell gives it, or else its path in the cell, so a nested item
  // never shares its parent's id and a `parent` field still names the item it points to.
  const ref = (v: unknown) =>
    (typeof v === "string" && v.trim()) || typeof v === "number"
      ? `id:${v}`
      : null;
  const item = (
    value: unknown,
    i: number,
    path = "i",
  ): ClickUpChecklistItem | null => {
    if (typeof value === "string") return { id: `${path}${i}`, name: value };
    const v = known(value, CHECKLIST_ITEM_KEYS) as {
      id?: unknown;
      parent?: unknown;
      name?: unknown;
      resolved?: unknown;
      children?: unknown;
    } | null;
    if (!v || typeof v.name !== "string") return null;
    // NOTE: A completion that is not a boolean is not guessed at; the cell stays text.
    if (
      v.resolved !== undefined &&
      v.resolved !== null &&
      typeof v.resolved !== "boolean"
    )
      return null;
    const id = ref(v.id) ?? `${path}${i}`;
    const parent =
      v.parent === undefined || v.parent === null || v.parent === ""
        ? undefined
        : ref(v.parent);
    if (parent === null) return null;
    const children =
      v.children === undefined || v.children === null
        ? []
        : Array.isArray(v.children)
          ? whole(v.children.map((c, j) => item(c, j, `${id}.`)))
          : null;
    return children
      ? {
          id,
          name: v.name,
          resolved: v.resolved === true,
          ...(parent ? { parent } : {}),
          children,
        }
      : null;
  };
  // NOTE: A hierarchy the cell spells with ids is read only when it holds together: every id once and
  // every `parent` naming an item of the same checklist. Otherwise the cell stays text.
  const items = (values: unknown): ClickUpChecklistItem[] | null => {
    const read = Array.isArray(values)
      ? whole(values.map((v, i) => item(v, i)))
      : null;
    if (!read) return null;
    const all: ClickUpChecklistItem[] = [];
    const walk = (list: ClickUpChecklistItem[]) => {
      for (const it of list) {
        all.push(it);
        walk(it.children ?? []);
      }
    };
    walk(read);
    const ids = new Set(all.map((it) => it.id));
    if (ids.size !== all.length) return null;
    return all.every((it) => !it.parent || ids.has(it.parent)) ? read : null;
  };
  const list = (
    name: unknown,
    values: unknown,
    n: number,
  ): ClickUpChecklist | null => {
    const read = items(values);
    return typeof name === "string" && read
      ? { id: `c${n}`, name, items: read }
      : null;
  };
  const lists = Array.isArray(parsed)
    ? whole(
        parsed.map((entry, n) => {
          const e = known(entry, CHECKLIST_KEYS) as {
            name?: unknown;
            items?: unknown;
          } | null;
          return e ? list(e.name, e.items, n) : null;
        }),
      )
    : parsed && typeof parsed === "object"
      ? whole(
          Object.entries(parsed as Record<string, unknown>).map(
            ([name, values], n) => list(name, values, n),
          ),
        )
      : null;
  // NOTE: A cell that parses to an empty collection (`[]`, `{}`) holds no checklist; one that does
  // not parse whole is kept as the text it was.
  if (lists) return lists.length ? lists : null;
  return cell;
}

// NOTE: The keys each entry of a structured cell is read by, plus the ones that carry nothing the
// model keeps (ids, order, creation dates). An entry with any other key holding a value is not read,
// so its cell comes over whole as text instead of losing that value.
const CHECKLIST_ITEM_KEYS = new Set([
  "name",
  "resolved",
  "children",
  "id",
  "orderindex",
  "parent",
  "date_created",
]);
const CHECKLIST_KEYS = new Set([
  "name",
  "items",
  "id",
  "orderindex",
  "task_id",
  "resolved",
  "unresolved",
  "creator",
  "date_created",
]);
const COMMENT_KEYS = new Set([
  "text",
  "comment",
  "comment_text",
  "by",
  "user",
  "author",
  "username",
  "date",
  "id",
]);
const ATTACHMENT_KEYS = new Set(["title", "url", "id"]);

function known(value: unknown, keys: Set<string>): object | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  for (const [key, held] of Object.entries(value))
    if (!keys.has(key) && held !== null && held !== undefined && held !== "")
      return null;
  return value;
}

// NOTE: All or nothing: a structured cell is read only when every entry of it is, and otherwise
// comes over whole as the text it was, so no entry of an undocumented shape is lost in silence.
function whole<T>(entries: (T | null)[]): T[] | null {
  return entries.every((e): e is T => e !== null) ? entries : null;
}

interface CsvComment {
  text: string;
  author: string | null;
  date: string | null;
}

// NOTE: The help center does not document the Comments cell, so it is read in the two shapes it can
// take: a JSON array of comments (with `text` or `comment`, and `by`/`user`/`author` and `date` when
// they are there), or plain text, which comes over as one comment.
function commentsOf(cell: string): CsvComment[] {
  if (!cell.trim()) return [];
  const parsed = json(cell);
  const comment = (entry: unknown): CsvComment | null => {
    if (typeof entry === "string")
      return entry.trim() ? { text: entry, author: null, date: null } : null;
    const e = known(entry, COMMENT_KEYS) as Record<string, unknown> | null;
    if (!e) return null;
    const texts = [
      ...new Set(
        [e.text, e.comment, e.comment_text].filter(
          (v): v is string => typeof v === "string" && v.trim() !== "",
        ),
      ),
    ];
    // NOTE: Two different texts in one entry cannot both be its body, so the cell is kept whole.
    if (texts.length !== 1) return null;
    const text = texts[0] as string;
    const person = (v: unknown) =>
      typeof v === "string"
        ? v
        : v && typeof v === "object"
          ? ((v as { username?: unknown; email?: unknown }).username ??
            (v as { email?: unknown }).email)
          : undefined;
    const author = [e.by, e.user, e.author, e.username]
      .map(person)
      .find((v) => typeof v === "string") as string | undefined;
    const date =
      typeof e.date === "string" || typeof e.date === "number"
        ? String(e.date)
        : null;
    return { text, author: author?.trim() || null, date };
  };
  const comments = Array.isArray(parsed) ? whole(parsed.map(comment)) : null;
  if (comments) return comments;
  return [{ text: cell, author: null, date: null }];
}

// NOTE: The help center shows the cell as a JSON array of `{title, url}`; an array of URLs, or one URL
// as plain text, are read too. `unread` is a nonempty cell not read whole by one of those shapes,
// which the caller keeps and reports instead of dropping.
function attachmentsOf(cell: string): {
  files: { title: string; url: string }[];
  unread: boolean;
} {
  const text = cell.trim();
  if (!text) return { files: [], unread: false };
  const http = (value: unknown): value is string =>
    typeof value === "string" && /^https?:\/\/\S+$/i.test(value.trim());
  const fileOf = (url: string, title?: unknown) => ({
    url: url.trim(),
    title:
      typeof title === "string" && title.trim()
        ? title.trim()
        : fileName(url.trim()) || "arquivo",
  });
  const parsed = json(text);
  if (Array.isArray(parsed)) {
    const files = whole(
      parsed.map((entry) => {
        if (http(entry)) return fileOf(entry);
        const e = known(entry, ATTACHMENT_KEYS) as {
          title?: unknown;
          url?: unknown;
        } | null;
        return e && http(e.url) ? fileOf(e.url, e.title) : null;
      }),
    );
    return files ? { files, unread: false } : { files: [], unread: true };
  }
  // NOTE: Plain text is read only as one whole URL: a comma is a valid character of an address, so a
  // cell is never split on one.
  return http(text)
    ? { files: [fileOf(text)], unread: false }
    : { files: [], unread: true };
}

// NOTE: The last path segment of a URL, decoded when it decodes; a stray `%` keeps it as written.
function fileName(url: string): string {
  const segment = url.split(/[?#]/)[0]?.split("/").pop() ?? "";
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// NOTE: A comment's date as the CSV may write it: Unix milliseconds, an ISO instant with its offset,
// or a wall-clock date and time with no zone, which is read in the run's zone, never the host's, so
// the same file gives the same instants on any machine. Anything else is the fallback.
function dateOf(
  value: string | null,
  fallback: string | null,
  zone: string,
): string | null {
  const text = value?.trim() ?? "";
  if (!text) return fallback;
  if (/^\d+$/.test(text)) return msToIso(text);
  try {
    if (/(?:z|[+-]\d{2}:?\d{2})$/i.test(text))
      return Temporal.Instant.from(text).toString();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return noonIn(text, zone);
    return Temporal.PlainDateTime.from(text.replace(" ", "T"))
      .toZonedDateTime(zone)
      .toInstant()
      .toString();
  } catch {
    return fallback;
  }
}

// NOTE: The CSV does not give a List's status order, so one is made that does not depend on the
// order of the rows: open first, then in progress, then done, each by name. The same statuses are
// then the same workflow, with the same id, whichever row came first.
const CATEGORY_RANK: Record<string, number> = {
  BACKLOG: 0,
  TODO: 1,
  IN_PROGRESS: 2,
  DONE: 3,
  CANCELED: 4,
};
function csvStatusOrder(statuses: string[]): string[] {
  const rank = (status: string) =>
    CATEGORY_RANK[clickUpCategory({ status })] ?? 9;
  return [...statuses].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.toLowerCase() < b.toLowerCase()
        ? -1
        : a.toLowerCase() > b.toLowerCase()
          ? 1
          : 0),
  );
}

export function parseClickUpCsv(
  input: Uint8Array | string,
  options: ClickUpParseOptions,
): NeutralModel {
  const text =
    typeof input === "string" ? input : new TextDecoder("utf-8").decode(input);
  const rows = readCsv(text);
  const [header, ...records] = rows;
  if (!header) throw new ClickUpCsvError("the file is empty");
  const keys = header.map(headerKey);
  const index = {} as Record<Column, number>;
  for (const [column, names] of Object.entries(COLUMNS) as [
    Column,
    readonly string[],
  ][]) {
    index[column] = keys.findIndex((k) => names.includes(k));
  }
  for (const required of ["id", "name"] as const)
    if (index[required] < 0)
      throw new ClickUpCsvError(
        `not a ClickUp task export: the column "${required === "id" ? "Task ID" : "Task Name"}" is missing`,
      );
  const known = new Set(Object.values(index).filter((i) => i >= 0));
  const extraColumns = keys.flatMap((k, i) =>
    known.has(i) || IGNORED.has(k) || !k ? [] : [i],
  );

  const b = new ClickUpModelBuilder("ClickUp: arquivo CSV");
  const cell = (row: string[], column: Column) => {
    const at = index[column];
    return at >= 0 ? (row[at] ?? "").trim() : "";
  };
  // NOTE: A free-text cell as written: its first line's indentation is part of the text, and the
  // markdown conversion keeps it.
  const textCell = (row: string[], column: Column) => {
    const at = index[column];
    return at >= 0 ? (row[at] ?? "") : "";
  };

  // NOTE: The project tree from the names: a Space, its Folder (the path as one project), its List.
  // "hidden" is how the export names the Folder of a List that sits under its Space. Each id is the
  // path as a JSON tuple, so a `/` inside a name never makes two paths one.
  const placeOf = (row: string[]) => {
    const space = cell(row, "space") || "ClickUp";
    const folderCell = cell(row, "folder");
    const folder =
      folderCell && folderCell.toLowerCase() !== "hidden" ? folderCell : "";
    const list = cell(row, "list") || "Lista";
    return {
      space,
      folder,
      list,
      spaceRef: `space:${JSON.stringify([space])}`,
      folderRef: folder ? `folder:${JSON.stringify([space, folder])}` : null,
      listRef: `list:${JSON.stringify([space, folder, list])}`,
    };
  };
  const listStatuses = new Map<string, string[]>();
  const projectOf = new Map<string, string>();
  const parentOfProject = new Map<string, string | null>();
  for (const row of records) {
    const place = placeOf(row);
    if (!parentOfProject.has(place.spaceRef)) {
      parentOfProject.set(place.spaceRef, null);
      projectOf.set(place.spaceRef, place.space);
    }
    if (place.folderRef && !parentOfProject.has(place.folderRef)) {
      parentOfProject.set(place.folderRef, place.spaceRef);
      projectOf.set(place.folderRef, place.folder);
    }
    if (!parentOfProject.has(place.listRef)) {
      parentOfProject.set(place.listRef, place.folderRef ?? place.spaceRef);
      projectOf.set(place.listRef, place.list);
      listStatuses.set(place.listRef, []);
    }
    const statuses = listStatuses.get(place.listRef) ?? [];
    const status = cell(row, "status");
    if (
      status &&
      !statuses.some((s) => s.toLowerCase() === status.toLowerCase())
    )
      statuses.push(status);
  }
  const statusesOfList = new Map<string, Map<string, string>>();
  const minimal = b.workflow([], "ClickUp");
  for (const [sourceId, parent] of parentOfProject) {
    const entry = listStatuses.get(sourceId);
    const workflow = entry
      ? b.workflow(
          csvStatusOrder(entry).map((status, i) => ({ status, orderindex: i })),
          projectOf.get(sourceId) ?? "ClickUp",
        )
      : minimal;
    if (entry) statusesOfList.set(sourceId, workflow.byName);
    b.model.projects.push({
      sourceId,
      parentSourceId: parent,
      title: projectOf.get(sourceId) ?? "ClickUp",
      description: null,
      color: null,
      workflowSourceId: workflow.sourceId,
      isPrivate: false,
      memberSourceIds: [],
      archived: false,
    });
  }
  if (records.some((r) => cell(r, "status")))
    b.loss(
      "status_types_unknown",
      "file",
      "the CSV carries no status type, so each status's category was guessed from its name; check them in the mapping",
    );

  const candidates: NeutralLink[] = [];
  const seen = new Set<string>();
  let anyAssignee = false;
  let anyComment = false;
  for (const row of records) {
    const id = cell(row, "id");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ref = `task:${id}`;
    const { listRef } = placeOf(row);
    const byName = statusesOfList.get(listRef);
    const statusSourceId =
      byName?.get(cell(row, "status").toLowerCase()) ??
      b.defaultStatus(
        b.model.projects.find((p) => p.sourceId === listRef)
          ?.workflowSourceId ?? "",
      );
    const category = b.categoryOf(statusSourceId);
    const { title, lead } = titleAndLead(cell(row, "name"));

    const checklists = checklistsOf(cell(row, "checklists"));
    const customFields: NeutralCustomField[] = [];
    for (const at of extraColumns) {
      const value = (row[at] ?? "").trim();
      if (value) customFields.push({ name: (header[at] ?? "").trim(), value });
    }
    const estimate = clickUpDuration(cell(row, "estimate"));
    if (estimate)
      customFields.push({ name: "Estimativa de tempo", value: estimate });
    const spent = clickUpDuration(cell(row, "spent"));
    if (spent) customFields.push({ name: "Tempo gasto", value: spent });
    // NOTE: A cell this does not read (a date or a duration that is not a number, a priority that is not
    // one of the four, attachments in no known shape) is kept as a field, with its column's name,
    // and named as a loss, so nothing in the file disappears in silence.
    const keepUnread = (column: Column, kind: string, readable: boolean) => {
      const value = cell(row, column);
      if (!value || readable) return;
      customFields.push({ name: (header[index[column]] ?? "").trim(), value });
      b.loss(
        kind,
        ref,
        `"${value}" in ${header[index[column]]} was not read; it comes over as a field`,
      );
    };
    const number = (column: Column) => /^\d+$/.test(cell(row, column));
    const date = (column: Column) =>
      number(column) && msToIso(cell(row, column)) !== null;
    keepUnread("estimate", "value_unread", number("estimate"));
    keepUnread("spent", "value_unread", number("spent"));
    keepUnread("due", "date_unread", date("due"));
    keepUnread("start", "date_unread", date("start"));
    keepUnread("created", "date_unread", date("created"));
    keepUnread(
      "priority",
      "priority_unread",
      clickUpPriority(cell(row, "priority")) > 0 ||
        /^(none|no priority|sem prioridade)$/i.test(cell(row, "priority")),
    );
    const attachments = attachmentsOf(cell(row, "attachments"));
    keepUnread("attachments", "attachments_unread", !attachments.unread);

    const dates = normalizeTaskDates(
      clickUpDate(
        cell(row, "start"),
        textHasTime(cell(row, "startText")),
        options.zone,
      ),
      clickUpDate(
        cell(row, "due"),
        textHasTime(cell(row, "dueText")),
        options.zone,
      ),
      options.zone,
      ref,
    );
    if (dates.loss) b.model.losses.push(dates.loss);
    const assignees = listCell(cell(row, "assignees")).map((name) =>
      b.namedPerson(name),
    );
    if (assignees.length) anyAssignee = true;
    const createdAt = msToIso(cell(row, "created") || null);

    b.model.tasks.push({
      sourceId: id,
      projectSourceId: listRef,
      statusSourceId,
      title,
      description: join([
        lead,
        plainTextMarkdown(textCell(row, "content")),
        typeof checklists === "string"
          ? `### Checklists\n\n${plainTextMarkdown(checklists) ?? ""}`
          : checklistMarkdown(checklists ?? []),
        fieldTable(customFields),
      ]),
      authorSourceId: null,
      importedAuthor: null,
      priority: clickUpPriority(cell(row, "priority")),
      startAt: dates.startAt,
      dueAt: dates.dueAt,
      allDay: dates.allDay,
      timezone: options.zone,
      doneAt: category === "DONE" ? createdAt : null,
      assigneeSourceIds: assignees,
      labelSourceIds: listCell(cell(row, "tags")).flatMap((tag) => {
        const label = b.label(tag, null);
        return label ? [label] : [];
      }),
      watcherSourceIds: [],
      recurrence: null,
      customFields,
      createdAt,
    });
    if (category === "DONE")
      b.loss(
        "done_date_unknown",
        ref,
        "the CSV does not say when the task was done; its creation date stands in",
      );

    const parent = cell(row, "parent");
    if (parent)
      candidates.push({
        fromType: "task",
        fromSourceId: id,
        toType: "task",
        toSourceId: parent,
        kind: "SUBTASK_OF",
      });

    // NOTE: A CSV attachment or comment has no id of its own, so it is named by what it holds, not
    // by its place in the cell: a comment added since the last export does not renumber the others.
    const attachmentId = contentIds();
    for (const attachment of attachments.files) {
      const sourceId = `${id}:attachment:${attachmentId(attachment.url)}`;
      b.model.attachments.push({
        sourceId,
        taskSourceId: id,
        commentSourceId: null,
        fileName: attachment.title,
        contentType: null,
        size: null,
        sha256: null,
        bytes: { kind: "link", url: attachment.url },
        uploaderSourceId: null,
        createdAt: null,
      });
      b.loss(
        "attachment_needs_api",
        `attachment:${sourceId}`,
        `"${attachment.title}" is only a link in the CSV; its file comes through the API`,
      );
    }

    const commentId = contentIds();
    for (const comment of commentsOf(textCell(row, "comments"))) {
      anyComment = true;
      b.model.comments.push({
        sourceId: `${id}:comment:${commentId(JSON.stringify([comment.author, comment.date, comment.text]))}`,
        entityType: "task",
        entitySourceId: id,
        parentSourceId: null,
        authorSourceId: null,
        importedAuthor: comment.author
          ? { name: comment.author, email: null, source: CLICKUP_SOURCE }
          : null,
        body: plainTextMarkdown(comment.text) ?? "",
        reactions: [],
        createdAt:
          dateOf(comment.date, createdAt, options.zone) ??
          new Date(0).toISOString(),
        editedAt: null,
        deletedAt: null,
      });
    }
    if (Number(cell(row, "assignedComments")) > 0)
      b.loss(
        "comment_assignment",
        ref,
        "assigned comments come over as plain comments",
      );
  }
  const imported = new Set(b.model.tasks.map((t) => t.sourceId));
  for (const link of candidates)
    if (!imported.has(link.toSourceId))
      b.loss(
        "parent_not_imported",
        `task:${link.fromSourceId}`,
        "a subtask whose parent is not in the file",
      );
  b.links(candidates);

  if (anyAssignee)
    b.loss(
      "people_without_email",
      "file",
      "the CSV names assignees without their e-mail, so none is matched automatically; map each one by hand",
    );
  if (anyComment)
    b.loss(
      "comments_as_text",
      "file",
      "the CSV carries comments as text only: no author account, replies or formatting",
    );
  b.loss(
    "csv_relations",
    "file",
    "the CSV carries no dependencies, linked tasks, watchers or uploaded files; import through the API to bring them",
  );
  b.loss(
    "not_read",
    "file",
    "Docs, Whiteboards, chat, time entries as entries and guests' permissions do not come over",
  );
  b.recurrence("file");
  return b.model;
}
