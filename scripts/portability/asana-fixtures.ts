// NOTE: Synthetic Asana fixtures (docs/portability.md 6.5): invented projects and people with
// `@example.com` addresses, in the shapes the API reference documents, covering every row of the table
// in 6.3 and each loss. Nothing here comes from a real workspace.

import type {
  AsanaAttachment,
  AsanaProject,
  AsanaRead,
  AsanaSection,
  AsanaStory,
  AsanaTask,
  AsanaUser,
} from "@/shared/portability/asana/types";

export const ASANA_ZONE = "America/Sao_Paulo";

export const USERS = {
  ana: { gid: "u-ana", name: "Ana Exemplo", email: "ana@example.com" },
  bruno: { gid: "u-bruno", name: "Bruno Exemplo", email: "bruno@example.com" },
  carla: { gid: "u-carla", name: "Carla Exemplo", email: "carla@example.com" },
} satisfies Record<string, AsanaUser>;

export const AS = {
  workspace: "w-1",
  team: "team-1",
  launch: "p-launch",
  site: "p-site",
  backlog: "s-backlog",
  doing: "s-doing",
  review: "s-review",
  siteTodo: "s-site-todo",
  full: "t-full",
  day: "t-day",
  timed: "t-timed",
  mixed: "t-mixed",
  mixedBack: "t-mixed-back",
  done: "t-done",
  sub: "t-sub",
  subSub: "t-subsub",
  waits: "t-waits",
  shared: "t-shared",
  milestone: "t-milestone",
  approval: "t-approval",
  outside: "t-outside",
  siteOnly: "t-site-only",
  comment1: "st-comment-1",
  comment2: "st-comment-2",
  system: "st-system",
  attachment: "a-file",
  drive: "a-drive",
};

const project = (
  gid: string,
  name: string,
  privacy: Pick<AsanaProject, "privacy_setting" | "members">,
): AsanaProject => ({
  gid,
  name,
  ...privacy,
  html_notes: `<body>Projeto <strong>${name}</strong></body>`,
  archived: false,
  team: { gid: AS.team, name: "Time Exemplo" },
  workspace: { gid: AS.workspace, name: "Espaço Exemplo" },
});

const inProject = (projectGid: string, sectionGid: string) => ({
  project: { gid: projectGid, name: projectGid },
  section: { gid: sectionGid, name: sectionGid },
});

