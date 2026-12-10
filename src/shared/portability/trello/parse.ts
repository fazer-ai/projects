// NOTE: Trello's board into the neutral model (docs/portability.md 6.1; fazer-ai/projects#673). A pure
// function of the board JSON (from the file or from the API reader) and the run's options: no
// network, no clock, so the same bytes give the same model. Each row of the table in 6.1 is one
// rule below, and everything that does not fit lands in `losses[]` with a stable `kind`.

import {
  cutTitle,
  escapeCell,
  escapeParagraph,
  fileLink,
  IMPORT_TITLE_MAX,
  listItemBody,
  markdownBody,
} from "@/shared/portability/markdown-text";
import {
  emptyNeutralModel,
  type Loss,
  type NeutralAttachment,
  type NeutralComment,
  type NeutralLink,
  type NeutralModel,
  type NeutralStatus,
  type NeutralTask,
  noonIn,
} from "@/shared/portability/neutral";
import type {
  TrelloAction,
  TrelloAttachment,
  TrelloBoard,
  TrelloCard,
  TrelloChecklist,
  TrelloCustomField,
  TrelloCustomFieldItem,
} from "@/shared/portability/trello/types";

export const TRELLO_SOURCE = "trello";
export const TRELLO_TITLE_MAX = IMPORT_TITLE_MAX;
// NOTE: The board JSON carries at most this many actions, the newest first, so a file at this count
// may have lost older comments (6.1).
export const TRELLO_FILE_ACTION_CAP = 1000;

export interface TrelloParseOptions {
  // NOTE: The run's zone: whole days (the "dates as days" option) are noon here, and timed tasks
  // carry it as their zone.
  zone: string;
  // NOTE: "file" is the board JSON a member downloaded; "api" is the reader's result, which adds every
  // comment and the right to fetch uploaded files with the run's credential.
  mode: "file" | "api";
  includeArchived?: boolean;
  datesAsDays?: boolean;
  // NOTE: Every `commentCard` action read by the API reader, paged past the file's cap. When given,
  // these are the comments, and the board's own `actions` are not read for them.
  comments?: TrelloAction[];
  // NOTE: Cards of the other boards of the same run, by short link, so a card linking to one of them
  // becomes a RELATED link instead of a URL (a workspace import parses its boards one by one).
  otherBoards?: { byShortLink: Map<string, string>; importable: Set<string> };
}

// NOTE: Names a list is proposed as done by (6.1); compared without accents or case. The mapping
// step is where the person confirms or changes each list's category.
const DONE_NAMES = new Set([
  "done",
  "concluido",
  "concluida",
  "feito",
  "feita",
  "pronto",
  "pronta",
]);

const fold = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();

export const isDoneListName = (name: string) => DONE_NAMES.has(fold(name));

// NOTE: Trello's label colours (https://developer.atlassian.com/cloud/trello/rest/api-group-labels/)
// on our palette (PROJECT_COLORS in src/client/lib/projects.ts), the `_dark`/`_light` variants on
// their base; black has no colour of ours and comes with none. The Portuguese name titles a label
// that has no name of its own.
const COLORS: Record<string, { hex: string | null; name: string }> = {
  green: { hex: "#22c55e", name: "verde" },
  yellow: { hex: "#f59e0b", name: "amarelo" },
  orange: { hex: "#f97316", name: "laranja" },
  red: { hex: "#ef4444", name: "vermelho" },
  purple: { hex: "#8b5cf6", name: "roxo" },
  blue: { hex: "#3b82f6", name: "azul" },
  sky: { hex: "#14b8a6", name: "céu" },
  lime: { hex: "#10b981", name: "lima" },
  pink: { hex: "#ec4899", name: "rosa" },
  black: { hex: null, name: "preto" },
};

function trelloColor(color: string | null | undefined) {
  if (!color) return null;
  return COLORS[color.replace(/_(dark|light)$/, "")] ?? null;
}

// NOTE: A Trello object id starts with its creation second, in hex.
export function trelloIdTime(id: string): string | null {
  if (!/^[0-9a-f]{24}$/.test(id)) return null;
  return new Date(Number.parseInt(id.slice(0, 8), 16) * 1000).toISOString();
}

const DONE_STATUS = (boardId: string) => `done:${boardId}`;
const ARCHIVED_STATUS = (boardId: string) => `archived:${boardId}`;
const OPEN_STATUS = (boardId: string) => `open:${boardId}`;

