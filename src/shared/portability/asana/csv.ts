// NOTE: An Asana project CSV into the neutral model (docs/portability.md 6.3), the alternative to the
// API. Columns are found by their header, never by position. Asana's help page names the export's
// fields ("Task ID", "Creation Date", "Completion Date", "Last Modified Date", "Name", "Assignee",
// "Due Date", "Tags", "Notes", "Project Name", "Parent Task"); the files Asana writes spell some of
// them otherwise ("Created At", "Completed At", "Projects", "Section/Column", "Assignee Email",
// "Start Date", "Blocked By (Dependencies)", "Blocking (Dependencies)"), so each column is known by
// every spelling, compared without case. Any other column is a custom field. The CSV carries no
// comments, no attachments and no followers, and its assignee is a name with, at most, an e-mail.

import { readCsv } from "@/shared/portability/clickup/csv";
import { plainTextMarkdown } from "@/shared/portability/clickup/markdown";
import { contentIds } from "@/shared/portability/clickup/model";
import {
  type NeutralCustomField,
  type NeutralLink,
  type NeutralModel,
  noonIn,
  normalizeTaskDates,
  type SourceDate,
} from "@/shared/portability/neutral";
import {
  AsanaModelBuilder,
  type AsanaParseOptions,
  asanaPriority,
  fieldTable,
  isPriorityField,
  join,
  titleAndLead,
} from "./model";

export class AsanaCsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AsanaCsvError";
  }
}

const COLUMNS = {
  id: ["task id"],
  created: ["created at", "creation date"],
  completed: ["completed at", "completion date"],
  name: ["name", "task name"],
  section: ["section/column", "section"],
  assignee: ["assignee"],
  assigneeEmail: ["assignee email"],
  start: ["start date"],
  due: ["due date"],
  tags: ["tags"],
  notes: ["notes"],
  projects: ["projects", "project name", "project"],
  parent: ["parent task", "parent"],
  blockedBy: ["blocked by (dependencies)", "blocked by"],
  blocking: ["blocking (dependencies)", "blocking"],
} as const;

type Column = keyof typeof COLUMNS;

// NOTE: Columns the export writes that say nothing a task here holds.
const IGNORED = new Set(["last modified", "last modified date"]);

export interface AsanaCsvOptions extends AsanaParseOptions {
  // NOTE: The project's name as the person sees it; the CSV names its project only in the Projects
  // column, which a task in several projects fills with all of them.
  projectName?: string;
}

const split = (cell: string) =>
  cell
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

// NOTE: A date as the export writes it: a calendar day `YYYY-MM-DD` is a whole day, anything with a time
// is an instant; a value in neither shape is kept as a field.
function csvDate(value: string): SourceDate | null | "unread" {
  const text = value.trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    // NOTE: A day the calendar does not have (2026-02-30) is unread, not an error of the whole file.
    try {
      Temporal.PlainDate.from(text);
    } catch {
      return "unread";
    }
    return { kind: "day", date: text };
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(text) && Number.isFinite(Date.parse(text)))
    return { kind: "instant", at: new Date(text).toISOString() };
  return "unread";
}