export function asanaTasks(): Record<string, AsanaTask[]> {
  const full: AsanaTask = {
    gid: AS.full,
    name: "Tarefa com tudo",
    resource_subtype: "default_task",
    html_notes:
      '<body>Descrição com <strong>negrito</strong>, <em>itálico</em> e <a href="https://example.com/doc">um link</a>.\n<ul><li>item um</li><li>item dois<ul><li>dentro</li></ul></li></ul><h2>Seção</h2><blockquote>citação</blockquote><pre>codigo()</pre><table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table><u>sublinhado</u> <a data-asana-type="user" data-asana-gid="u-bruno" href="https://app.asana.com/0/profile/u-bruno">@Bruno Exemplo</a></body>',
    completed: false,
    created_at: "2026-02-01T12:00:00.000Z",
    start_on: "2026-03-01",
    due_on: "2026-03-05",
    assignee: USERS.ana,
    followers: [USERS.ana, USERS.bruno, USERS.bruno],
    tags: [
      { gid: "tag-1", name: "Urgente", color: "#ff0000" },
      { gid: "tag-2", name: "front", color: "dark-teal" },
      { gid: "tag-1b", name: "urgente", color: null },
    ],
    memberships: [inProject(AS.launch, AS.doing)],
    dependencies: [],
    dependents: [{ gid: AS.waits }],
    custom_fields: [
      {
        gid: "cf-prio",
        name: "Prioridade",
        type: "enum",
        enum_value: { name: "Alta" },
        display_value: "Alta",
      },
      {
        gid: "cf-client",
        name: "Cliente",
        type: "text",
        display_value: "Loja | Exemplo",
      },
      { gid: "cf-empty", name: "Vazio", type: "text", display_value: null },
    ],
    num_subtasks: 1,
    created_by: USERS.carla,
  };
  const sub: AsanaTask = {
    gid: AS.sub,
    name: "Subtarefa",
    completed: false,
    parent: { gid: AS.full, name: "Tarefa com tudo" },
    memberships: [],
    num_subtasks: 1,
  };
  const subSub: AsanaTask = {
    gid: AS.subSub,
    name: "Sub-subtarefa",
    completed: false,
    parent: { gid: AS.sub, name: "Subtarefa" },
    memberships: [],
    num_subtasks: 0,
  };
  const day: AsanaTask = {
    gid: AS.day,
    name: "Dia inteiro",
    completed: false,
    due_on: "2026-04-10",
    memberships: [inProject(AS.launch, AS.backlog)],
  };
  const timed: AsanaTask = {
    gid: AS.timed,
    name: "Com hora",
    completed: false,
    start_at: "2026-04-10T13:00:00.000Z",
    start_on: "2026-04-10",
    due_at: "2026-04-11T18:30:00.000Z",
    due_on: "2026-04-11",
    memberships: [inProject(AS.launch, AS.backlog)],
  };
  const mixed: AsanaTask = {
    gid: AS.mixed,
    name: "Precisão mista",
    completed: false,
    start_on: "2026-04-12",
    due_at: "2026-04-15T20:00:00.000Z",
    due_on: "2026-04-15",
    memberships: [inProject(AS.launch, AS.backlog)],
  };
  // NOTE: The other way round: the start an instant, the due date a whole day.
  const mixedBack: AsanaTask = {
    gid: AS.mixedBack,
    name: "Precisão mista ao contrário",
    completed: false,
    start_at: "2026-04-20T13:00:00.000Z",
    start_on: "2026-04-20",
    due_on: "2026-04-24",
    memberships: [inProject(AS.launch, AS.backlog)],
  };
  const done: AsanaTask = {
    gid: AS.done,
    name: "Concluída no Asana",
    completed: true,
    completed_at: "2026-03-20T15:00:00.000Z",
    memberships: [inProject(AS.launch, AS.review)],
  };
  const waits: AsanaTask = {
    gid: AS.waits,
    name: "Espera a outra",
    completed: false,
    dependencies: [{ gid: AS.full }, { gid: AS.outside }],
    memberships: [inProject(AS.launch, AS.doing)],
  };
  const shared: AsanaTask = {
    gid: AS.shared,
    name: "Em dois projetos",
    completed: false,
    memberships: [
      inProject(AS.launch, AS.backlog),
      inProject(AS.site, AS.siteTodo),
      { project: { gid: "p-elsewhere", name: "Outro projeto" }, section: null },
    ],
  };
  const milestone: AsanaTask = {
    gid: AS.milestone,
    name: "Marco de entrega",
    resource_subtype: "milestone",
    completed: false,
    due_on: "2026-05-01",
    memberships: [inProject(AS.launch, AS.review)],
  };
  const approval: AsanaTask = {
    gid: AS.approval,
    name: "Aprovar arte",
    resource_subtype: "approval",
    approval_status: "changes_requested",
    completed: false,
    memberships: [inProject(AS.launch, AS.review)],
  };
  const siteOnly: AsanaTask = {
    gid: AS.siteOnly,
    name: "Só no site",
    completed: false,
    memberships: [inProject(AS.site, AS.siteTodo)],
  };
  return {
    [AS.launch]: [
      full,
      sub,
      subSub,
      day,
      timed,
      mixed,
      mixedBack,
      done,
      waits,
      shared,
      milestone,
      approval,
    ],
    [AS.site]: [shared, siteOnly],
  };
}

export function asanaStories(): Record<string, AsanaStory[]> {
  return {
    [AS.full]: [
      {
        gid: AS.comment1,
        resource_subtype: "comment_added",
        type: "comment",
        html_text: "<body>Primeiro <strong>comentário</strong></body>",
        text: "Primeiro comentário",
        created_at: "2026-02-02T10:00:00.000Z",
        created_by: USERS.bruno,
        likes: [
          { user: USERS.ana },
          { user: USERS.carla },
          { user: USERS.ana },
        ],
      },
      {
        gid: AS.system,
        resource_subtype: "assigned",
        type: "system",
        text: "Ana Exemplo assigned to you",
        created_at: "2026-02-02T11:00:00.000Z",
        created_by: USERS.carla,
      },
      {
        gid: AS.comment2,
        resource_subtype: "comment_added",
        type: "comment",
        html_text: null,
        text: "Segundo, só texto\n# não é título",
        created_at: "2026-02-03T10:00:00.000Z",
        created_by: USERS.ana,
        likes: [],
      },
    ],
  };
}

