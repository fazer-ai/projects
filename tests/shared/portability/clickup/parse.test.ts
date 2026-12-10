import { describe, expect, test } from "bun:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  CLICKUP_ZONE,
  CU,
  clickUpCsv,
  clickUpWorkspace,
  csvRows,
  USERS,
} from "@/../scripts/portability/clickup-fixtures";
import {
  checklistMarkdown,
  commentMarkdown,
  plainTextMarkdown,
} from "@/shared/portability/clickup/markdown";
import {
  ClickUpCsvError,
  clickUpCategory,
  clickUpDate,
  clickUpPriority,
  parseClickUpCsv,
  parseClickUpWorkspace,
} from "@/shared/portability/clickup/parse";
import type { NeutralModel } from "@/shared/portability/neutral";

const parse = (read = clickUpWorkspace()) =>
  parseClickUpWorkspace(read, { zone: CLICKUP_ZONE });

const taskOf = (model: NeutralModel, id: string) => {
  const task = model.tasks.find((t) => t.sourceId === id);
  if (!task) throw new Error(`no task ${id}`);
  return task;
};
const lossesOf = (model: NeutralModel, kind: string) =>
  model.losses.filter((l) => l.kind === kind);
const statusOf = (model: NeutralModel, statusSourceId: string) =>
  model.workflows
    .flatMap((w) => w.statuses.map((s) => ({ ...s, workflow: w.sourceId })))
    .find((s) => s.sourceId === statusSourceId);

describe("ClickUp API: the project tree (6.2, Space, Folder, List)", () => {
  test("a Space at the top, its Folders below, their Lists below those, a loose List under its Space", () => {
    const model = parse();
    const project = (id: string) =>
      model.projects.find((p) => p.sourceId === id);
    expect(project(`space:${CU.space}`)?.parentSourceId).toBeNull();
    expect(project(`folder:${CU.folder}`)?.parentSourceId).toBe(
      `space:${CU.space}`,
    );
    expect(project(`list:${CU.listSprint}`)?.parentSourceId).toBe(
      `folder:${CU.folder}`,
    );
    expect(project(`list:${CU.listIdeas}`)?.parentSourceId).toBe(
      `space:${CU.space}`,
    );
    expect(project(`list:${CU.listSprint}`)?.description).toBe(
      "Lista do **sprint**",
    );
    expect(project(`folder:${CU.hiddenFolder}`)).toBeUndefined();
    expect(project(`space:${CU.space}`)?.memberSourceIds).toEqual([
      String(USERS.ana.id),
    ]);
  });

  test("every task sits in its List's project", () => {
    const model = parse();
    expect(taskOf(model, CU.full).projectSourceId).toBe(
      `list:${CU.listSprint}`,
    );
    expect(taskOf(model, CU.done).projectSourceId).toBe(`list:${CU.listIdeas}`);
  });
});

