// Synthetic ClickUp workspaces for the parser's tests (docs/portability.md 6.5): invented from the
// shapes ClickUp documents in its API reference and help center, never from a real export.
// `clickUpWorkspace()` is what the API reader returns, holding one of every row of the table in
// section 6.2, each loss included; `clickUpCsv()` is the task export with the same coverage for
// what the CSV carries; `CLICKUP_ZONE` is the run's zone the tests read them in.

import type { ClickUpWorkspaceRead } from "@/shared/portability/clickup/reader";
import type {
  ClickUpComment,
  ClickUpStatus,
  ClickUpTask,
  ClickUpUser,
} from "@/shared/portability/clickup/types";

export const CLICKUP_ZONE = "America/Sao_Paulo";

export const USERS = {
  ana: {
    id: 11,
    username: "Ana Exemplo",
    email: "ana@example.com",
    profilePicture:
      "https://attachments.clickup.com/profilePictures/11_ana.jpg",
  },
  bruno: { id: 12, username: "Bruno Exemplo", email: "bruno@example.com" },
  // NOTE: Not a member of the workspace any more; known only from a comment she wrote.
  carla: { id: 13, username: "Carla Exemplo", email: "carla@example.com" },
} satisfies Record<string, ClickUpUser>;

export const CU = {
  team: "9001",
  space: "801",
  folder: "701",
  hiddenFolder: "702",
  listSprint: "601",
  listIdeas: "602",
  full: "t-full",
  waits: "t-waits",
  sub: "t-sub",
  subSub: "t-subsub",
  done: "t-done",
  plain: "t-plain",
  long: "t-long",
  comment1: "c-1",
  reply1: "r-1",
  comment2: "c-2",
  attachment: "a-1.txt",
};

const SPACE_STATUSES: ClickUpStatus[] = [
  { status: "to do", type: "open", orderindex: 0, color: "#d3d3d3" },
  { status: "in progress", type: "custom", orderindex: 1, color: "#4194f6" },
  { status: "complete", type: "closed", orderindex: 2, color: "#6bc950" },
];

const IDEAS_STATUSES: ClickUpStatus[] = [
  { status: "backlog", type: "open", orderindex: 0, color: "#aaaaaa" },
  { status: "review", type: "custom", orderindex: 1, color: "#ffcc00" },
  { status: "done", type: "done", orderindex: 2, color: "#00aa00" },
  { status: "closed", type: "closed", orderindex: 3, color: "#008800" },
];

// NOTE: Instants in the run's zone (UTC-3): 04:00 there is 07:00Z, ClickUp's default for a date
// set without a time.
export const MS = {
  created: Date.parse("2026-01-05T12:00:00Z"),
  start: Date.parse("2026-02-02T13:30:00Z"),
  due: Date.parse("2026-02-10T18:45:00Z"),
  dayAt4: Date.parse("2026-02-12T07:00:00Z"),
  done: Date.parse("2026-02-11T15:00:00Z"),
  comment: Date.parse("2026-01-20T10:00:00Z"),
};

const task = (over: Partial<ClickUpTask> & { id: string }): ClickUpTask => ({
  name: `Tarefa ${over.id}`,
  status: SPACE_STATUSES[0] as ClickUpStatus,
  date_created: String(MS.created),
  date_updated: String(MS.created),
  date_closed: null,
  date_done: null,
  archived: false,
  creator: USERS.ana,
  assignees: [],
  group_assignees: [],
  watchers: [],
  checklists: [],
  tags: [],
  parent: null,
  priority: null,
  due_date: null,
  start_date: null,
  points: null,
  time_estimate: null,
  time_spent: 0,
  custom_fields: [],
  dependencies: [],
  linked_tasks: [],
  attachments: [],
  list: { id: CU.listSprint, name: "Sprint" },
  ...over,
});

