import { describe, expect, test } from "bun:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import {
  IDS,
  tid,
  trelloBoard,
} from "@/../scripts/portability/trello-fixtures";
import {
  GFM_MDAST_EXTENSIONS,
  markdownTooComplexToRender,
} from "@/shared/markdown";
import {
  isDoneListName,
  parseTrelloBoard,
  TRELLO_FILE_ACTION_CAP,
  TRELLO_TITLE_MAX,
  trelloIdTime,
} from "@/shared/portability/trello/parse";

const ZONE = "America/Sao_Paulo";
const parseFile = (
  options: Partial<Parameters<typeof parseTrelloBoard>[1]> = {},
) => parseTrelloBoard(trelloBoard(), { zone: ZONE, mode: "file", ...options });
const taskOf = (model: ReturnType<typeof parseFile>, id: string) => {
  const task = model.tasks.find((t) => t.sourceId === id);
  if (!task) throw new Error(`no task ${id}`);
  return task;
};
const lossesOf = (model: ReturnType<typeof parseFile>, kind: string) =>
  model.losses.filter((l) => l.kind === kind);

describe("the board", () => {
  test("becomes one project with its own workflow, and its members as people without e-mail", () => {
    const model = parseFile();
    expect(model.source).toEqual({
      kind: "trello",
      key: "trello",
      label: "Trello: board Lançamento de exemplo",
    });
    expect(model.projects).toEqual([
      expect.objectContaining({
        sourceId: IDS.board,
        title: "Lançamento de exemplo",
        workflowSourceId: `board:${IDS.board}`,
        isPrivate: true,
        memberSourceIds: [IDS.ana, IDS.bruno],
      }),
    ]);
    expect(model.people.map((p) => p.email)).toEqual([null, null]);
    expect(model.people[0]).toMatchObject({
      name: "Ana Exemplo",
      handleHint: "anaexemplo",
    });
  });

  test("open lists, in order, are TODO statuses, with Concluída added when none is done", () => {
    const [workflow] = parseFile().workflows;
    expect(workflow?.statuses.map((s) => [s.name, s.category])).toEqual([
      ["A fazer", "TODO"],
      ["Fazendo", "TODO"],
      ["Concluída", "DONE"],
    ]);
  });

  test("a list named like done is proposed as DONE, and then no Concluída is added", () => {
    const board = trelloBoard();
    board.lists?.push({ id: tid(13), name: " Concluído ", pos: 4 });
    const [workflow] = parseTrelloBoard(board, {
      zone: ZONE,
      mode: "file",
    }).workflows;
    expect(workflow?.statuses.map((s) => [s.name, s.category])).toEqual([
      ["A fazer", "TODO"],
      ["Fazendo", "TODO"],
      [" Concluído ", "DONE"],
    ]);
    for (const name of ["Done", "feito", "PRONTO", "concluida"])
      expect(isDoneListName(name)).toBe(true);
    expect(isDoneListName("Quase pronto")).toBe(false);
  });
});