export function asanaAttachments(): Record<string, AsanaAttachment[]> {
  return {
    [AS.full]: [
      {
        gid: AS.attachment,
        name: "notas.txt",
        host: "asana",
        download_url:
          "https://asana-user-private-us-east-1.s3.amazonaws.com/assets/1/notas.txt?X-Amz-Signature=abc",
        permanent_url: "https://app.asana.com/app/asana/-/get_asset?asset_id=1",
        created_at: "2026-02-02T09:00:00.000Z",
      },
      {
        gid: AS.drive,
        name: "Planilha (Drive)",
        host: "gdrive",
        view_url: "https://drive.google.com/file/d/exemplo/view",
        // NOTE: A file on another host may carry a download link too; it is still a link here.
        download_url: "https://drive.google.com/uc?id=exemplo",
        created_at: "2026-02-02T09:30:00.000Z",
      },
    ],
  };
}

export const ATTACHMENT_BYTES = new TextEncoder().encode("conteúdo de exemplo");

export function asanaSections(): Record<string, AsanaSection[]> {
  return {
    [AS.launch]: [
      { gid: AS.backlog, name: "Backlog" },
      { gid: AS.doing, name: "Fazendo" },
      { gid: AS.review, name: "Revisão" },
    ],
    [AS.site]: [{ gid: AS.siteTodo, name: "Concluída" }],
  };
}

export function asanaProjects(): AsanaProject[] {
  // NOTE: One project open to the workspace, one private to two of its people, so the parent the
  // team becomes is private to both.
  return [
    project(AS.launch, "Lançamento", {
      privacy_setting: "public_to_workspace",
      members: [USERS.carla],
    }),
    project(AS.site, "Site", {
      privacy_setting: "private",
      members: [USERS.ana, USERS.bruno, USERS.ana],
    }),
  ];
}

// NOTE: The read as `readAsanaProjects` hands it over: subtasks inside the project that read them, each
// task once per project, the bytes of the Asana-hosted file already staged and hashed.
export function asanaRead(): AsanaRead {
  const tasks = asanaTasks();
  const sections = asanaSections();
  const attachments = asanaAttachments();
  const file = attachments[AS.full]?.[0];
  if (file) {
    file.size = ATTACHMENT_BYTES.length;
    file.sha256 = new Bun.CryptoHasher("sha256")
      .update(ATTACHMENT_BYTES)
      .digest("hex");
  }
  return {
    workspace: { gid: AS.workspace, name: "Espaço Exemplo" },
    projects: asanaProjects().map((p) => ({
      project: p,
      sections: sections[p.gid] ?? [],
      tasks: tasks[p.gid] ?? [],
    })),
    stories: asanaStories(),
    attachments,
  };
}

// NOTE: A project CSV as Asana writes it, the header spelled the way the files spell it, with one
// column in the help page's spelling ("Creation Date") and two custom fields.
export const CSV_HEADER = [
  "Task ID",
  "Creation Date",
  "Completed At",
  "Last Modified",
  "Name",
  "Section/Column",
  "Assignee",
  "Assignee Email",
  "Start Date",
  "Due Date",
  "Tags",
  "Notes",
  "Projects",
  "Parent task",
  "Blocked By (Dependencies)",
  "Blocking (Dependencies)",
  "Prioridade",
  "Cliente",
];

export function csvRows(): Record<string, string>[] {
  return [
    {
      "Task ID": "c1",
      "Creation Date": "2026-02-01",
      Name: "Tarefa do CSV",
      "Section/Column": "Backlog",
      Assignee: "Ana Exemplo",
      "Assignee Email": "ana@example.com",
      "Start Date": "2026-03-01",
      "Due Date": "2026-03-05",
      Tags: "front,Urgente,urgente",
      Notes: "Primeira linha\n# não é título",
      Projects: "Lançamento,Site",
      "Blocking (Dependencies)": "c3",
      Prioridade: "Alta",
      Cliente: "Loja Exemplo",
    },
    {
      "Task ID": "c2",
      Name: "Subtarefa do CSV",
      "Section/Column": "Fazendo",
      Assignee: "Bruno Exemplo",
      Projects: "Lançamento",
      "Parent task": "Tarefa do CSV",
    },
    {
      "Task ID": "c3",
      "Completed At": "2026-03-20",
      Name: "Concluída do CSV",
      "Section/Column": "Fazendo",
      "Due Date": "2026-03-10T18:00:00.000Z",
      "Start Date": "2026-03-08",
      Projects: "Lançamento",
      "Blocked By (Dependencies)": "c1,nao-existe",
    },
  ];
}

const quote = (v: string) =>
  /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;

export function asanaCsv(
  rows = csvRows(),
  header: string[] = CSV_HEADER,
): string {
  return [
    header.map(quote).join(","),
    ...rows.map((row) => header.map((h) => quote(row[h] ?? "")).join(",")),
  ].join("\r\n");
}