describe("ClickUp API: statuses into workflows (6.2)", () => {
  test("one workflow per distinct ordered set of statuses, shared by every project that has it", () => {
    const model = parse();
    const wf = (id: string) =>
      model.projects.find((p) => p.sourceId === id)?.workflowSourceId;
    expect(wf(`space:${CU.space}`)).toBe(wf(`folder:${CU.folder}`));
    expect(wf(`list:${CU.listSprint}`)).toBe(wf(`space:${CU.space}`));
    expect(wf(`list:${CU.listIdeas}`)).not.toBe(wf(`space:${CU.space}`));
    expect(model.workflows).toHaveLength(2);
  });

  test("a workflow and its statuses keep their ids whatever order they are met in", () => {
    const ids = (model: NeutralModel) =>
      Object.fromEntries(
        model.projects.map((p) => [p.sourceId, p.workflowSourceId] as const),
      );
    const read = clickUpWorkspace();
    const reversed = clickUpWorkspace();
    const space = reversed.spaces[0];
    if (space) space.lists.reverse();
    reversed.tasks.reverse();
    const a = parse(read);
    const b = parse(reversed);
    expect(ids(b)).toEqual(ids(a));
    expect(
      Object.fromEntries(b.tasks.map((t) => [t.sourceId, t.statusSourceId])),
    ).toEqual(
      Object.fromEntries(a.tasks.map((t) => [t.sourceId, t.statusSourceId])),
    );
  });

  test("two Lists that differ only in status colors keep their own colors, in any order", () => {
    const recolored = (reverse: boolean) => {
      const read = clickUpWorkspace();
      const space = read.spaces[0];
      const sprint = space?.lists.find((l) => l.list.id === CU.listSprint);
      const ideas = space?.lists.find((l) => l.list.id === CU.listIdeas);
      if (sprint && ideas) {
        sprint.list.statuses = ideas.list.statuses?.map((st) => ({
          ...st,
          color: "#112233",
        }));
        // NOTE: Every task in a status both Lists list, so the two sets differ only in colors.
        for (const task of read.tasks)
          task.status = { status: "backlog", type: "open" };
      }
      if (reverse) space?.lists.reverse();
      return parse(read);
    };
    for (const m of [recolored(false), recolored(true)]) {
      const colors = (list: string) =>
        m.workflows
          .find(
            (w) =>
              w.sourceId ===
              m.projects.find((p) => p.sourceId === list)?.workflowSourceId,
          )
          ?.statuses.map((st) => st.color);
      expect(colors(`list:${CU.listSprint}`)).toEqual([
        "#112233",
        "#112233",
        "#112233",
        "#112233",
      ]);
      expect(colors(`list:${CU.listIdeas}`)).toEqual([
        "#aaaaaa",
        "#ffcc00",
        "#00aa00",
        "#008800",
      ]);
    }
  });

  test("a status added because the List has no DONE never takes over a source status of the same name", () => {
    const read = clickUpWorkspace();
    const ideas = read.spaces[0]?.lists.find((l) => l.list.id === CU.listIdeas);
    if (ideas)
      ideas.list.statuses = [
        { status: "a fazer", type: "open", orderindex: 0 },
        { status: "Concluída", type: "custom", orderindex: 1 },
      ];
    for (const task of read.tasks)
      if (task.list?.id === CU.listIdeas)
        task.status = { status: "Concluída", type: "custom", orderindex: 1 };
    const model = parse(read);
    const task = taskOf(model, CU.done);
    expect(statusOf(model, task.statusSourceId)?.category).toBe("IN_PROGRESS");
    expect(task.doneAt ?? null).toBeNull();
    const statuses = model.workflows.find(
      (w) => w.sourceId === statusOf(model, task.statusSourceId)?.workflow,
    )?.statuses;
    expect(statuses?.map((st) => [st.name, st.category])).toEqual([
      ["a fazer", "TODO"],
      ["Concluída", "IN_PROGRESS"],
      ["Concluída (2)", "DONE"],
    ]);
  });

  test("statuses a List does not list keep their ids whichever task carries them first", () => {
    const withExtras = () => {
      const read = clickUpWorkspace();
      for (const task of read.tasks)
        if (task.id === CU.sub)
          task.status = { status: "Bloqueado", type: "custom", orderindex: 3 };
        else if (task.id === CU.subSub)
          task.status = { status: "Aguardando", type: "custom", orderindex: 4 };
      return read;
    };
    const a = parse(withExtras());
    const reversed = withExtras();
    reversed.tasks.reverse();
    const b = parse(reversed);
    const statusIds = (m: NeutralModel) =>
      Object.fromEntries(m.tasks.map((t) => [t.sourceId, t.statusSourceId]));
    expect(statusIds(b)).toEqual(statusIds(a));
  });

  test("open is TODO, custom IN_PROGRESS, done and closed DONE, in ClickUp's order", () => {
    const model = parse();
    const ideas = model.workflows.find(
      (w) =>
        w.sourceId ===
        model.projects.find((p) => p.sourceId === `list:${CU.listIdeas}`)
          ?.workflowSourceId,
    );
    expect(ideas?.statuses.map((s) => [s.name, s.category])).toEqual([
      ["backlog", "TODO"],
      ["review", "IN_PROGRESS"],
      ["done", "DONE"],
      ["closed", "DONE"],
      ["Renomeado", "IN_PROGRESS"],
    ]);
    expect(clickUpCategory({ status: "x", type: "closed" })).toBe("DONE");
  });

  test("a task whose status its List no longer lists keeps it, added to that List's workflow", () => {
    const model = parse();
    expect(statusOf(model, taskOf(model, CU.plain).statusSourceId)?.name).toBe(
      "Renomeado",
    );
  });

  test("a set without an open or a done status gets them, so the plan accepts the workflow", () => {
    const read = clickUpWorkspace();
    const list = read.spaces[0]?.lists[1]?.list;
    if (list)
      list.statuses = [{ status: "doing", type: "custom", orderindex: 0 }];
    read.tasks = read.tasks.filter((t) => t.list?.id !== CU.listIdeas);
    const model = parse(read);
    const wf = model.workflows.find(
      (w) =>
        w.sourceId ===
        model.projects.find((p) => p.sourceId === `list:${CU.listIdeas}`)
          ?.workflowSourceId,
    );
    expect(wf?.statuses.map((s) => s.category)).toEqual([
      "TODO",
      "IN_PROGRESS",
      "DONE",
    ]);
  });
});