describe("cards", () => {
  test("keep their name, description, members, labels and exact dates", () => {
    const task = taskOf(parseFile(), IDS.plain);
    expect(task).toMatchObject({
      title: "Revisar o contrato de exemplo",
      description: "Texto em **markdown**.",
      assigneeSourceIds: [IDS.ana, IDS.bruno],
      labelSourceIds: [IDS.labelRed, IDS.labelNameless],
      startAt: "2026-01-08T15:00:00.000Z",
      dueAt: "2026-01-10T02:30:00.000Z",
      allDay: false,
      timezone: ZONE,
      authorSourceId: IDS.ana,
      createdAt: trelloIdTime(IDS.plain),
    });
  });

  test("keep the creator's name from the createCard action, even after they left the board", () => {
    const board = trelloBoard();
    const formerId = tid(900);
    board.actions = (board.actions ?? []).map((a) =>
      a.type === "createCard"
        ? {
            ...a,
            idMemberCreator: formerId,
            memberCreator: { id: formerId, fullName: "Carla Exemplo" },
          }
        : a,
    );
    const task = taskOf(
      parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
      IDS.plain,
    );
    expect(task.authorSourceId).toBe(formerId);
    expect(task.importedAuthor).toEqual({
      name: "Carla Exemplo",
      email: null,
      source: "trello",
    });
  });

  test("a title is cut in UTF-16 units, the destination's measure, never inside an emoji", () => {
    const board = trelloBoard();
    const card = board.cards?.find((c) => c.id === IDS.long);
    if (!card) throw new Error("fixture");
    card.name = "😀".repeat(300);
    const task = taskOf(
      parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
      IDS.long,
    );
    expect(task.title).toBe("😀".repeat(250));
    expect(task.title.length).toBe(TRELLO_TITLE_MAX);
    expect(task.description).toBe("😀".repeat(300));
  });

  test("a cut title that opens like a block reads back as typed, not as a heading or a list", () => {
    for (const start of ["# ", "- ", "1. ", "> ", "+ "]) {
      const board = trelloBoard();
      const card = board.cards?.find((c) => c.id === IDS.long);
      if (!card) throw new Error("fixture");
      card.name = `${start}${"x".repeat(TRELLO_TITLE_MAX)}`;
      const task = taskOf(
        parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
        IDS.long,
      );
      const tree = fromMarkdown(task.description ?? "", {
        extensions: [gfm()],
        mdastExtensions: GFM_MDAST_EXTENSIONS,
      });
      const first = tree.children[0];
      expect({ start, type: first?.type }).toEqual({
        start,
        type: "paragraph",
      });
      const text =
        first && "children" in first
          ? first.children.map((n) => ("value" in n ? n.value : "")).join("")
          : "";
      expect(text).toBe(card.name);
    }
  });

  test("read as days, each date is noon of its day in the run's zone", () => {
    const task = taskOf(parseFile({ datesAsDays: true }), IDS.plain);
    // NOTE: 02:30 UTC on the 10th is still the 9th in São Paulo.
    expect(task).toMatchObject({
      startAt: "2026-01-08T12:00:00-03:00",
      dueAt: "2026-01-09T12:00:00-03:00",
      allDay: true,
    });
  });

  test("a title over 500 characters is cut, the whole name kept atop the description", () => {
    const task = taskOf(parseFile(), IDS.long);
    expect(Array.from(task.title).length).toBe(TRELLO_TITLE_MAX);
    expect(task.description).toBe(`Título longo ${"x".repeat(600)}`);
    const exact = trelloBoard();
    const card = exact.cards?.find((c) => c.id === IDS.long);
    if (card) card.name = "y".repeat(TRELLO_TITLE_MAX);
    const kept = taskOf(
      parseTrelloBoard(exact, { zone: ZONE, mode: "file" }),
      IDS.long,
    );
    expect(kept.title).toBe("y".repeat(TRELLO_TITLE_MAX));
    expect(kept.description).toBeNull();
  });

  test("a long title's kept copy is text, not markdown, and an uploaded-background cover is a loss", () => {
    const board = trelloBoard();
    const card = board.cards?.find((c) => c.id === IDS.long);
    if (!card) throw new Error("fixture");
    card.name = `${"x".repeat(TRELLO_TITLE_MAX)} [literal](https://example.com) *a*`;
    card.cover = {
      idAttachment: null,
      color: null,
      idUploadedBackground: tid(950),
    };
    const model = parseTrelloBoard(board, { zone: ZONE, mode: "file" });
    expect(taskOf(model, IDS.long).description).toStartWith(
      `${"x".repeat(TRELLO_TITLE_MAX)} \\[literal\\](https://example.com) \\*a\\*`,
    );
    expect(lossesOf(model, "cover")).toContainEqual(
      expect.objectContaining({ sourceRef: `card:${IDS.long}` }),
    );
  });

  test("checklists become a task list under their heading, and an item's member and date are a loss", () => {
    const model = parseFile();
    expect(taskOf(model, IDS.checklist).description).toBe(
      "Antes da lista.\n\n### Passos\n- [x] Primeiro\n- [ ] Segundo",
    );
    expect(lossesOf(model, "checklist_item_details")).toEqual([
      expect.objectContaining({ sourceRef: `card:${IDS.checklist}` }),
    ]);
  });

  test("custom fields become a table at the end, and neutral fields", () => {
    const task = taskOf(parseFile(), IDS.attachments);
    expect(task.customFields).toEqual([
      { name: "Cliente", value: "Cliente | Exemplo" },
      { name: "Fase", value: "Piloto" },
      { name: "Aprovado", value: "sim" },
    ]);
    expect(
      task.description?.endsWith(
        "| Campo | Valor |\n| --- | --- |\n| Cliente | Cliente \\| Exemplo |\n| Fase | Piloto |\n| Aprovado | sim |",
      ),
    ).toBe(true);
  });
});