export function parseAsanaCsv(
  input: string | Uint8Array,
  options: AsanaCsvOptions,
): NeutralModel {
  const text =
    typeof input === "string" ? input : new TextDecoder().decode(input);
  let rows: string[][];
  try {
    rows = readCsv(text).filter((r) => r.some((c) => c.trim()));
  } catch (error) {
    throw new AsanaCsvError((error as Error).message);
  }
  const [header, ...body] = rows;
  if (!header) throw new AsanaCsvError("the file is empty");
  const keys = header.map((h) => h.trim().toLowerCase());
  const index = Object.fromEntries(
    (Object.keys(COLUMNS) as Column[]).map((column) => [
      column,
      keys.findIndex((k) => (COLUMNS[column] as readonly string[]).includes(k)),
    ]),
  ) as Record<Column, number>;
  if (index.name < 0)
    throw new AsanaCsvError(
      'not an Asana project export: the column "Name" is missing',
    );
  const known = new Set(Object.values(index).filter((i) => i >= 0));
  const extra = keys.flatMap((k, i) =>
    known.has(i) || IGNORED.has(k) || !k ? [] : [i],
  );
  const cell = (row: string[], column: Column) => {
    const at = index[column];
    return at >= 0 ? (row[at] ?? "").trim() : "";
  };

  // NOTE: Without a section column, an older export writes each section as a row of its own, its
  // name ending in a colon and nothing else filled; the rows under it are its tasks.
  const sectionRow = (row: string[]) =>
    index.section < 0 &&
    cell(row, "name").endsWith(":") &&
    row.every(
      (value, i) => i === index.name || i === index.id || !value.trim(),
    );

  // NOTE: The first row that names a project: a section row or a subtask before it names none.
  const firstProjects = split(
    cell(body.find((row) => cell(row, "projects")) ?? [], "projects"),
  );
  const projectName =
    options.projectName?.trim() || firstProjects[0] || "Projeto do CSV";
  const b = new AsanaModelBuilder(
    `Asana: arquivo CSV do projeto ${projectName}`,
  );
  const projectSourceId = `csv-project:${projectName}`;

  // NOTE: A row as its project and its filled cells by column, sorted, so the same task in a file with
  // its columns in another order or spelling hashes the same. The last-modified columns are left out.
  const columnOf = new Map<number, string>(
    Object.entries(index).flatMap(([column, at]) =>
      at >= 0 ? [[at, column] as const] : [],
    ),
  );
  const canonical = (row: string[]) =>
    JSON.stringify([
      projectName,
      keys
        .flatMap((k, i) => {
          const value = (row[i] ?? "").trim();
          return !value || IGNORED.has(k)
            ? []
            : [[columnOf.get(i) ?? `field:${k}`, value] as const];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ]);

  const sections: string[] = [];
  const seenSections = new Set<string>();
  const addSection = (name: string) => {
    if (seenSections.has(name)) return;
    seenSections.add(name);
    sections.push(name);
  };
  let current: string | null = null;
  const tasks: { row: string[]; section: string | null; id: string }[] = [];
  const ids = new Set<string>();
  const rowId = contentIds();
  body.forEach((row, n) => {
    if (sectionRow(row)) {
      current = cell(row, "name").slice(0, -1).trim();
      if (current) addSection(current);
      return;
    }
    const section = index.section >= 0 ? cell(row, "section") || null : current;
    if (section) addSection(section);
    // NOTE: A row with no Task ID is named by its project and what it holds, never by its place
    // alone: `row:1` of one project would otherwise be the first row of every other project's file,
    // and create-or-skip would take it as already imported. The same row reads the same id again.
    let id = cell(row, "id") || `row:${rowId(canonical(row))}`;
    if (ids.has(id)) id = `${id}#${n + 1}`;
    ids.add(id);
    tasks.push({ row, section, id });
  });

  const workflow = b.workflow(
    projectSourceId,
    projectName,
    sections.map((name) => ({ sourceId: `section:${name}`, name })),
  );
  b.model.projects.push({
    sourceId: projectSourceId,
    parentSourceId: null,
    title: projectName,
    description: null,
    color: null,
    workflowSourceId: workflow.sourceId,
    // NOTE: The CSV does not say who could see the project, so it comes over private.
    isPrivate: true,
    memberSourceIds: [],
    archived: false,
  });
  b.loss(
    "privacy_unknown",
    projectSourceId,
    "O CSV não diz quem via o projeto no Asana: ele chega privado. Abra o acesso depois da importação.",
  );

  const byName = new Map<string, string[]>();
  for (const t of tasks) {
    const name = cell(t.row, "name");
    const same = byName.get(name);
    if (same) same.push(t.id);
    else byName.set(name, [t.id]);
  }
  // NOTE: The CSV names a parent and a dependency by the task's name or its id; a name that two rows
  // share points at neither.
  const resolve = (ref: string): string | null => {
    if (ids.has(ref)) return ref;
    const named = byName.get(ref);
    return named?.length === 1 ? (named[0] ?? null) : null;
  };

  const candidates: NeutralLink[] = [];
  for (const { row, section, id } of tasks) {
    const ref = `task:${id}`;
    const name = cell(row, "name");
    const { title, lead } = titleAndLead(name);
    const fields: NeutralCustomField[] = [];
    let priority = 0;
    for (const at of extra) {
      const value = (row[at] ?? "").trim();
      const column = (header[at] ?? "").trim();
      if (!value) continue;
      const mapped = isPriorityField(column) ? asanaPriority(value) : null;
      if (mapped !== null) priority = mapped;
      else fields.push({ name: column, value });
    }
    const keep = (column: Column, label: string, value: string) => {
      fields.push({ name: label, value });
      b.loss(
        "date_unread",
        ref,
        `the ${column} "${value}" is in no shape the importer reads; it is kept as a field`,
      );
    };
    const start = csvDate(cell(row, "start"));
    const due = csvDate(cell(row, "due"));
    if (start === "unread") keep("start", "Início", cell(row, "start"));
    if (due === "unread") keep("due", "Prazo", cell(row, "due"));
    const dates = normalizeTaskDates(
      start === "unread" ? null : start,
      due === "unread" ? null : due,
      options.zone,
      ref,
    );
    if (dates.loss) b.model.losses.push(dates.loss);

    const completed = csvDate(cell(row, "completed"));
    if (completed === "unread")
      keep("completed", "Concluída em", cell(row, "completed"));
    const done = cell(row, "completed") !== "";
    const doneAt =
      completed && completed !== "unread"
        ? completed.kind === "day"
          ? noonIn(completed.date, options.zone)
          : completed.at
        : null;
    const created = csvDate(cell(row, "created"));
    if (created === "unread")
      keep("created", "Criada em", cell(row, "created"));

    const assigneeName = cell(row, "assignee");
    const assignee = b.namedPerson(assigneeName, cell(row, "assigneeEmail"));

    for (const other of split(cell(row, "projects")))
      if (other !== projectName)
        b.loss(
          "other_project",
          ref,
          `"${name}" is also in the project "${other}", which this file does not import`,
        );

    const parent = cell(row, "parent");
    if (parent) {
      const target = resolve(parent);
      if (target)
        candidates.push({
          fromType: "task",
          fromSourceId: id,
          toType: "task",
          toSourceId: target,
          kind: "SUBTASK_OF",
        });
      else
        b.loss(
          "parent_not_imported",
          ref,
          `the parent "${parent}" is not one task of this file`,
        );
    }
    const dependency = (cellValue: string, blocking: boolean) => {
      for (const other of split(cellValue)) {
        const target = resolve(other);
        if (!target) {
          b.loss(
            "link_not_imported",
            ref,
            `a dependency with "${other}", which is not one task of this file`,
          );
          continue;
        }
        candidates.push({
          fromType: "task",
          fromSourceId: blocking ? id : target,
          toType: "task",
          toSourceId: blocking ? target : id,
          kind: "BLOCKS",
        });
      }
    };
    dependency(cell(row, "blockedBy"), false);
    dependency(cell(row, "blocking"), true);

    b.model.tasks.push({
      sourceId: id,
      projectSourceId,
      statusSourceId: done
        ? workflow.done
        : ((section && workflow.bySection.get(`section:${section}`)) ??
          workflow.first),
      title,
      description: join([
        lead,
        plainTextMarkdown(index.notes >= 0 ? (row[index.notes] ?? "") : ""),
        fieldTable(fields),
      ]),
      authorSourceId: null,
      importedAuthor: null,
      priority,
      startAt: dates.startAt,
      dueAt: dates.dueAt,
      allDay: dates.allDay,
      timezone: options.zone,
      doneAt: done ? (doneAt ?? null) : null,
      assigneeSourceIds: assignee ? [assignee] : [],
      labelSourceIds: [
        ...new Set(
          split(cell(row, "tags")).flatMap((tag) => {
            const label = b.label(tag, null);
            return label ? [label] : [];
          }),
        ),
      ],
      watcherSourceIds: [],
      recurrence: null,
      customFields: fields,
      createdAt:
        created && created !== "unread"
          ? created.kind === "day"
            ? noonIn(created.date, options.zone)
            : created.at
          : null,
    });
  }

  b.links(candidates);
  const fileRef = `csv:${projectName}`;
  if (b.model.people.some((p) => !p.email))
    b.loss(
      "people_without_email",
      fileRef,
      "the CSV names some assignees without an e-mail; they are matched by hand",
    );
  b.loss(
    "csv_without_comments",
    fileRef,
    "the project CSV carries no comments, attachments or followers; read through the API to bring them",
  );
  b.loss(
    "not_read",
    fileRef,
    "Asana's activity, portfolios, goals, forms and status updates are not in the CSV",
  );
  b.recurrence(fileRef);
  return b.model;
}