describe("ClickUp API: a task's fields (6.2)", () => {
  test("title and markdown_description; text_content, escaped, when there is no markdown", () => {
    const model = parse();
    expect(taskOf(model, CU.full).title).toBe("Tarefa com tudo");
    expect(taskOf(model, CU.full).description).toStartWith(
      "Descrição em **markdown**.\n\n- item",
    );
    expect(taskOf(model, CU.plain).description).toBe(
      "\\# não é título\\\nsegunda linha",
    );
  });

  test("a title over 500 is cut, with the whole name at the top of the description", () => {
    const task = taskOf(parse(), CU.long);
    expect(task.title.length).toBe(500);
    expect(task.description).toStartWith("Título comprido Título");
    expect(task.description).toEndWith("fim");
  });

  test("urgent, high, normal and low are 4, 3, 2 and 1; none is 0", () => {
    const model = parse();
    expect(
      [CU.full, CU.waits, CU.sub, CU.done, CU.plain].map(
        (id) => taskOf(model, id).priority,
      ),
    ).toEqual([4, 3, 2, 1, 0]);
    expect(clickUpPriority("URGENT")).toBe(4);
    expect(clickUpPriority("4")).toBe(1);
    expect(clickUpPriority({ id: "2" })).toBe(3);
    expect(clickUpPriority({ id: "1" })).toBe(4);
    for (const name of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
    ])
      expect(clickUpPriority(name)).toBe(0);
    expect(clickUpPriority("1")).toBe(4);
  });

  test("dates with their time flag are exact instants", () => {
    const task = taskOf(parse(), CU.full);
    expect(task.startAt).toBe("2026-02-02T13:30:00.000Z");
    expect(task.dueAt).toBe("2026-02-10T18:45:00.000Z");
    expect(task.allDay).toBe(false);
    expect(task.timezone).toBe(CLICKUP_ZONE);
  });

  test("a date with no flag at exactly 04:00 in the run's zone is ClickUp's no-time default, a whole day", () => {
    const task = taskOf(parse(), CU.waits);
    expect(task.allDay).toBe(true);
    expect(task.dueAt).toBe("2026-02-12T12:00:00-03:00");
    expect(
      clickUpDate(Date.parse("2026-02-12T07:00:01Z"), undefined, CLICKUP_ZONE)
        ?.kind,
    ).toBe("instant");
    expect(
      clickUpDate(Date.parse("2026-02-12T07:00:00Z"), true, CLICKUP_ZONE)?.kind,
    ).toBe("instant");
    expect(
      clickUpDate(
        Date.parse("2026-02-12T07:00:00.500Z"),
        undefined,
        CLICKUP_ZONE,
      )?.kind,
    ).toBe("instant");
    expect(
      clickUpDate(Date.parse("2026-02-12T18:00:00Z"), false, CLICKUP_ZONE),
    ).toEqual({
      kind: "day",
      date: "2026-02-12",
    });
  });

  test("a day and an instant on one task become two instants, with the loss of precision", () => {
    const model = parse();
    const task = taskOf(model, CU.plain);
    expect(task.allDay).toBe(false);
    expect(task.startAt).toBe("2026-02-12T12:00:00-03:00");
    expect(lossesOf(model, "date_precision").map((l) => l.sourceRef)).toEqual([
      `task:${CU.plain}`,
    ]);
  });

  test("a task in a DONE status carries when it was done", () => {
    const model = parse();
    expect(taskOf(model, CU.done).doneAt).toBe("2026-02-11T15:00:00.000Z");
    expect(taskOf(model, CU.full).doneAt).toBeNull();
  });

  test("assignees and watchers by their ClickUp id; group assignees are a loss", () => {
    const model = parse();
    const task = taskOf(model, CU.full);
    expect(task.assigneeSourceIds).toEqual([String(USERS.ana.id)]);
    expect(task.watcherSourceIds).toEqual([String(USERS.bruno.id)]);
    expect(lossesOf(model, "group_assignees").map((l) => l.sourceRef)).toEqual([
      `task:${CU.full}`,
    ]);
  });

  test("tags are labels, one per name, with tag_bg as the colour when it is one", () => {
    const model = parse();
    expect(model.labels).toEqual([
      { sourceId: "tag:bug", title: "bug", color: "#e50000" },
      { sourceId: "tag:front", title: "front", color: null },
    ]);
    expect(taskOf(model, CU.full).labelSourceIds).toEqual([
      "tag:bug",
      "tag:front",
    ]);
  });

  test("checklists are a task list in the description, nested and ticked; an item's assignee is a loss", () => {
    const model = parse();
    expect(taskOf(model, CU.full).description).toContain(
      "### Lançamento\n- [x] Revisar \\*texto\\*\n  - [ ] Ortografia\n- [ ] Publicar",
    );
    expect(lossesOf(model, "checklist_item_details")).toHaveLength(1);
  });

  test("custom fields, time estimate, time spent and points are a table at the end, escaped", () => {
    const task = taskOf(parse(), CU.full);
    expect(task.description).toEndWith(
      [
        "| Campo | Valor |",
        "| --- | --- |",
        "| Cliente | Loja \\| Exemplo |",
        "| Etapa | Execução |",
        "| Aprovado | sim |",
        "| Canais | E-mail, Site |",
        "| Revisor | Bruno Exemplo |",
        "| Estimativa de tempo | 2h 30m |",
        "| Tempo gasto | 1h |",
        "| Pontos | 3 |",
      ].join("\n"),
    );
    expect(task.customFields.map((f) => f.name)).not.toContain("Vazio");
  });

  test("the creator is the author, with name and e-mail kept for when nobody maps them", () => {
    const task = taskOf(parse(), CU.full);
    expect(task.authorSourceId).toBe(String(USERS.ana.id));
    expect(task.importedAuthor).toEqual({
      name: "Ana Exemplo",
      email: "ana@example.com",
      source: "clickup",
    });
    expect(task.createdAt).toBe("2026-01-05T12:00:00.000Z");
  });
});

describe("ClickUp API: relations (6.2)", () => {
  test("parent is SUBTASK_OF, nested subtasks included", () => {
    const links = parse().links.filter((l) => l.kind === "SUBTASK_OF");
    expect(links.map((l) => [l.fromSourceId, l.toSourceId])).toEqual([
      [CU.sub, CU.full],
      [CU.subSub, CU.sub],
    ]);
  });

  test("a dependency is BLOCKS from the task depended on to the one that waits, once though both carry it", () => {
    const links = parse().links.filter((l) => l.kind === "BLOCKS");
    expect(links.map((l) => [l.fromSourceId, l.toSourceId])).toEqual([
      [CU.full, CU.waits],
    ]);
  });

  test("linked_tasks are RELATED, once per pair", () => {
    const links = parse().links.filter((l) => l.kind === "RELATED");
    expect(links.map((l) => [l.fromSourceId, l.toSourceId])).toEqual([
      [CU.full, CU.plain],
    ]);
  });

  test("a relation to a task that did not come over is not written and is a loss once; its parent missing is its own loss", () => {
    const read = clickUpWorkspace();
    read.tasks = read.tasks.filter((t) => t.id !== CU.full);
    const model = parse(read);
    expect(
      model.links.some(
        (l) => l.fromSourceId === CU.full || l.toSourceId === CU.full,
      ),
    ).toBe(false);
    expect(
      lossesOf(model, "parent_not_imported").map((l) => l.sourceRef),
    ).toEqual([`task:${CU.sub}`]);
    expect(
      lossesOf(model, "link_not_imported")
        .map((l) => [l.sourceRef, l.detail.includes(CU.full)])
        .sort(),
    ).toEqual(
      [
        [`task:${CU.plain}`, true],
        [`task:${CU.waits}`, true],
      ].sort(),
    );
  });
});