describe("what the board does not hold itself", () => {
  test("a board whose open lists are all done lists still gets an open status, first", () => {
    const board = trelloBoard();
    board.lists = [{ id: tid(800), name: "Concluído", closed: false, pos: 1 }];
    board.cards = (board.cards ?? []).map((c) => ({ ...c, idList: tid(800) }));
    const [workflow] = parseTrelloBoard(board, {
      zone: ZONE,
      mode: "file",
    }).workflows;
    expect(workflow?.statuses.map((s) => s.category)).toEqual(["TODO", "DONE"]);
  });

  test("a description keeps the indentation that makes it code, on the card and the board", () => {
    const board = trelloBoard();
    board.desc = "\n    # quadro\n";
    const card = board.cards?.find((c) => c.id === IDS.plain);
    if (!card) throw new Error("fixture");
    card.desc = "\n\n    # exemplo\n    fim  \n\n";
    const model = parseTrelloBoard(board, { zone: ZONE, mode: "file" });
    expect(taskOf(model, IDS.plain).description).toStartWith(
      "    # exemplo\n    fim",
    );
    expect(model.projects[0]?.description).toBe("    # quadro");
  });

  test("a description left inside a code fence gets it closed before the checklist", () => {
    const board = trelloBoard();
    const card = board.cards?.find((c) => c.id === IDS.checklist);
    if (!card) throw new Error("fixture");
    card.desc = "Antes.\n\n````js\nnotes\n```\nainda código";
    const task = taskOf(
      parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
      IDS.checklist,
    );
    expect(task.description).toStartWith(
      "Antes.\n\n````js\nnotes\n```\nainda código\n````\n\n",
    );
  });

  // NOTE: Parsed, this shape blocks for seconds (the review measured 12 s); the test's own timeout is
  // what catches a guard that went missing.
  test("a description past the renderer's complexity limits is kept as is, and never parsed", () => {
    const board = trelloBoard();
    const card = board.cards?.find((c) => c.id === IDS.checklist);
    if (!card) throw new Error("fixture");
    // NOTE: An open fence too, so the guard shows in the result: past the limits no closer is added,
    // since the viewer shows such a text plain and the fence swallows nothing there.
    card.desc = `\`\`\`\n${"- ".repeat(4000)}x`;
    const task = taskOf(
      parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
      IDS.checklist,
    );
    expect(task.description).toStartWith(
      `\`\`\`\n${"- ".repeat(4000)}x\n\n### `,
    );
    expect(markdownTooComplexToRender(card.desc)).toBe(true);
  });

  test("a description left inside an HTML comment or a <pre> gets it closed before the checklist", () => {
    for (const desc of ["Antes.\n\n<!-- rascunho", "<pre>\ncódigo"]) {
      const board = trelloBoard();
      const card = board.cards?.find((c) => c.id === IDS.checklist);
      if (!card) throw new Error("fixture");
      card.desc = desc;
      const task = taskOf(
        parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
        IDS.checklist,
      );
      const tree = fromMarkdown(task.description ?? "", {
        extensions: [gfm()],
        mdastExtensions: GFM_MDAST_EXTENSIONS,
      });
      expect(tree.children.map((n) => n.type).slice(-2)).toEqual([
        "heading",
        "list",
      ]);
    }
  });

  test("a fence already closed inside a list gets no second closer", () => {
    const board = trelloBoard();
    const card = board.cards?.find((c) => c.id === IDS.checklist);
    if (!card) throw new Error("fixture");
    card.desc = "- ~~~js\n  código\n  ~~~";
    const task = taskOf(
      parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
      IDS.checklist,
    );
    expect(task.description).toStartWith("- ~~~js\n  código\n  ~~~\n\n### ");
    const tree = fromMarkdown(task.description ?? "", {
      extensions: [gfm()],
      mdastExtensions: GFM_MDAST_EXTENSIONS,
    });
    expect(tree.children.map((n) => n.type)).toEqual([
      "list",
      "heading",
      "list",
    ]);
  });

  test("a checklist item over several lines stays inside its item, fence closed", () => {
    const board = trelloBoard();
    const list = board.checklists?.[0];
    const first = list?.checkItems?.[0];
    if (!list || !first) throw new Error("fixture");
    first.name = "primeiro\n\n**segundo**\n\n```js\ncódigo";
    const model = parseTrelloBoard(board, { zone: ZONE, mode: "file" });
    const task = taskOf(model, list.idCard);
    const tree = fromMarkdown(task.description ?? "", {
      extensions: [gfm()],
      mdastExtensions: GFM_MDAST_EXTENSIONS,
    });
    const listNode = tree.children.find((n) => n.type === "list");
    expect(
      listNode && "children" in listNode ? listNode.children.length : 0,
    ).toBe(list.checkItems?.length ?? 0);
    expect(tree.children.some((n) => n.type === "code")).toBe(false);
    const item =
      listNode && "children" in listNode ? listNode.children[0] : null;
    expect(
      item && "children" in item ? item.children.map((n) => n.type) : [],
    ).toEqual(["paragraph", "paragraph", "code"]);
  });

  test("a former member who authored a comment can be mapped, and is no member of the project", () => {
    const board = trelloBoard();
    const formerId = tid(901);
    board.actions = [
      ...(board.actions ?? []),
      {
        id: tid(902),
        type: "commentCard",
        date: "2026-01-07T10:00:00.000Z",
        idMemberCreator: formerId,
        memberCreator: {
          id: formerId,
          username: "dorinha",
          fullName: "Dora Exemplo",
        },
        data: { text: "Comentário antigo", card: { id: IDS.plain } },
      },
    ];
    const model = parseTrelloBoard(board, { zone: ZONE, mode: "file" });
    expect(model.people).toContainEqual({
      sourceId: formerId,
      name: "Dora Exemplo",
      email: null,
      handleHint: "dorinha",
      avatarUrl: null,
    });
    expect(model.people.filter((p) => p.sourceId === formerId)).toHaveLength(1);
    expect(model.projects[0]?.memberSourceIds).not.toContain(formerId);
  });
});