function checklistMarkdown(lists: TrelloChecklist[]): string {
  return [...lists]
    .sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0))
    .map((list) => {
      const items = [...(list.checkItems ?? [])]
        .sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0))
        .map(
          (item) =>
            `- [${item.state === "complete" ? "x" : " "}] ${listItemBody(item.name)}`,
        );
      return [`### ${list.name.replace(/\r?\n/g, " ")}`, ...items].join("\n");
    })
    .join("\n\n");
}

function customFieldValue(
  field: TrelloCustomField,
  item: TrelloCustomFieldItem,
): string | null {
  if (field.type === "list") {
    const option = field.options?.find((o) => o.id === item.idValue);
    return option?.value?.text ?? null;
  }
  const value = item.value;
  if (!value) return null;
  if (field.type === "checkbox")
    return value.checked === "true" ? "sim" : "não";
  if (field.type === "date") return value.date ?? null;
  if (field.type === "number") return value.number ?? null;
  return value.text ?? null;
}

const cardLink = /^https:\/\/trello\.com\/c\/([A-Za-z0-9]+)/;

// NOTE: The cards a parse imports: every card, or, without the archived option, those neither archived
// themselves nor in an archived list.
function importableCards(board: TrelloBoard, includeArchived: boolean) {
  const closedLists = new Set(
    (board.lists ?? []).filter((l) => l.closed).map((l) => l.id),
  );
  return (board.cards ?? []).filter(
    (c) => includeArchived || !(c.closed === true || closedLists.has(c.idList)),
  );
}