export function clickUpTasks(): ClickUpTask[] {
  const dependency = {
    task_id: CU.waits,
    depends_on: CU.full,
    type: 1,
  };
  return [
    task({
      id: CU.full,
      name: "Tarefa com tudo",
      markdown_description: "Descrição em **markdown**.\n\n- item",
      text_content: "Descrição em markdown.",
      status: SPACE_STATUSES[1] as ClickUpStatus,
      priority: { id: "1", priority: "urgent" },
      start_date: String(MS.start),
      start_date_time: true,
      due_date: String(MS.due),
      due_date_time: true,
      assignees: [USERS.ana],
      watchers: [USERS.bruno],
      group_assignees: [{ id: "g-1", name: "Time de design" }],
      tags: [
        { name: "bug", tag_fg: "#ffffff", tag_bg: "#E50000" },
        { name: "front", tag_fg: "#ffffff", tag_bg: "not-a-colour" },
      ],
      checklists: [
        {
          id: "cl-1",
          name: "Lançamento",
          orderindex: 0,
          items: [
            {
              id: "ci-1",
              name: "Revisar *texto*",
              orderindex: 0,
              resolved: true,
              children: [
                {
                  id: "ci-2",
                  name: "Ortografia",
                  orderindex: 0,
                  resolved: false,
                  parent: "ci-1",
                },
              ],
            },
            {
              id: "ci-3",
              name: "Publicar",
              orderindex: 1,
              resolved: false,
              assignee: USERS.bruno,
            },
          ],
        },
      ],
      custom_fields: [
        {
          id: "f-1",
          name: "Cliente",
          type: "short_text",
          value: "Loja | Exemplo",
        },
        {
          id: "f-2",
          name: "Etapa",
          type: "drop_down",
          type_config: {
            options: [
              { id: "o-1", name: "Ideia", orderindex: 0 },
              { id: "o-2", name: "Execução", orderindex: 1 },
            ],
          },
          value: 1,
        },
        { id: "f-3", name: "Aprovado", type: "checkbox", value: "true" },
        {
          id: "f-4",
          name: "Canais",
          type: "labels",
          type_config: {
            options: [
              { id: "l-1", label: "E-mail" },
              { id: "l-2", label: "Site" },
            ],
          },
          value: ["l-1", "l-2"],
        },
        { id: "f-5", name: "Revisor", type: "users", value: [USERS.bruno] },
        { id: "f-6", name: "Vazio", type: "short_text", value: null },
      ],
      time_estimate: "9000000",
      time_spent: 3_600_000,
      points: 3,
      dependencies: [dependency],
      linked_tasks: [{ task_id: CU.full, link_id: CU.plain }],
      attachments: [
        {
          id: CU.attachment,
          title: "notas.txt",
          url: "https://t9001.p.clickup-attachments.com/t9001/a-1/notas.txt",
          mimetype: "text/plain",
          size: 12,
          date: MS.created,
          user: USERS.ana,
        },
      ],
    }),
    task({
      id: CU.waits,
      name: "Espera a tarefa com tudo",
      priority: { id: "2", priority: "high" },
      due_date: String(MS.dayAt4),
      dependencies: [dependency],
    }),
    task({
      id: CU.sub,
      name: "Subtarefa",
      parent: CU.full,
      priority: { id: "3", priority: "normal" },
      start_date: String(MS.start),
      start_date_time: true,
      linked_tasks: [],
    }),
    task({ id: CU.subSub, name: "Subtarefa da subtarefa", parent: CU.sub }),
    task({
      id: CU.done,
      name: "Concluída",
      list: { id: CU.listIdeas, name: "Ideias" },
      status: IDEAS_STATUSES[2] as ClickUpStatus,
      priority: { id: "4", priority: "low" },
      date_done: String(MS.done),
      date_closed: String(MS.done + 3_600_000),
    }),
    task({
      id: CU.plain,
      name: "Sem prioridade",
      list: { id: CU.listIdeas, name: "Ideias" },
      text_content: "# não é título\nsegunda linha",
      status: {
        status: "Renomeado",
        type: "custom",
        orderindex: 9,
        color: "#123456",
      },
      start_date: String(MS.dayAt4),
      start_date_time: false,
      due_date: String(MS.due),
      due_date_time: true,
      linked_tasks: [{ task_id: CU.plain, link_id: CU.full }],
    }),
    task({ id: CU.long, name: `${"Título comprido ".repeat(40)}fim` }),
  ];
}

export function clickUpComments(): {
  comments: Record<string, ClickUpComment[]>;
  replies: Record<string, ClickUpComment[]>;
} {
  return {
    comments: {
      [CU.full]: [
        {
          id: CU.comment2,
          comment_text: "Atribuído ao Bruno",
          user: USERS.ana,
          assignee: USERS.bruno,
          date: String(MS.comment + 60_000),
          reply_count: "0",
        },
        {
          id: CU.comment1,
          comment: [
            { text: "Olá " },
            { text: "mundo", attributes: { bold: true } },
            { text: ", veja " },
            { text: "o site", attributes: { link: "https://example.com/a b" } },
            { text: " e " },
            { type: "tag", user: USERS.bruno },
            { text: "\n" },
            { text: "primeiro" },
            { text: "\n", attributes: { list: { list: "bullet" } } },
            { text: "segundo" },
            { text: "\n", attributes: { list: { list: "bullet" } } },
          ],
          comment_text:
            "Olá mundo, veja o site e @Bruno Exemplo\nprimeiro\nsegundo\n",
          user: USERS.ana,
          date: String(MS.comment),
          reply_count: "1",
        },
      ],
    },
    replies: {
      [CU.comment1]: [
        {
          id: CU.reply1,
          comment: [{ text: "Resposta da Carla" }],
          comment_text: "Resposta da Carla",
          user: USERS.carla,
          date: String(MS.comment + 120_000),
          reply_count: "0",
        },
      ],
    },
  };
}