describe("ClickUp API: comments and replies (6.2)", () => {
  test("rich segments become markdown; a reply sits under its comment", () => {
    const model = parse();
    const comment = model.comments.find((c) => c.sourceId === CU.comment1);
    expect(comment?.body).toBe(
      "Olá **mundo**, veja [o site](https://example.com/a%20b) e @Bruno Exemplo\n\n- primeiro\n- segundo",
    );
    expect(comment?.parentSourceId).toBeNull();
    const reply = model.comments.find((c) => c.sourceId === CU.reply1);
    expect(reply?.parentSourceId).toBe(CU.comment1);
    expect(reply?.entitySourceId).toBe(CU.full);
    expect(reply?.createdAt).toBe("2026-01-20T10:02:00.000Z");
  });

  test("comment_text is the fallback; an assigned comment loses the assignment", () => {
    const model = parse();
    expect(model.comments.find((c) => c.sourceId === CU.comment2)?.body).toBe(
      "Atribuído ao Bruno",
    );
    expect(
      lossesOf(model, "comment_assignment").map((l) => l.sourceRef),
    ).toEqual([`comment:${CU.comment2}`]);
  });

  test("segments are escaped: what the person typed reads back as typed", () => {
    expect(commentMarkdown([{ text: "1. *não* é lista <b>\n" }])).toBe(
      "1\\. \\*não\\* é lista \\<b\\>",
    );
    expect(commentMarkdown([{ text: "a`b", attributes: { code: true } }])).toBe(
      "``a`b``",
    );
    expect(
      commentMarkdown([
        { text: "x = 1" },
        { text: "\n", attributes: { "code-block": true } },
      ]),
    ).toBe("```\nx = 1\n```");
    expect(commentMarkdown([])).toBeNull();
    expect(
      commentMarkdown([
        { text: "file" },
        { text: "name", attributes: { italic: true } },
        { text: ".txt" },
      ]),
    ).toBe("file*name*.txt");
    expect(
      commentMarkdown([
        { text: "a", attributes: { bold: true } },
        { text: "b", attributes: { bold: true, italic: true } },
        { text: " c", attributes: { bold: true } },
      ]),
    ).toBe("**a*b* c**");
    expect(
      commentMarkdown([
        { text: "fim.", attributes: { bold: true } },
        { text: "depois" },
      ]),
    ).toBe("fim.depois");
    expect(
      commentMarkdown([
        { text: "Ótimo " },
        { type: "emoticon", emoticon: { code: "1f44d" } },
      ]),
    ).toBe("Ótimo 👍");
    expect(
      commentMarkdown([{ text: "veja " }, { type: "attachment" }]),
    ).toBeNull();
  });
});

// NOTE: The text of each block of a markdown document as the GFM parser reads it back, so a test can
// say "every line came over as written" without naming the markdown that does it.
type MdNode = { type: string; value?: string; children?: MdNode[] };
const textOf = (node: MdNode): string =>
  node.type === "break"
    ? "\n"
    : node.type === "text" || node.type === "inlineCode"
      ? (node.value ?? "")
      : (node.children ?? []).map(textOf).join("");
function blockTexts(markdown: string): string[] {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as MdNode;
  const out: string[] = [];
  const walk = (node: MdNode) => {
    if (["paragraph", "heading", "code"].includes(node.type))
      out.push(node.type === "code" ? (node.value ?? "") : textOf(node));
    else if (node.type === "thematicBreak") out.push("<hr>");
    else for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return out;
}

describe("ClickUp comments and checklists read back as written (6.2)", () => {
  const TRICKY = [
    "---",
    "# release",
    "1. install",
    "alpha #",
    "    indented",
    "> quoted",
    "* star",
    "+ plus",
  ];
  const BLOCKS = [
    {},
    { list: { list: "bullet" } },
    { list: { list: "ordered" } },
    { list: { list: "checked" } },
    { header: 2 },
    { blockquote: true },
  ];

  test("a text ending in ! before a link stays text and a link, never an image", () => {
    const markdown =
      commentMarkdown([
        { text: "veja!" },
        { text: "importante", attributes: { link: "https://example.com" } },
        { text: "\n" },
      ]) ?? "";
    const tree = fromMarkdown(markdown, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }) as MdNode;
    const types: string[] = [];
    const walk = (node: MdNode) => {
      types.push(node.type);
      for (const child of node.children ?? []) walk(child);
    };
    walk(tree);
    expect(types).toContain("link");
    expect(types).not.toContain("image");
    expect(blockTexts(markdown)).toEqual(["veja!importante"]);
  });

  test("a ! before a bold link stays text when the line falls back to plain, and code segments side by side are one span", () => {
    const typesOf = (markdown: string) => {
      const tree = fromMarkdown(markdown, {
        extensions: [gfm()],
        mdastExtensions: [gfmFromMarkdown()],
      }) as MdNode;
      const types: string[] = [];
      const walk = (node: MdNode) => {
        types.push(node.type);
        for (const child of node.children ?? []) walk(child);
      };
      walk(tree);
      return types;
    };
    const fallback =
      commentMarkdown([
        { text: "wow!" },
        {
          text: "link",
          attributes: { bold: true, link: "https://example.com" },
        },
        { text: "after" },
      ]) ?? "";
    expect(typesOf(fallback)).toContain("link");
    expect(typesOf(fallback)).not.toContain("image");
    expect(blockTexts(fallback)).toEqual(["wow!linkafter"]);
    for (const attributes of [{ code: true }, { code: true, bold: true }]) {
      const code =
        commentMarkdown([
          { text: "foo", attributes },
          { text: "bar", attributes },
        ]) ?? "";
      expect(blockTexts(code)).toEqual(["foobar"]);
      expect(typesOf(code).filter((t) => t === "inlineCode")).toHaveLength(1);
    }
    const mixed =
      commentMarkdown([
        { text: "foo", attributes: { code: true } },
        { text: "bar", attributes: { code: true, bold: true } },
        { text: "baz" },
      ]) ?? "";
    expect(blockTexts(mixed)).toEqual(["foobarbaz"]);
  });

  test("plain text keeps each line's indentation and reads back as typed", () => {
    const text = "    first indented\nif ready:\n    run()\n\t- tab";
    const markdown = plainTextMarkdown(text) ?? "";
    expect(blockTexts(markdown)).toEqual([text]);
  });

  test("every line's text, in every kind of block, is what ClickUp had", () => {
    for (const attributes of BLOCKS)
      for (const line of TRICKY) {
        const markdown = commentMarkdown([
          { text: line },
          { text: "\n", attributes },
        ]);
        expect([markdown, blockTexts(markdown ?? "")]).toEqual([
          markdown,
          [line],
        ]);
      }
  });

  test("inline code keeps the spaces at its ends", () => {
    const markdown = commentMarkdown([
      { text: " foo ", attributes: { code: true } },
    ]);
    expect(blockTexts(markdown ?? "")).toEqual([" foo "]);
  });

  test("a checklist item and its title are plain text, kept as written", () => {
    const markdown = checklistMarkdown([
      {
        id: "c",
        name: "Etapa #",
        items: TRICKY.map((name, i) => ({ id: `i${i}`, name, orderindex: i })),
      },
    ]);
    expect(blockTexts(markdown ?? "")).toEqual([
      "Etapa #",
      ...TRICKY.map((t) => t.trim()),
    ]);
  });
});