export function parseTrelloBoard(
  board: TrelloBoard,
  options: TrelloParseOptions,
): NeutralModel {
  const model = emptyNeutralModel({
    kind: "trello",
    key: TRELLO_SOURCE,
    label: `Trello: board ${board.name}`,
  });
  const losses: Loss[] = model.losses;
  const loss = (kind: string, sourceRef: string, detail: string) =>
    losses.push({ kind, sourceRef, detail });
  const includeArchived = options.includeArchived === true;

  model.people = (board.members ?? []).map((m) => ({
    sourceId: m.id,
    name: m.fullName ?? null,
    email: null,
    handleHint: m.username ?? null,
    avatarUrl: m.avatarUrl ? `${m.avatarUrl}/170.png` : null,
  }));

  const lists = [...(board.lists ?? [])].sort(
    (a, b) => (a.pos ?? 0) - (b.pos ?? 0),
  );
  const closedLists = new Set(lists.filter((l) => l.closed).map((l) => l.id));
  const statuses: NeutralStatus[] = lists
    .filter((l) => !l.closed)
    .map((l) => ({
      sourceId: l.id,
      name: l.name,
      category: isDoneListName(l.name) ? "DONE" : "TODO",
      color: null,
    }));
  if (!statuses.some((s) => s.category === "DONE")) {
    statuses.push({
      sourceId: DONE_STATUS(board.id),
      name: "Concluída",
      category: "DONE",
      color: null,
    });
  }
  // NOTE: A workflow needs an open status to be its default (docs/portability.md 5.3), and a board
  // whose open lists are all done lists, or that has none, has none of its own.
  if (!statuses.some((s) => s.category === "TODO")) {
    statuses.unshift({
      sourceId: OPEN_STATUS(board.id),
      name: "A fazer",
      category: "TODO",
      color: null,
    });
  }
  if (includeArchived) {
    statuses.push({
      sourceId: ARCHIVED_STATUS(board.id),
      name: "Arquivado",
      category: "CANCELED",
      color: null,
    });
  }
  const categoryOf = new Map(statuses.map((s) => [s.sourceId, s.category]));
  model.workflows = [
    { sourceId: `board:${board.id}`, name: board.name, statuses },
  ];

  model.labels = (board.labels ?? []).map((label) => {
    const color = trelloColor(label.color);
    const name = label.name?.trim();
    return {
      sourceId: label.id,
      title: name || color?.name || "sem nome",
      color: color?.hex ?? null,
    };
  });

  model.projects = [
    {
      sourceId: board.id,
      parentSourceId: null,
      title: board.name,
      description: markdownBody(board.desc),
      color: null,
      workflowSourceId: `board:${board.id}`,
      isPrivate: board.prefs?.permissionLevel === "private",
      memberSourceIds: (board.members ?? []).map((m) => m.id),
      archived: board.closed === true,
    },
  ];

  loss(
    "recurrence",
    `board:${board.id}`,
    "Trello has no recurrence of its own; Butler rules and power-ups such as Card Repeater are not read",
  );
  // NOTE: Named only when there is history to lose: in a file, an action other than a comment or a
  // card's creation; through the API, always, since the reader asks for comments and creations only
  // and the board's other activity is left behind unread.
  const HISTORY_KEPT = new Set(["commentCard", "createCard"]);
  if (
    options.mode === "api" ||
    (board.actions ?? []).some((a) => !HISTORY_KEPT.has(a.type))
  )
    loss(
      "activity_history",
      `board:${board.id}`,
      "the board's activity other than comments does not come over",
    );

  const checklistsOf = new Map<string, TrelloChecklist[]>();
  for (const list of board.checklists ?? []) {
    const held = checklistsOf.get(list.idCard) ?? [];
    held.push(list);
    checklistsOf.set(list.idCard, held);
  }
  const fields = new Map((board.customFields ?? []).map((f) => [f.id, f]));
  const cards = [...(board.cards ?? [])].sort(
    (a, b) => (a.pos ?? 0) - (b.pos ?? 0),
  );
  const byShortLink = new Map([
    ...(options.otherBoards?.byShortLink ?? []),
    ...cards.flatMap((c) =>
      c.shortLink ? [[c.shortLink, c.id] as const] : [],
    ),
  ]);
  // NOTE: A card's creator from its createCard action, with the name the action carries, which
  // survives the member leaving the board (docs/portability.md 4.5: authorship keeps a name).
  const creators = new Map<string, { id: string; name: string | null }>();
  for (const action of board.actions ?? []) {
    const id = action.idMemberCreator ?? action.memberCreator?.id;
    if (action.type === "createCard" && action.data?.card?.id && id)
      creators.set(action.data.card.id, {
        id,
        name: action.memberCreator?.fullName || null,
      });
  }

  const isArchived = (card: TrelloCard) =>
    card.closed === true || closedLists.has(card.idList);
  const importable = new Set([
    ...(options.otherBoards?.importable ?? []),
    ...importableCards(board, includeArchived).map((c) => c.id),
  ]);
  const imported = new Set<string>();
  const links: NeutralLink[] = [];
  const attachments: NeutralAttachment[] = [];
  for (const card of cards) {
    const archived = isArchived(card);
    if (archived && !includeArchived) {
      loss(
        "archived_left_out",
        `card:${card.id}`,
        `"${card.name}" is archived and was left out`,
      );
      continue;
    }
    const statusSourceId = archived ? ARCHIVED_STATUS(board.id) : card.idList;
    const task = toTask(
      card,
      statusSourceId,
      categoryOf.get(statusSourceId) ?? "TODO",
      {
        board,
        options,
        checklists: checklistsOf.get(card.id) ?? [],
        fields,
        byShortLink,
        importable,
        creator: creators.get(card.id) ?? null,
        links,
        attachments,
        loss,
      },
    );
    model.tasks.push(task);
    imported.add(card.id);
  }
  model.links = links;
  model.attachments = attachments;

  const commentActions =
    options.comments ??
    (board.actions ?? []).filter((a) => a.type === "commentCard");
  model.comments = commentActions.flatMap((action): NeutralComment[] => {
    const cardId = action.data?.card?.id;
    if (!cardId || !imported.has(cardId)) return [];
    const author = action.memberCreator;
    return [
      {
        sourceId: action.id,
        entityType: "task",
        entitySourceId: cardId,
        parentSourceId: null,
        authorSourceId: author?.id ?? action.idMemberCreator ?? null,
        importedAuthor: author?.fullName
          ? { name: author.fullName, email: null, source: TRELLO_SOURCE }
          : null,
        body: action.data?.text ?? "",
        reactions: [],
        createdAt: action.date,
        editedAt: action.data?.dateLastEdited ?? null,
        deletedAt: null,
      },
    ];
  });
  if (
    options.mode === "file" &&
    !options.comments &&
    (board.actions?.length ?? 0) >= TRELLO_FILE_ACTION_CAP
  ) {
    loss(
      "comments_truncated",
      `board:${board.id}`,
      `the board file carries only its ${TRELLO_FILE_ACTION_CAP} most recent actions, so older comments may be missing; import through the API to bring all of them`,
    );
  }
  // NOTE: Someone who authored a card or a comment and has since left the board is not among its
  // members, yet the people mapping must offer them (4.5): they come from the actions, with what
  // the action says of them, and stay out of the project's members.
  const known = new Set(model.people.map((p) => p.sourceId));
  for (const action of [
    ...(board.actions ?? []),
    ...(options.comments ?? []),
  ]) {
    const id = action.memberCreator?.id ?? action.idMemberCreator;
    if (!id || known.has(id)) continue;
    known.add(id);
    model.people.push({
      sourceId: id,
      name: action.memberCreator?.fullName || null,
      email: null,
      handleHint: action.memberCreator?.username ?? null,
      avatarUrl: action.memberCreator?.avatarUrl
        ? `${action.memberCreator.avatarUrl}/170.png`
        : null,
    });
  }
  return model;
}