describe("text that is data, not markdown", () => {
  test("a field value or a file name reads back as typed: a backslash before a pipe, emphasis, brackets", () => {
    const board = trelloBoard();
    const card = board.cards?.find((c) => c.id === IDS.attachments);
    if (!card?.attachments || !card.customFieldItems)
      throw new Error("fixture");
    card.customFieldItems[0] = {
      idCustomField: IDS.fieldDefText,
      value: { text: "esquerda\\|direita *negrito* &copy; &#65;" },
    };
    const link = card.attachments.find((a) => a.id === IDS.link);
    if (!link) throw new Error("fixture");
    link.name = "relatório].pdf";
    link.url = "https://example.com/a (1).pdf?file=manual&copy;=2&x=a\\b";
    const task = taskOf(
      parseTrelloBoard(board, { zone: ZONE, mode: "file" }),
      IDS.attachments,
    );
    expect(task.description).toContain(
      "| Cliente | esquerda\\\\\\|direita \\*negrito\\* \\&copy; \\&#65; |",
    );
    expect(task.description).toContain(
      "- [relatório\\].pdf](https://example.com/a%20%281%29.pdf?file=manual\\&copy;=2\\&x=a\\\\b)",
    );
    // NOTE: And as the app's parser reads it: the text it renders is the text Trello had.
    const texts: string[] = [];
    const walk = (node: {
      type: string;
      value?: string;
      children?: unknown[];
    }) => {
      if (node.type === "text" && node.value) texts.push(node.value);
      for (const child of node.children ?? []) walk(child as typeof node);
    };
    walk(
      fromMarkdown(task.description ?? "", {
        extensions: [gfm()],
        mdastExtensions: GFM_MDAST_EXTENSIONS,
      }),
    );
    const rendered = texts.join("");
    const urls: string[] = [];
    const links = (node: {
      type: string;
      url?: string;
      children?: unknown[];
    }) => {
      if (node.type === "link" && node.url) urls.push(node.url);
      for (const child of node.children ?? []) links(child as typeof node);
    };
    links(
      fromMarkdown(task.description ?? "", {
        extensions: [gfm()],
        mdastExtensions: GFM_MDAST_EXTENSIONS,
      }),
    );
    expect(urls).toContain(
      "https://example.com/a%20%281%29.pdf?file=manual&copy;=2&x=a\\b",
    );
    expect(rendered).toContain("esquerda\\|direita *negrito* &copy; &#65;");
    expect(rendered).toContain("relatório].pdf");
  });
});