describe("ClickUp API: files and people (6.2)", () => {
  test("attachments are files downloaded with the token", () => {
    const model = parse();
    expect(model.attachments).toEqual([
      {
        sourceId: CU.attachment,
        taskSourceId: CU.full,
        commentSourceId: null,
        fileName: "notas.txt",
        contentType: "text/plain",
        size: 12,
        sha256: null,
        bytes: {
          kind: "url",
          url: "https://t9001.p.clickup-attachments.com/t9001/a-1/notas.txt",
          withCredential: true,
        },
        uploaderSourceId: String(USERS.ana.id),
        createdAt: "2026-01-05T12:00:00.000Z",
      },
    ]);
  });

  test("people come with their e-mail for the automatic match, members and past authors alike", () => {
    const model = parse();
    expect(model.people.map((p) => [p.sourceId, p.name, p.email])).toEqual([
      ["11", "Ana Exemplo", "ana@example.com"],
      ["12", "Bruno Exemplo", "bruno@example.com"],
      ["13", "Carla Exemplo", "carla@example.com"],
    ]);
  });
});

describe("ClickUp API: what does not come over (6.2)", () => {
  test("recurrence is named in those words, and every task with a due date is listed to check", () => {
    const model = parse();
    const [recurrence] = lossesOf(model, "recurrence");
    expect(recurrence?.detail).toContain(
      "ClickUp does not expose recurrence in the API or in the CSV",
    );
    expect(
      lossesOf(model, "recurrence_unknown")
        .map((l) => l.sourceRef)
        .sort(),
    ).toEqual(
      [`task:${CU.full}`, `task:${CU.plain}`, `task:${CU.waits}`].sort(),
    );
    expect(model.tasks.every((t) => t.recurrence === null)).toBe(true);
  });

  test("Docs, Whiteboards, chat and time entries are named as not read", () => {
    expect(lossesOf(parse(), "not_read")).toHaveLength(1);
  });
});