interface CardContext {
  board: TrelloBoard;
  options: TrelloParseOptions;
  checklists: TrelloChecklist[];
  fields: Map<string, TrelloCustomField>;
  byShortLink: Map<string, string>;
  importable: Set<string>;
  creator: { id: string; name: string | null } | null;
  links: NeutralLink[];
  attachments: NeutralAttachment[];
  loss: (kind: string, sourceRef: string, detail: string) => void;
}

function toTask(
  card: TrelloCard,
  statusSourceId: string,
  category: string,
  ctx: CardContext,
): NeutralTask {
  const ref = `card:${card.id}`;
  const { title, cut } = cutTitle(card.name);
  const sections: string[] = [];
  if (cut)
    // NOTE: The whole name as the description's first paragraph, plain: escaped so it reads back as
    // typed, and not bolded, so the description starts with the name itself (6.1).
    sections.push(escapeParagraph(card.name.trim().replace(/\r?\n/g, " ")));
  const desc = markdownBody(card.desc);
  if (desc) sections.push(desc);
  if (ctx.checklists.length) sections.push(checklistMarkdown(ctx.checklists));
  for (const list of ctx.checklists) {
    for (const item of list.checkItems ?? []) {
      if (item.idMember || item.due)
        ctx.loss(
          "checklist_item_details",
          ref,
          `"${item.name}" loses its own member and due date`,
        );
    }
  }

  const linkLines: string[] = [];
  for (const attachment of card.attachments ?? []) {
    handleAttachment(card, attachment, ctx, linkLines);
  }
  if (linkLines.length) sections.push(["### Links", ...linkLines].join("\n"));

  const customFields = (card.customFieldItems ?? []).flatMap((item) => {
    const field = ctx.fields.get(item.idCustomField);
    if (!field) return [];
    const value = customFieldValue(field, item);
    return value === null ? [] : [{ name: field.name, value }];
  });
  if (customFields.length) {
    sections.push(
      [
        "| Campo | Valor |",
        "| --- | --- |",
        ...customFields.map(
          (f) => `| ${escapeCell(f.name)} | ${escapeCell(f.value)} |`,
        ),
      ].join("\n"),
    );
  }

  if (card.idMembersVoted?.length)
    ctx.loss(
      "votes",
      ref,
      `${card.idMembersVoted.length} vote(s) do not come over`,
    );
  if (card.stickers?.length)
    ctx.loss("stickers", ref, "stickers do not come over");
  if (
    card.cover &&
    (card.cover.idAttachment ||
      card.cover.color ||
      card.cover.idUploadedBackground)
  )
    ctx.loss("cover", ref, "the card's cover does not come over");
  if (card.locationName || card.coordinates)
    ctx.loss("location", ref, "the card's location does not come over");
  if (card.pluginData?.length)
    ctx.loss(
      "plugin_data",
      ref,
      "power-up data (Card Repeater included) is not read",
    );
  if (card.dueComplete && category !== "DONE")
    ctx.loss(
      "due_complete_mismatch",
      ref,
      "marked done in Trello, but in a list that is not done; it comes open",
    );

  const dates = taskDates(card, ctx.options);
  return {
    sourceId: card.id,
    projectSourceId: ctx.board.id,
    statusSourceId,
    title,
    description: sections.length ? sections.join("\n\n") : null,
    authorSourceId: ctx.creator?.id ?? null,
    importedAuthor: ctx.creator?.name
      ? { name: ctx.creator.name, email: null, source: TRELLO_SOURCE }
      : null,
    priority: 0,
    ...dates,
    timezone: ctx.options.zone,
    doneAt:
      category === "DONE"
        ? (card.dateLastActivity ?? trelloIdTime(card.id))
        : null,
    assigneeSourceIds: card.idMembers ?? [],
    labelSourceIds: card.idLabels ?? [],
    watcherSourceIds: [],
    recurrence: null,
    customFields,
    createdAt: trelloIdTime(card.id),
  };
}

function taskDates(card: TrelloCard, options: TrelloParseOptions) {
  // NOTE: Trello's dates are instants; read as days, each becomes the run zone's calendar day of
  // that instant at noon, the house rule for a whole day.
  if (!options.datesAsDays) {
    return {
      startAt: card.start ?? null,
      dueAt: card.due ?? null,
      allDay: false,
    };
  }
  const day = (at: string | null | undefined) =>
    at
      ? noonIn(
          Temporal.Instant.from(at)
            .toZonedDateTimeISO(options.zone)
            .toPlainDate()
            .toString(),
          options.zone,
        )
      : null;
  return {
    startAt: day(card.start),
    dueAt: day(card.due),
    allDay: !!(card.start || card.due),
  };
}