export function clickUpWorkspace(): ClickUpWorkspaceRead {
  return {
    team: {
      id: CU.team,
      name: "Workspace Exemplo",
      members: [{ user: USERS.ana }, { user: USERS.bruno }],
    },
    spaces: [
      {
        space: {
          id: CU.space,
          name: "Produto",
          private: false,
          color: "#7B68EE",
          statuses: SPACE_STATUSES,
          members: [{ user: USERS.ana }],
        },
        folders: [
          {
            id: CU.folder,
            name: "Lançamentos",
            override_statuses: false,
            statuses: [],
          },
          { id: CU.hiddenFolder, name: "hidden", hidden: true },
        ],
        lists: [
          {
            list: {
              id: CU.listSprint,
              name: "Sprint",
              content: "Lista do **sprint**",
            },
            folderId: CU.folder,
          },
          {
            list: {
              id: CU.listIdeas,
              name: "Ideias",
              statuses: IDEAS_STATUSES,
            },
            folderId: null,
          },
        ],
      },
    ],
    tasks: clickUpTasks(),
    ...clickUpComments(),
  };
}

// NOTE: The CSV export, with the columns of the help center plus a custom field column. Cells are
// quoted the way a spreadsheet writes them: commas, quotes and line breaks inside quotes.
export const CSV_HEADER = [
  "Task ID",
  "Task Link",
  "Task Name",
  "Task Content",
  "Status",
  "Date Created",
  "Date Created Text",
  "Due Date",
  "Due Date Text",
  "Start Date",
  "Start Date Text",
  "Parent ID",
  "Subtask IDs",
  "Attachments",
  "Assignees",
  "Tags",
  "Priority",
  "List Name",
  "Folder Name/Path",
  "Space Name",
  "Time Estimated",
  "Time Estimated Text",
  "Checklists",
  "Comments",
  "Assigned Comments",
  "Time Spent",
  "Time Spent Text",
  "Cliente (short text)",
];

const quote = (value: string) =>
  /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

export type CsvRow = Partial<Record<(typeof CSV_HEADER)[number], string>>;

export function csvRows(): CsvRow[] {
  return [
    {
      "Task ID": "c1",
      "Task Name": "Tarefa do CSV",
      "Task Content": "Primeira linha\n# não é título",
      Status: "to do",
      "Date Created": String(MS.created),
      "Due Date": String(MS.due),
      "Due Date Text": "Tuesday, February 10th 2026, 3:45:00 pm -03:00",
      "Start Date": String(MS.dayAt4),
      "Start Date Text": "Thursday, February 12th 2026",
      Attachments: JSON.stringify([
        {
          title: "foto.png",
          url: "https://t9001.p.clickup-attachments.com/foto.png",
        },
      ]),
      Assignees: "[Ana Exemplo,Bruno Exemplo]",
      Tags: "[bug,front]",
      Priority: "urgent",
      "List Name": "Sprint",
      "Folder Name/Path": "Lançamentos",
      "Space Name": "Produto",
      "Time Estimated": "5400000",
      Checklists: JSON.stringify({
        Lançamento: [
          { name: "Revisar", resolved: true },
          { name: "Publicar", resolved: false },
        ],
      }),
      Comments: JSON.stringify([
        { text: "Comentário um", by: "Ana Exemplo", date: String(MS.comment) },
        { text: "Comentário, com vírgula", by: "Bruno Exemplo" },
      ]),
      "Assigned Comments": "1",
      "Cliente (short text)": 'Loja "Exemplo"',
    },
    {
      "Task ID": "c2",
      "Task Name": "Subtarefa do CSV",
      Status: "in progress",
      "Date Created": String(MS.created),
      "Parent ID": "c1",
      Priority: "2",
      "List Name": "Sprint",
      "Folder Name/Path": "Lançamentos",
      "Space Name": "Produto",
      Comments: "um comentário só em texto",
    },
    {
      "Task ID": "c3",
      "Task Name": "Feita",
      Status: "complete",
      "Date Created": String(MS.created),
      "Due Date": String(MS.dayAt4),
      "Due Date Text": "Thursday, February 12th 2026",
      Priority: "low",
      "List Name": "Ideias",
      "Folder Name/Path": "hidden",
      "Space Name": "Produto",
    },
    {
      "Task ID": "c4",
      "Task Name": "Sem prioridade",
      Status: "review",
      "Due Date": String(MS.dayAt4),
      "Due Date Text": "Thursday, February 12th 2026, 4:00:00 am -03:00",
      "Date Created": String(MS.created),
      Priority: "",
      "List Name": "Ideias",
      "Folder Name/Path": "hidden",
      "Space Name": "Produto",
      "Parent ID": "nao-esta-no-arquivo",
    },
  ];
}

export function clickUpCsv(rows: CsvRow[] = csvRows()): string {
  const lines = [CSV_HEADER.map(quote).join(",")];
  for (const row of rows)
    lines.push(CSV_HEADER.map((h) => quote(row[h] ?? "")).join(","));
  return `﻿${lines.join("\r\n")}\r\n`;
}