describe("ClickUp CSV (6.2)", () => {
  const model = () => parseClickUpCsv(clickUpCsv(), { zone: CLICKUP_ZONE });

  test("reads the bytes, BOM and quoted cells included", () => {
    const fromBytes = parseClickUpCsv(new TextEncoder().encode(clickUpCsv()), {
      zone: CLICKUP_ZONE,
    });
    expect(fromBytes.tasks.map((t) => t.sourceId)).toEqual([
      "c1",
      "c2",
      "c3",
      "c4",
    ]);
    expect(fromBytes.source).toEqual({
      kind: "clickup",
      key: "clickup",
      label: "ClickUp: arquivo CSV",
    });
  });

  test("Space, Folder and List names are the tree; a hidden Folder puts the List under its Space", () => {
    const m = model();
    const parent = (id: string) =>
      m.projects.find((p) => p.sourceId === id)?.parentSourceId;
    const space = 'space:["Produto"]';
    const folder = 'folder:["Produto","Lançamentos"]';
    expect(parent(space)).toBeNull();
    expect(parent(folder)).toBe(space);
    expect(parent('list:["Produto","Lançamentos","Sprint"]')).toBe(folder);
    expect(parent('list:["Produto","","Ideias"]')).toBe(space);
  });

  test("Task Content is plain text, escaped; Priority by name or by number", () => {
    const m = model();
    expect(taskOf(m, "c1").description).toStartWith(
      "Primeira linha\\\n\\# não é título",
    );
    expect(m.tasks.map((t) => t.priority)).toEqual([4, 3, 1, 0]);
  });

  test("statuses are guessed from their names, which is a loss", () => {
    const m = model();
    expect(statusOf(m, taskOf(m, "c3").statusSourceId)?.category).toBe("DONE");
    expect(statusOf(m, taskOf(m, "c2").statusSourceId)?.category).toBe(
      "IN_PROGRESS",
    );
    expect(statusOf(m, taskOf(m, "c1").statusSourceId)?.category).toBe("TODO");
    expect(lossesOf(m, "status_types_unknown")).toHaveLength(1);
  });

  test("a Text column without a time makes the date a whole day; with one, an instant", () => {
    const m = model();
    expect(taskOf(m, "c3")).toMatchObject({
      allDay: true,
      dueAt: "2026-02-12T12:00:00-03:00",
    });
    expect(taskOf(m, "c1").dueAt).toBe("2026-02-10T18:45:00.000Z");
    expect(taskOf(m, "c4")).toMatchObject({
      allDay: false,
      dueAt: "2026-02-12T07:00:00.000Z",
    });
    expect(lossesOf(m, "date_precision").map((l) => l.sourceRef)).toEqual([
      "task:c1",
    ]);
  });

  test("assignees are people by name, without e-mail, so none matches automatically", () => {
    const m = model();
    expect(m.people.map((p) => [p.name, p.email])).toEqual([
      ["Ana Exemplo", null],
      ["Bruno Exemplo", null],
    ]);
    expect(taskOf(m, "c1").assigneeSourceIds).toHaveLength(2);
    expect(lossesOf(m, "people_without_email")).toHaveLength(1);
  });

  test("tags are labels; Parent ID is SUBTASK_OF; a parent outside the file is a loss", () => {
    const m = model();
    expect(m.labels.map((l) => l.title)).toEqual(["bug", "front"]);
    expect(m.links).toEqual([
      {
        fromType: "task",
        fromSourceId: "c2",
        toType: "task",
        toSourceId: "c1",
        kind: "SUBTASK_OF",
      },
    ]);
    expect(lossesOf(m, "parent_not_imported").map((l) => l.sourceRef)).toEqual([
      "task:c4",
    ]);
    expect(lossesOf(m, "csv_relations")).toHaveLength(1);
  });

  test("checklists, a custom field column and the time estimate go into the description", () => {
    const d = taskOf(model(), "c1").description ?? "";
    expect(d).toContain("### Lançamento\n- [x] Revisar\n- [ ] Publicar");
    expect(d).toContain('| Cliente (short text) | Loja "Exemplo" |');
    expect(d).toContain("| Estimativa de tempo | 1h 30m |");
  });

  test("comments come as text, with the name the file gives; attachments are links", () => {
    const m = model();
    expect(
      m.comments
        .filter((c) => c.entitySourceId === "c1")
        .map((c) => [c.body, c.importedAuthor?.name]),
    ).toEqual([
      ["Comentário um", "Ana Exemplo"],
      ["Comentário, com vírgula", "Bruno Exemplo"],
    ]);
    expect(m.comments.find((c) => c.entitySourceId === "c2")?.body).toBe(
      "um comentário só em texto",
    );
    expect(m.attachments.map((a) => a.bytes)).toEqual([
      { kind: "link", url: "https://t9001.p.clickup-attachments.com/foto.png" },
    ]);
    expect(lossesOf(m, "comments_as_text")).toHaveLength(1);
    expect(lossesOf(m, "attachment_needs_api")).toHaveLength(1);
    expect(lossesOf(m, "comment_assignment").map((l) => l.sourceRef)).toEqual([
      "task:c1",
    ]);
  });

  test("recurrence is named in the same words, every dated task listed", () => {
    const m = model();
    expect(lossesOf(m, "recurrence")[0]?.detail).toContain(
      "ClickUp does not expose recurrence in the API or in the CSV",
    );
    expect(lossesOf(m, "recurrence_unknown").map((l) => l.sourceRef)).toEqual([
      "task:c1",
      "task:c3",
      "task:c4",
    ]);
  });

  test("a CSV that is not ClickUp's task export is refused by the missing column", () => {
    expect(() =>
      parseClickUpCsv("Name,Due\nx,1\n", { zone: CLICKUP_ZONE }),
    ).toThrow(ClickUpCsvError);
    expect(() => parseClickUpCsv("", { zone: CLICKUP_ZONE })).toThrow(
      ClickUpCsvError,
    );
    expect(() =>
      parseClickUpCsv('Task ID,Task Name\n"x,1\n', { zone: CLICKUP_ZONE }),
    ).toThrow(ClickUpCsvError);
  });

  test("rows in another order give the same workflows and statuses", () => {
    const a = model();
    const b = parseClickUpCsv(clickUpCsv([...csvRows()].reverse()), {
      zone: CLICKUP_ZONE,
    });
    const byTask = (m: NeutralModel) =>
      Object.fromEntries(m.tasks.map((t) => [t.sourceId, t.statusSourceId]));
    expect(byTask(b)).toEqual(byTask(a));
    expect(b.workflows.map((w) => w.sourceId).sort()).toEqual(
      a.workflows.map((w) => w.sourceId).sort(),
    );
  });

  test("a custom column whose name ends in Text keeps its value", () => {
    const m = parseClickUpCsv(
      [
        "Task ID,Task Name,Review Text,Due Date Text",
        'r1,Uma,Aprovado pelo cliente,"Monday, February 9th 2026"',
      ].join("\n"),
      { zone: CLICKUP_ZONE },
    );
    expect(taskOf(m, "r1").customFields).toEqual([
      { name: "Review Text", value: "Aprovado pelo cliente" },
    ]);
  });

  test("two assignees whose names differ only by an accent stay two people", () => {
    const m = parseClickUpCsv(
      ["Task ID,Task Name,Assignees", "p1,Uma,[José]", "p2,Duas,[Jose]"].join(
        "\n",
      ),
      { zone: CLICKUP_ZONE },
    );
    expect(m.people.map((p) => p.name)).toEqual(["José", "Jose"]);
    expect(taskOf(m, "p1").assigneeSourceIds).not.toEqual(
      taskOf(m, "p2").assigneeSourceIds,
    );
  });

  test("attachments as a list of URLs or as plain URLs are files too; any other cell is kept and named", () => {
    const m = parseClickUpCsv(
      clickUpCsv([
        {
          "Task ID": "a1",
          "Task Name": "um",
          Attachments: JSON.stringify(["https://x.example/a.pdf"]),
        },
        {
          "Task ID": "a2",
          "Task Name": "dois",
          Attachments: "https://x.example/relatorio,final.pdf",
        },
        {
          "Task ID": "a4",
          "Task Name": "quatro",
          Attachments: "https://x.example/%FF.txt",
        },
        {
          "Task ID": "a5",
          "Task Name": "cinco",
          Attachments: JSON.stringify([
            "https://x.example/d.png",
            { nome: "e" },
          ]),
        },
        {
          "Task ID": "a3",
          "Task Name": "tres",
          Attachments: "foto da reunião",
        },
      ]),
      { zone: CLICKUP_ZONE },
    );
    expect(
      m.attachments.map((a) => [a.taskSourceId, a.fileName, a.bytes]),
    ).toEqual([
      ["a1", "a.pdf", { kind: "link", url: "https://x.example/a.pdf" }],
      [
        "a2",
        "relatorio,final.pdf",
        { kind: "link", url: "https://x.example/relatorio,final.pdf" },
      ],
      ["a4", "%FF.txt", { kind: "link", url: "https://x.example/%FF.txt" }],
    ]);
    expect(taskOf(m, "a5").customFields.map((f) => f.name)).toEqual([
      "Attachments",
    ]);
    expect(taskOf(m, "a3").customFields).toEqual([
      { name: "Attachments", value: "foto da reunião" },
    ]);
    expect(
      lossesOf(m, "attachments_unread")
        .map((l) => l.sourceRef)
        .sort(),
    ).toEqual(["task:a3", "task:a5"]);
  });

  test("a priority, date or duration the CSV writes another way is kept as a field and named", () => {
    const m = parseClickUpCsv(
      clickUpCsv([
        {
          "Task ID": "v1",
          "Task Name": "um",
          Priority: "altíssima",
          "Due Date": "amanhã",
          "Time Estimated": "2 horas",
        },
        { "Task ID": "v2", "Task Name": "dois", Priority: "none" },
      ]),
      { zone: CLICKUP_ZONE },
    );
    expect(taskOf(m, "v1").customFields).toEqual([
      { name: "Time Estimated", value: "2 horas" },
      { name: "Due Date", value: "amanhã" },
      { name: "Priority", value: "altíssima" },
    ]);
    expect(
      m.losses
        .filter((l) => l.sourceRef === "task:v1" && l.kind.endsWith("_unread"))
        .map((l) => l.kind)
        .sort(),
    ).toEqual(["date_unread", "priority_unread", "value_unread"]);
    expect(
      m.losses.some(
        (l) => l.sourceRef === "task:v2" && l.kind === "priority_unread",
      ),
    ).toBe(false);
  });

  test("a comment date with no zone is read in the run's zone, never the host's", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first)
      first.Comments = JSON.stringify([
        { text: "sem zona", date: "2026-01-20T10:00:00" },
        { text: "com zona", date: "2026-01-20T10:00:00Z" },
        { text: "só o dia", date: "2026-01-20" },
      ]);
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    const at = (body: string) =>
      m.comments.find((c) => c.body === body)?.createdAt;
    expect(at("sem zona")).toBe("2026-01-20T13:00:00Z");
    expect(at("com zona")).toBe("2026-01-20T10:00:00Z");
    expect(at("só o dia")).toBe("2026-01-20T12:00:00-03:00");
  });

  test("a checklist or comments cell read only in part comes over whole, as text", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first) {
      first.Checklists = JSON.stringify({ Launch: "Review before publishing" });
      first.Comments = JSON.stringify([
        { text: "first" },
        { content: "second" },
      ]);
    }
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    expect(taskOf(m, "c1").description).toContain("Review before publishing");
    const bodies = m.comments
      .filter((c) => c.entitySourceId === "c1")
      .map((c) => c.body ?? "");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("second");
  });

  test("an empty collection in a structured cell is nothing, not text", () => {
    const m = parseClickUpCsv(
      clickUpCsv([
        {
          "Task ID": "e1",
          "Task Name": "um",
          Comments: "[]",
          Checklists: "{}",
          Attachments: "[]",
        },
        { "Task ID": "e2", "Task Name": "dois", Checklists: "[]" },
      ]),
      { zone: CLICKUP_ZONE },
    );
    expect(m.comments).toEqual([]);
    expect(m.attachments).toEqual([]);
    expect(taskOf(m, "e1").description).toBeNull();
    expect(taskOf(m, "e2").description).toBeNull();
    expect(taskOf(m, "e1").customFields).toEqual([]);
  });

  test("a date past JavaScript's range is kept as a field, never an aborted import", () => {
    const m = parseClickUpCsv(
      clickUpCsv([
        { "Task ID": "d1", "Task Name": "um", "Due Date": "9999999999999999" },
      ]),
      { zone: CLICKUP_ZONE },
    );
    expect(taskOf(m, "d1").dueAt).toBeNull();
    expect(taskOf(m, "d1").customFields).toEqual([
      { name: "Due Date", value: "9999999999999999" },
    ]);
    expect(lossesOf(m, "date_unread").map((l) => l.sourceRef)).toEqual([
      "task:d1",
    ]);
  });

  test("a checklist item's nested items come over; an entry with a key the parser does not read keeps the cell whole", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first)
      first.Checklists = JSON.stringify([
        {
          name: "Lançamento",
          items: [
            {
              name: "Revisar",
              resolved: true,
              children: [{ name: "Ortografia" }],
            },
          ],
        },
      ]);
    const second = rows[1];
    if (second) {
      second.Checklists = JSON.stringify({
        Etapa: [{ name: "um", nota: "importante" }],
      });
      second.Comments = JSON.stringify([{ text: "oi", anexo: "x.png" }]);
    }
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    expect(taskOf(m, "c1").description).toContain(
      "### Lançamento\n- [x] Revisar\n  - [ ] Ortografia",
    );
    expect(taskOf(m, "c2").description).toContain("importante");
    const c2 = m.comments.filter((c) => c.entitySourceId === "c2");
    expect(c2).toHaveLength(1);
    expect(c2[0]?.body).toContain("x.png");
  });

  test("a flat checklist that names parents by id nests; a parent the checklist lacks keeps the cell whole", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first)
      first.Checklists = JSON.stringify([
        {
          name: "Plano",
          items: [
            { id: "a", name: "Pai" },
            { id: "b", name: "Filho", parent: "a" },
          ],
        },
      ]);
    const second = rows[1];
    if (second)
      second.Checklists = JSON.stringify([
        { name: "Plano", items: [{ id: "b", name: "Órfão", parent: "zz" }] },
      ]);
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    expect(taskOf(m, "c1").description).toContain(
      "### Plano\n- [ ] Pai\n  - [ ] Filho",
    );
    expect(taskOf(m, "c2").description).toContain("zz");
  });

  test("a list cell without brackets is one value, commas and all; a comment entry with two different texts keeps the cell whole", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first) {
      first.Assignees = "Doe, Jane";
      first.Tags = "a, b";
      first.Comments = JSON.stringify([
        { text: "um", comment_text: "dois", by: "Ana Exemplo" },
      ]);
    }
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    expect(
      taskOf(m, "c1").assigneeSourceIds.map(
        (id) => m.people.find((p) => p.sourceId === id)?.name,
      ),
    ).toEqual(["Doe, Jane"]);
    expect(
      taskOf(m, "c1").labelSourceIds.map(
        (id) => m.labels.find((l) => l.sourceId === id)?.title,
      ),
    ).toEqual(["a, b"]);
    const c1 = m.comments.filter((c) => c.entitySourceId === "c1");
    expect(c1).toHaveLength(1);
    expect(c1[0]?.body).toContain("dois");
    expect(c1[0]?.body).toContain("um");
  });

  test("a checklist item whose completion is not a boolean keeps the cell whole", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first)
      first.Checklists = JSON.stringify([
        { name: "Plano", items: [{ name: "Revisar", resolved: "true" }] },
      ]);
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    const description = taskOf(m, "c1").description ?? "";
    expect(description).not.toContain("- [ ] Revisar");
    expect(description).toContain("resolved");
  });

  test("a Task Content or plain Comments cell keeps its first line's indentation", () => {
    const rows = csvRows();
    const first = rows[0];
    const text = "    first\n        second";
    if (first) {
      first["Task Content"] = text;
      first.Comments = text;
    }
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    const description = taskOf(m, "c1").description ?? "";
    expect(blockTexts(description)[0]).toBe(text);
    const comment = m.comments.find((c) => c.entitySourceId === "c1");
    expect(blockTexts(comment?.body ?? "")[0]).toBe(text);
  });

  test("a slash inside a name never makes two paths one project", () => {
    const m = parseClickUpCsv(
      clickUpCsv([
        {
          "Task ID": "x1",
          "Task Name": "um",
          "Space Name": "A/B",
          "Folder Name/Path": "C",
          "List Name": "D",
        },
        {
          "Task ID": "x2",
          "Task Name": "dois",
          "Space Name": "A",
          "Folder Name/Path": "B/C",
          "List Name": "D",
        },
      ]),
      { zone: CLICKUP_ZONE },
    );
    expect(taskOf(m, "x1").projectSourceId).not.toBe(
      taskOf(m, "x2").projectSourceId,
    );
    expect(m.projects.filter((p) => p.title === "D")).toHaveLength(2);
  });

  test("a comment keeps its id when a newer one is added to the cell before it", () => {
    const rows = csvRows();
    const before = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    const first = rows[0];
    if (first)
      first.Comments = JSON.stringify([
        { text: "Mais novo", by: "Bruno Exemplo" },
        ...JSON.parse(first.Comments ?? "[]"),
      ]);
    const after = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    const idOf = (m: NeutralModel, body: string) =>
      m.comments.find((c) => c.body === body)?.sourceId;
    expect(idOf(after, "Comentário um")).toBe(idOf(before, "Comentário um"));
    expect(after.comments).toHaveLength(before.comments.length + 1);
  });

  test("two identical comments on one task stay two", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first)
      first.Comments = JSON.stringify([{ text: "igual" }, { text: "igual" }]);
    const m = parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE });
    const ids = m.comments
      .filter((c) => c.entitySourceId === "c1")
      .map((c) => c.sourceId);
    expect(new Set(ids).size).toBe(2);
  });

  test("the same task twice in the file is one task", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first) rows.push(first);
    expect(
      parseClickUpCsv(clickUpCsv(rows), { zone: CLICKUP_ZONE }).tasks,
    ).toHaveLength(4);
  });
});