function handleAttachment(
  card: TrelloCard,
  attachment: TrelloAttachment,
  ctx: CardContext,
  linkLines: string[],
) {
  const name = attachment.name?.trim() || attachment.url;
  if (attachment.isUpload) {
    if (ctx.options.mode === "api") {
      ctx.attachments.push({
        sourceId: attachment.id,
        taskSourceId: card.id,
        commentSourceId: null,
        fileName: attachment.name?.trim() || "arquivo",
        contentType: attachment.mimeType ?? null,
        size: attachment.bytes ?? null,
        sha256: null,
        bytes: { kind: "url", url: attachment.url, withCredential: true },
        uploaderSourceId: attachment.idMember ?? null,
        createdAt: attachment.date ?? trelloIdTime(attachment.id),
      });
      return;
    }
    linkLines.push(fileLink(name, attachment.url));
    ctx.loss(
      "attachment_needs_api",
      `attachment:${attachment.id}`,
      `"${name}" was uploaded to Trello and its file only comes through the API; it is kept as a link`,
    );
    return;
  }
  const target = cardLink.exec(attachment.url)?.[1];
  const targetId = target ? ctx.byShortLink.get(target) : undefined;
  if (targetId && targetId !== card.id && ctx.importable.has(targetId)) {
    ctx.links.push({
      fromType: "task",
      fromSourceId: card.id,
      toType: "task",
      toSourceId: targetId,
      kind: "RELATED",
    });
    return;
  }
  linkLines.push(fileLink(name, attachment.url));
}

// NOTE: A workspace read through the API: each board parsed as above, every one a project under a
// project named after the workspace (6.1). The models are joined entity by entity; a member of two
// boards is one person.
export function parseTrelloWorkspace(
  read: {
    workspace: { id: string; name?: string; displayName?: string };
    boards: { board: TrelloBoard; comments: TrelloAction[] }[];
  },
  options: Omit<TrelloParseOptions, "mode" | "comments" | "otherBoards">,
): NeutralModel {
  const title =
    read.workspace.displayName?.trim() ||
    read.workspace.name?.trim() ||
    "Trello";
  const model = emptyNeutralModel({
    kind: "trello",
    key: TRELLO_SOURCE,
    label: `Trello: workspace ${title}`,
  });
  const rootId = `workspace:${read.workspace.id}`;
  // NOTE: The workspace's own project holds no cards, but every project has a workflow: the
  // smallest one the plan accepts, an open default and a done status.
  model.workflows.push({
    sourceId: rootId,
    name: title,
    statuses: [
      {
        sourceId: OPEN_STATUS(rootId),
        name: "A fazer",
        category: "TODO",
        color: null,
      },
      {
        sourceId: DONE_STATUS(rootId),
        name: "Concluída",
        category: "DONE",
        color: null,
      },
    ],
  });
  model.projects.push({
    sourceId: rootId,
    parentSourceId: null,
    title,
    description: null,
    color: null,
    workflowSourceId: rootId,
    isPrivate: false,
    memberSourceIds: [],
    archived: false,
  });
  const otherBoards = {
    byShortLink: new Map<string, string>(),
    importable: new Set<string>(),
  };
  for (const { board } of read.boards) {
    for (const card of board.cards ?? [])
      if (card.shortLink) otherBoards.byShortLink.set(card.shortLink, card.id);
    for (const card of importableCards(board, options.includeArchived === true))
      otherBoards.importable.add(card.id);
  }
  const people = new Set<string>();
  for (const { board, comments } of read.boards) {
    const part = parseTrelloBoard(board, {
      ...options,
      mode: "api",
      comments,
      otherBoards,
    });
    for (const person of part.people)
      if (!people.has(person.sourceId)) {
        people.add(person.sourceId);
        model.people.push(person);
      }
    for (const project of part.projects)
      model.projects.push({
        ...project,
        parentSourceId: project.parentSourceId ?? rootId,
      });
    model.workflows.push(...part.workflows);
    model.labels.push(...part.labels);
    model.tasks.push(...part.tasks);
    model.comments.push(...part.comments);
    model.links.push(...part.links);
    model.attachments.push(...part.attachments);
    model.reminders.push(...part.reminders);
    model.reviews.push(...part.reviews);
    model.savedViews.push(...part.savedViews);
    model.completions.push(...part.completions);
    model.subscriptions.push(...part.subscriptions);
    model.losses.push(...part.losses);
  }
  return model;
}