describe("labels", () => {
  test("keep their name, or are titled after their colour, on our palette", () => {
    expect(parseFile().labels).toEqual([
      { sourceId: IDS.labelRed, title: "urgente", color: "#ef4444" },
      { sourceId: IDS.labelNameless, title: "céu", color: "#14b8a6" },
      { sourceId: IDS.labelBlackDark, title: "preto", color: null },
    ]);
  });
});

describe("attachments", () => {
  test("in file mode an upload stays a link and is a loss; through the API it is a file to fetch", () => {
    const file = parseFile();
    expect(file.attachments).toEqual([]);
    expect(taskOf(file, IDS.attachments).description).toContain(
      "- [nota.txt](https://trello.com/1/cards/",
    );
    expect(lossesOf(file, "attachment_needs_api")).toHaveLength(1);
    const api = parseFile({ mode: "api", comments: [] });
    expect(api.attachments).toEqual([
      expect.objectContaining({
        sourceId: IDS.upload,
        taskSourceId: IDS.attachments,
        fileName: "nota.txt",
        bytes: expect.objectContaining({ kind: "url", withCredential: true }),
      }),
    ]);
    expect(lossesOf(api, "attachment_needs_api")).toEqual([]);
  });

  test("a link goes to a Links section; a link to another imported card is a RELATED link", () => {
    const model = parseFile();
    const description = taskOf(model, IDS.attachments).description ?? "";
    expect(description).toContain("### Links\n");
    expect(description).toContain(
      "- [Site de exemplo](https://example.com/pagina)",
    );
    expect(description).not.toContain("Outro cartão");
    expect(model.links).toEqual([
      {
        fromType: "task",
        fromSourceId: IDS.attachments,
        toType: "task",
        toSourceId: IDS.linked,
        kind: "RELATED",
      },
    ]);
  });
});

describe("comments", () => {
  test("come from commentCard actions, with their author and edit time", () => {
    const comments = parseFile().comments;
    expect(comments).toEqual([
      expect.objectContaining({
        sourceId: IDS.comment1,
        entityType: "task",
        entitySourceId: IDS.plain,
        authorSourceId: IDS.bruno,
        body: "Comentário de **exemplo**.",
        importedAuthor: {
          name: "Bruno Exemplo",
          email: null,
          source: "trello",
        },
      }),
      expect.objectContaining({
        sourceId: IDS.comment2,
        editedAt: "2026-01-07T11:00:00.000Z",
      }),
    ]);
  });

  test("a file at the cap of 1000 actions warns that older comments may be missing; 999 does not", () => {
    const at = parseTrelloBoard(
      trelloBoard({ actions: TRELLO_FILE_ACTION_CAP }),
      { zone: ZONE, mode: "file" },
    );
    const below = parseTrelloBoard(
      trelloBoard({ actions: TRELLO_FILE_ACTION_CAP - 1 }),
      { zone: ZONE, mode: "file" },
    );
    expect(lossesOf(at, "comments_truncated")).toHaveLength(1);
    expect(lossesOf(below, "comments_truncated")).toHaveLength(0);
  });

  test("through the API the reader's comments are the comments, and nothing is truncated", () => {
    const board = trelloBoard({ actions: 1500 });
    const model = parseTrelloBoard(board, {
      zone: ZONE,
      mode: "api",
      comments: [
        {
          id: tid(70),
          type: "commentCard",
          date: "2025-12-01T10:00:00.000Z",
          memberCreator: { id: IDS.ana, fullName: "Ana Exemplo" },
          data: { text: "Antigo, fora do arquivo.", card: { id: IDS.plain } },
        },
      ],
    });
    expect(model.comments.map((c) => c.sourceId)).toEqual([tid(70)]);
    expect(lossesOf(model, "comments_truncated")).toEqual([]);
  });
});

describe("archived cards", () => {
  test("are left out by default, each named as a loss", () => {
    const model = parseFile();
    const ids = model.tasks.map((t) => t.sourceId);
    expect(ids).not.toContain(IDS.archived);
    expect(ids).not.toContain(IDS.inArchivedList);
    expect(
      lossesOf(model, "archived_left_out")
        .map((l) => l.sourceRef)
        .sort(),
    ).toEqual([`card:${IDS.archived}`, `card:${IDS.inArchivedList}`].sort());
  });

  test("with the option they come in a CANCELED status Arquivado", () => {
    const model = parseFile({ includeArchived: true });
    const statuses = model.workflows[0]?.statuses ?? [];
    const archivedStatus = statuses.at(-1)?.sourceId ?? "missing";
    expect(statuses.at(-1)).toMatchObject({
      name: "Arquivado",
      category: "CANCELED",
    });
    expect(taskOf(model, IDS.archived).statusSourceId).toBe(archivedStatus);
    expect(taskOf(model, IDS.inArchivedList).statusSourceId).toBe(
      archivedStatus,
    );
    expect(lossesOf(model, "archived_left_out")).toEqual([]);
  });
});

describe("what does not come over", () => {
  test("votes, stickers, cover, location and power-up data are each a loss of their card", () => {
    const model = parseFile();
    for (const kind of [
      "votes",
      "stickers",
      "cover",
      "location",
      "plugin_data",
    ]) {
      expect({
        kind,
        losses: lossesOf(model, kind).map((l) => l.sourceRef),
      }).toEqual({
        kind,
        losses: [`card:${IDS.extras}`],
      });
    }
  });

  test("recurrence is named once for the board, and the activity history once when there is some", () => {
    const model = parseFile();
    expect(lossesOf(model, "recurrence")).toHaveLength(1);
    expect(lossesOf(model, "activity_history")).toHaveLength(0);
    const board = trelloBoard();
    board.actions = [
      ...(board.actions ?? []),
      {
        id: tid(960),
        type: "updateCard",
        date: "2026-01-07T10:00:00.000Z",
        data: { card: { id: IDS.plain } },
      },
      {
        id: tid(961),
        type: "updateCard",
        date: "2026-01-07T11:00:00.000Z",
        data: { card: { id: IDS.extras } },
      },
    ];
    const withHistory = parseTrelloBoard(board, { zone: ZONE, mode: "file" });
    expect(lossesOf(withHistory, "activity_history")).toHaveLength(1);
    expect(
      lossesOf(
        parseTrelloBoard(trelloBoard(), {
          zone: ZONE,
          mode: "api",
          comments: [],
        }),
        "activity_history",
      ),
    ).toHaveLength(1);
  });

  test("a card marked done in a list that is not done comes open, with a loss", () => {
    const model = parseFile();
    expect(taskOf(model, IDS.dueComplete).doneAt).toBeNull();
    expect(
      lossesOf(model, "due_complete_mismatch").map((l) => l.sourceRef),
    ).toEqual([`card:${IDS.dueComplete}`]);
  });

  test("a card in a done list is done, with no mismatch", () => {
    const board = trelloBoard();
    board.lists?.push({ id: tid(13), name: "Feito", pos: 4 });
    const card = board.cards?.find((c) => c.id === IDS.dueComplete);
    if (card) card.idList = tid(13);
    const model = parseTrelloBoard(board, { zone: ZONE, mode: "file" });
    expect(taskOf(model, IDS.dueComplete).doneAt).not.toBeNull();
    expect(lossesOf(model, "due_complete_mismatch")).toEqual([]);
  });
});

test("the same bytes give the same model", () => {
  const bytes = JSON.stringify(trelloBoard());
  const a = parseTrelloBoard(JSON.parse(bytes), { zone: ZONE, mode: "file" });
  const b = parseTrelloBoard(JSON.parse(bytes), { zone: ZONE, mode: "file" });
  expect(a).toEqual(b);
});
