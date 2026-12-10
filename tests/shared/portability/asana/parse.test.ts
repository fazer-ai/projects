import { describe, expect, test } from "bun:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  AS,
  ASANA_ZONE,
  asanaCsv,
  asanaRead,
  CSV_HEADER,
  csvRows,
  USERS,
} from "@/../scripts/portability/asana-fixtures";
import { asanaHtmlMarkdown } from "@/shared/portability/asana/html";
import { asanaColor } from "@/shared/portability/asana/model";
import {
  ASANA_SOURCE,
  AsanaCsvError,
  parseAsanaCsv,
  parseAsanaProjects,
} from "@/shared/portability/asana/parse";
import type { NeutralModel } from "@/shared/portability/neutral";

const parse = (read = asanaRead()) =>
  parseAsanaProjects(read, { zone: ASANA_ZONE });
const csv = (rows = csvRows(), header = CSV_HEADER) =>
  parseAsanaCsv(asanaCsv(rows, header), { zone: ASANA_ZONE });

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

// NOTE: The text of each block as the GFM parser reads it back, so a test says "came over as written"
// without naming the markdown that does it.
type MdNode = { type: string; value?: string; children?: MdNode[] };
const tree = (markdown: string) =>
  fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as MdNode;
const textOf = (node: MdNode): string =>
  node.type === "break"
    ? "\n"
    : node.type === "text" || node.type === "inlineCode"
      ? (node.value ?? "")
      : (node.children ?? []).map(textOf).join("");
const typesOf = (markdown: string) => {
  const out: string[] = [];
  const walk = (node: MdNode) => {
    out.push(node.type);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree(markdown));
  return out;
};

describe("Asana API: projects, sections and statuses (6.3)", () => {
  test("a project is a project; the team is its parent when several projects of the team come in", () => {
    const m = parse();
    const project = (id: string) => m.projects.find((p) => p.sourceId === id);
    expect(project(`team:${AS.team}`)?.title).toBe("Time Exemplo");
    expect(project(`project:${AS.launch}`)?.parentSourceId).toBe(
      `team:${AS.team}`,
    );
    expect(project(`project:${AS.site}`)?.parentSourceId).toBe(
      `team:${AS.team}`,
    );
    const alone = asanaRead();
    alone.projects = alone.projects.slice(0, 1);
    const one = parse(alone);
    expect(one.projects.map((p) => [p.sourceId, p.parentSourceId])).toEqual([
      [`project:${AS.launch}`, null],
    ]);
  });

  test("a project keeps who could see it: open to the workspace is public, any other setting, the legacy public included, private to its members", () => {
    const m = parse();
    const project = (id: string) => m.projects.find((p) => p.sourceId === id);
    expect(project(`project:${AS.launch}`)).toMatchObject({
      isPrivate: false,
      memberSourceIds: [USERS.carla.gid],
    });
    expect(project(`project:${AS.site}`)).toMatchObject({
      isPrivate: true,
      memberSourceIds: [USERS.ana.gid, USERS.bruno.gid],
    });
    // NOTE: A public project below the team inherits it, so the team stays public over it.
    expect(project(`team:${AS.team}`)?.isPrivate).toBe(false);
    const read = asanaRead();
    for (const { project: p } of read.projects) p.privacy_setting = "private";
    const team = parse(read).projects.find(
      (p) => p.sourceId === `team:${AS.team}`,
    );
    expect(team?.isPrivate).toBe(true);
    expect([...(team?.memberSourceIds ?? [])].sort()).toEqual(
      [USERS.ana.gid, USERS.bruno.gid, USERS.carla.gid].sort(),
    );
    const legacy = asanaRead();
    const [first, second] = legacy.projects;
    if (first && second) {
      first.project.privacy_setting = null;
      first.project.public = true;
      second.project.privacy_setting = "private_to_team";
    }
    // NOTE: The deprecated `public: true` is open to the team, not to the workspace.
    const old = parse(legacy);
    expect(
      old.projects.find((p) => p.sourceId === `project:${AS.launch}`)
        ?.isPrivate,
    ).toBe(true);
    expect(
      old.projects.find((p) => p.sourceId === `project:${AS.site}`)?.isPrivate,
    ).toBe(true);
    expect(old.projects.every((p) => p.isPrivate)).toBe(true);
    expect(lossesOf(old, "privacy_team").map((l) => l.sourceRef)).toEqual([
      `project:${AS.launch}`,
      `project:${AS.site}`,
    ]);
    const unknown = asanaRead();
    for (const { project: p } of unknown.projects) {
      p.privacy_setting = undefined;
      p.public = undefined;
    }
    expect(parse(unknown).projects.every((p) => p.isPrivate)).toBe(true);
  });

  test("sections in order are TODO statuses, the first the default, plus a DONE status Concluída", () => {
    const m = parse();
    const launch = m.workflows.find(
      (w) => w.sourceId === `workflow:project:${AS.launch}`,
    );
    expect(launch?.statuses.map((s) => [s.name, s.category])).toEqual([
      ["Backlog", "TODO"],
      ["Fazendo", "TODO"],
      ["Revisão", "TODO"],
      ["Concluída", "DONE"],
    ]);
    expect(statusOf(m, taskOf(m, AS.full).statusSourceId)?.name).toBe(
      "Fazendo",
    );
    // NOTE: A task with no section in the project (a subtask) gets the first one.
    expect(statusOf(m, taskOf(m, AS.sub).statusSourceId)?.name).toBe("Backlog");
  });

  test("a section named Concluída stays a TODO status, and the DONE status takes another name", () => {
    const m = parse();
    const site = m.workflows.find(
      (w) => w.sourceId === `workflow:project:${AS.site}`,
    );
    expect(site?.statuses.map((s) => [s.name, s.category])).toEqual([
      ["Concluída", "TODO"],
      ["Concluída (2)", "DONE"],
    ]);
    expect(statusOf(m, taskOf(m, AS.siteOnly).statusSourceId)?.category).toBe(
      "TODO",
    );
  });

  test("completed and completed_at are the DONE status and doneAt; an open task has no doneAt", () => {
    const m = parse();
    const done = taskOf(m, AS.done);
    expect(statusOf(m, done.statusSourceId)?.category).toBe("DONE");
    expect(done.doneAt).toBe("2026-03-20T15:00:00.000Z");
    expect(taskOf(m, AS.full).doneAt).toBeNull();
    // NOTE: A task reopened in Asana keeps its old completed_at; it is open here.
    const read = asanaRead();
    const reopened = read.projects[0]?.tasks.find((t) => t.gid === AS.day);
    if (reopened) reopened.completed_at = "2026-03-01T10:00:00.000Z";
    const day = taskOf(parse(read), AS.day);
    expect(day.doneAt).toBeNull();
    expect(statusOf(m, day.statusSourceId)?.category).toBe("TODO");
  });
});

describe("Asana API: tasks (6.3)", () => {
  test("html_notes is converted to GFM: emphasis, links, lists, headings, quotes, code and tables", () => {
    const description = taskOf(parse(), AS.full).description ?? "";
    const types = typesOf(description);
    for (const type of [
      "strong",
      "emphasis",
      "link",
      "list",
      "heading",
      "blockquote",
      "code",
      "table",
    ])
      expect(types).toContain(type);
    expect(description).toContain("[um link](https://example.com/doc)");
    expect(description).toContain("- item dois\n   - dentro");
    expect(description).toContain("@Bruno Exemplo");
    // NOTE: A mention is its text, which the writer reads as a mention, never a link to Asana.
    expect(description).not.toContain("app.asana.com");
    expect(description).not.toContain("<");
  });

  test("anything outside Asana's subset becomes text, and no HTML reaches the description", () => {
    const markdown =
      asanaHtmlMarkdown(
        '<body><script>alert(1)</script><object type="x">objeto</object><img src="javascript:x" onerror="y"/> <u>sub</u> <a href="javascript:alert(1)">link</a></body>',
      ) ?? "";
    expect(typesOf(markdown)).not.toContain("html");
    expect(typesOf(markdown)).not.toContain("link");
    expect(textOf(tree(markdown))).toBe(
      "alert(1)objeto(imagem anexada) sub link",
    );
  });

  test("a line break inside a list item, and text after its nested list, stay in that item in order", () => {
    type Item = { text: string; children: Item[] };
    const items = (markdown: string): Item[] => {
      const list = (node: MdNode): Item[] =>
        (node.children ?? [])
          .filter((c) => c.type === "listItem")
          .map((li) => ({
            text: (li.children ?? [])
              .filter((c) => c.type === "paragraph")
              .map(textOf)
              .join(" | "),
            children: (li.children ?? [])
              .filter((c) => c.type === "list")
              .flatMap(list),
          }));
      return (tree(markdown).children ?? [])
        .filter((c) => c.type === "list")
        .flatMap(list);
    };
    const leaf = (text: string): Item => ({ text, children: [] });
    expect(
      items(
        asanaHtmlMarkdown(
          "<body><ul><li>first<br/>second</li><li>b\nc</li></ul></body>",
        ) ?? "",
      ),
    ).toEqual([leaf("first\nsecond"), leaf("b\nc")]);
    expect(
      items(
        asanaHtmlMarkdown(
          "<body><ol><li>a<ul><li>b<ul><li>c</li></ul>b-tail</li></ul>a-tail</li><li>next</li></ol></body>",
        ) ?? "",
      ),
    ).toEqual([
      {
        text: "a | a-tail",
        children: [{ text: "b | b-tail", children: [leaf("c")] }],
      },
      leaf("next"),
    ]);
  });

  test("code, a quote or a heading inside a list item stays in that item, in order", () => {
    const markdown =
      asanaHtmlMarkdown(
        "<body><ul><li>one<pre>two</pre>three</li><li>four<blockquote>cinco</blockquote></li></ul></body>",
      ) ?? "";
    const root = tree(markdown);
    const lists = (root.children ?? []).filter((c) => c.type === "list");
    expect(lists).toHaveLength(1);
    const items = (lists[0]?.children ?? []).map(textOf);
    expect(items).toEqual(["one\ntwo\nthree", "four\ncinco"]);
    expect(typesOf(markdown)).toContain("inlineCode");
  });

  test("a list inside a quote inside an item stays nested in that item", () => {
    const markdown =
      asanaHtmlMarkdown(
        "<body><ul><li>a<blockquote>b<ul><li>c</li></ul></blockquote></li><li>d</li></ul></body>",
      ) ?? "";
    const list = (tree(markdown).children ?? []).filter(
      (c) => c.type === "list",
    );
    expect(list).toHaveLength(1);
    const items = (list[0]?.children ?? []).map((li) => ({
      own: (li.children ?? [])
        .filter((c) => c.type === "paragraph")
        .map(textOf),
      nested: (li.children ?? [])
        .filter((c) => c.type === "list")
        .flatMap((l) => (l.children ?? []).map(textOf)),
    }));
    expect(items).toEqual([
      { own: ["a\nb"], nested: ["c"] },
      { own: ["d"], nested: [] },
    ]);
  });

  test("items under a missing ancestor stay siblings of each other", () => {
    const markdown =
      asanaHtmlMarkdown(
        "<body><ul><li><ul><li>a</li><li>b<ul><li>c</li></ul></li><li>d</li></ul></li></ul></body>",
      ) ?? "";
    const list = (tree(markdown).children ?? []).find((c) => c.type === "list");
    const items = (list?.children ?? []).map((li) => ({
      own: (li.children ?? [])
        .filter((c) => c.type === "paragraph")
        .map(textOf),
      nested: (li.children ?? [])
        .filter((c) => c.type === "list")
        .flatMap((l) => (l.children ?? []).map(textOf)),
    }));
    expect(items).toEqual([
      { own: ["a"], nested: [] },
      { own: ["b"], nested: ["c"] },
      { own: ["d"], nested: [] },
    ]);
  });

  test("an item that opens with code, a quote or a heading is an item of its own", () => {
    const markdown =
      asanaHtmlMarkdown(
        "<body><ul><li><pre>first</pre>tail</li><li><blockquote>second</blockquote></li><li><h1>third</h1></li></ul></body>",
      ) ?? "";
    const lists = (tree(markdown).children ?? []).filter(
      (c) => c.type === "list",
    );
    expect(lists).toHaveLength(1);
    expect((lists[0]?.children ?? []).map(textOf)).toEqual([
      "first\ntail",
      "second",
      "third",
    ]);
  });

  test("a nested list with no item above it is a list at the top, never code", () => {
    const markdown =
      asanaHtmlMarkdown(
        "<body><ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul>texto<ul><li><ul><li><ul><li>x</li></ul></li></ul></li></ul></body>",
      ) ?? "";
    expect(typesOf(markdown)).toContain("listItem");
    expect(typesOf(markdown)).not.toContain("code");
  });

  test("a line break outside a list stays a break in its paragraph or quote", () => {
    const paragraphs = (markdown: string, type: string) =>
      (tree(markdown).children ?? [])
        .filter((c) => c.type === type)
        .map(textOf);
    const plain =
      asanaHtmlMarkdown("<body>linha um<br/>linha dois\nlinha três</body>") ??
      "";
    expect(paragraphs(plain, "paragraph")).toEqual([
      "linha um\nlinha dois\nlinha três",
    ]);
    const quoted =
      asanaHtmlMarkdown(
        "<body><blockquote>um<br>dois</blockquote>depois</body>",
      ) ?? "";
    expect(paragraphs(quoted, "blockquote")).toEqual(["um\ndois"]);
    expect(paragraphs(quoted, "paragraph")).toEqual(["depois"]);
    // NOTE: Two breaks in a row are the blank line between two paragraphs.
    const two = asanaHtmlMarkdown("<body>a<br><br>b</body>") ?? "";
    expect(paragraphs(two, "paragraph")).toEqual(["a", "b"]);
  });

  test("code keeps its empty lines, and a break in a table cell is a space with no marker left", () => {
    const code = asanaHtmlMarkdown("<body><pre>a\n\nb</pre></body>") ?? "";
    const block = (tree(code).children ?? []).find((c) => c.type === "code");
    expect(block?.value).toBe("a\n\nb");
    const cells = (markdown: string) =>
      (tree(markdown).children ?? [])
        .find((c) => c.type === "table")
        ?.children?.map((r) => (r.children ?? []).map(textOf));
    expect(
      cells(
        asanaHtmlMarkdown(
          "<body><table><tr><td>first<br>second</td><td>c\\<br><br>d</td></tr><tr><td>1</td><td>2</td></tr></table></body>",
        ) ?? "",
      ),
    ).toEqual([
      ["first second", "c\\ d"],
      ["1", "2"],
    ]);
  });

  test("a rule is a rule, and a pipe in a table cell's link stays in its cell", () => {
    const markdown =
      asanaHtmlMarkdown(
        '<body>antes<hr/><table><tr><td><a href="https://example.com/a|b">x</a></td><td>y</td></tr><tr><td>1</td><td>2</td></tr></table></body>',
      ) ?? "";
    expect(typesOf(markdown)).toContain("thematicBreak");
    const rows = (tree(markdown).children ?? []).find(
      (c) => c.type === "table",
    )?.children;
    expect(rows?.map((r) => (r.children ?? []).length)).toEqual([2, 2]);
  });

  test("a > inside a quoted attribute does not end the tag", () => {
    const markdown =
      asanaHtmlMarkdown(
        `<body><a href="https://example.com/?q=a>b">link</a> e <a href='https://example.com/x>y'>outro</a></body>`,
      ) ?? "";
    const links: { url?: string; text: string }[] = [];
    const walk = (node: MdNode & { url?: string }) => {
      if (node.type === "link")
        links.push({ url: node.url, text: textOf(node) });
      for (const child of node.children ?? []) walk(child);
    };
    walk(tree(markdown));
    expect(links).toEqual([
      { url: "https://example.com/?q=a%3Eb", text: "link" },
      { url: "https://example.com/x%3Ey", text: "outro" },
    ]);
    expect(textOf(tree(markdown))).toBe("link e outro");
  });

  test("code in a table cell keeps a backslash before a pipe, as text", () => {
    const cells = (markdown: string) =>
      (tree(markdown).children ?? [])
        .find((c) => c.type === "table")
        ?.children?.[0]?.children?.map(textOf);
    expect(
      cells(
        asanaHtmlMarkdown(
          "<body><table><tr><td><code>a\\|b</code></td><td><code>c|d</code></td><td>e\\|f</td></tr></table></body>",
        ) ?? "",
      ),
    ).toEqual(["a\\|b", "c|d", "e\\|f"]);
  });

  test("a ragged table grows with its cells, not with its rows times its widest row", () => {
    const html = (n: number) =>
      `<body><table><tr>${"<td>h</td>".repeat(n)}</tr>${"<tr><td>x</td></tr>".repeat(n)}</table></body>`;
    const out = (n: number) => (asanaHtmlMarkdown(html(n)) ?? "").length;
    expect(out(400) / out(100)).toBeLessThan(5);
    const rows = (tree(asanaHtmlMarkdown(html(3)) ?? "").children ?? []).find(
      (c) => c.type === "table",
    )?.children;
    expect(rows?.map((r) => (r.children ?? []).map(textOf))).toEqual([
      ["h", "h", "h"],
      ["x"],
      ["x"],
      ["x"],
    ]);
  });

  test("text that would open a block or carry markup stays the text it was", () => {
    for (const line of [
      "# título",
      "- item",
      "1. um",
      "> quote",
      "**x**",
      "<b>x</b>",
    ]) {
      const markdown =
        asanaHtmlMarkdown(
          `<body>${line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</body>`,
        ) ?? "";
      expect([markdown, textOf(tree(markdown))]).toEqual([markdown, line]);
    }
  });

  test("_on is a whole day, _at an exact instant; both of a kind agree on allDay", () => {
    const m = parse();
    expect(taskOf(m, AS.day)).toMatchObject({
      allDay: true,
      dueAt: "2026-04-10T12:00:00-03:00",
      startAt: null,
    });
    expect(taskOf(m, AS.timed)).toMatchObject({
      allDay: false,
      startAt: "2026-04-10T13:00:00.000Z",
      dueAt: "2026-04-11T18:30:00.000Z",
    });
    expect(taskOf(m, AS.full)).toMatchObject({
      allDay: true,
      startAt: "2026-03-01T12:00:00-03:00",
      dueAt: "2026-03-05T12:00:00-03:00",
      timezone: ASANA_ZONE,
    });
  });

  test("a day with an instant: both instants, the day at 12:00 in the run's zone, and a precision loss", () => {
    const m = parse();
    expect(taskOf(m, AS.mixed)).toMatchObject({
      allDay: false,
      startAt: "2026-04-12T12:00:00-03:00",
      dueAt: "2026-04-15T20:00:00.000Z",
    });
    expect(taskOf(m, AS.mixedBack)).toMatchObject({
      allDay: false,
      startAt: "2026-04-20T13:00:00.000Z",
      dueAt: "2026-04-24T12:00:00-03:00",
    });
    expect(lossesOf(m, "date_precision").map((l) => l.sourceRef)).toEqual([
      `task:${AS.mixed}`,
      `task:${AS.mixedBack}`,
    ]);
  });

  test("the assignee is the one assignee, followers are subscriptions, each person once with their e-mail", () => {
    const m = parse();
    const full = taskOf(m, AS.full);
    expect(full.assigneeSourceIds).toEqual([USERS.ana.gid]);
    expect(full.watcherSourceIds).toEqual([USERS.ana.gid, USERS.bruno.gid]);
    expect(m.people.find((p) => p.sourceId === USERS.bruno.gid)?.email).toBe(
      "bruno@example.com",
    );
    expect(new Set(m.people.map((p) => p.sourceId)).size).toBe(m.people.length);
  });

  test("tags are labels, one per name whatever the case", () => {
    const m = parse();
    expect(taskOf(m, AS.full).labelSourceIds).toEqual([
      "tag:urgente",
      "tag:front",
    ]);
    expect(m.labels.find((l) => l.sourceId === "tag:urgente")).toMatchObject({
      title: "Urgente",
      color: "#ff0000",
    });
  });

  test("Asana's named tag colors come over on our palette, the grays with none", () => {
    expect(parse().labels.find((l) => l.sourceId === "tag:front")?.color).toBe(
      "#14b8a6",
    );
    for (const [name, hex] of [
      ["dark-red", "#ef4444"],
      ["light-green", "#22c55e"],
      ["hot-pink", "#ec4899"],
      ["dark-warm-gray", null],
      ["none", null],
      ["constructor", null],
      ["#ABCDEF", "#abcdef"],
    ] as const)
      expect([name, asanaColor(name)]).toEqual([name, hex]);
  });

  test("subtasks, read recursively, are SUBTASK_OF their parent", () => {
    const links = parse().links.filter((l) => l.kind === "SUBTASK_OF");
    expect(links.map((l) => [l.fromSourceId, l.toSourceId])).toEqual([
      [AS.sub, AS.full],
      [AS.subSub, AS.sub],
    ]);
  });

  test("dependencies and dependents are BLOCKS from the task depended on, once though both sides say it", () => {
    const m = parse();
    const blocks = m.links.filter((l) => l.kind === "BLOCKS");
    expect(blocks.map((l) => [l.fromSourceId, l.toSourceId])).toEqual([
      [AS.full, AS.waits],
    ]);
    expect(lossesOf(m, "link_not_imported").map((l) => l.sourceRef)).toEqual([
      `task:${AS.waits}`,
    ]);
  });

  test("a task in two projects comes over once, in the first read, and each other project is a loss", () => {
    const m = parse();
    expect(m.tasks.filter((t) => t.sourceId === AS.shared)).toHaveLength(1);
    expect(taskOf(m, AS.shared).projectSourceId).toBe(`project:${AS.launch}`);
    const losses = lossesOf(m, "other_project").filter(
      (l) => l.sourceRef === `task:${AS.shared}`,
    );
    expect(losses).toHaveLength(2);
    expect(losses.map((l) => l.detail).join()).toContain("Site");
    expect(losses.map((l) => l.detail).join()).toContain("Outro projeto");
  });

  test("a subtask whose parent did not come over is a loss, and no link is written", () => {
    const read = asanaRead();
    const launch = read.projects[0];
    if (launch) launch.tasks = launch.tasks.filter((t) => t.gid !== AS.full);
    const m = parse(read);
    expect(m.links.some((l) => l.toSourceId === AS.full)).toBe(false);
    expect(lossesOf(m, "parent_not_imported").map((l) => l.sourceRef)).toEqual([
      `task:${AS.sub}`,
    ]);
  });

  test("custom fields are a table at the end; Prioridade with a usual option is the priority", () => {
    const m = parse();
    const full = taskOf(m, AS.full);
    expect(full.priority).toBe(3);
    expect(full.customFields).toEqual([
      { name: "Cliente", value: "Loja | Exemplo" },
    ]);
    expect(full.description?.endsWith("| Cliente | Loja \\| Exemplo |")).toBe(
      true,
    );
    expect(taskOf(m, AS.day).priority).toBe(0);
  });

  test("a milestone and an approval are tasks; an approval's state is in its description", () => {
    const m = parse();
    expect(taskOf(m, AS.milestone).customFields).toContainEqual({
      name: "Tipo",
      value: "Marco",
    });
    expect(taskOf(m, AS.approval).description).toContain("alterações pedidas");
  });

  test("a long name keeps a cut title and the whole name in the description", () => {
    const read = asanaRead();
    const task = read.projects[0]?.tasks.find((t) => t.gid === AS.day);
    if (task) task.name = `Nome ${"longo ".repeat(200)}fim`;
    const day = taskOf(parse(read), AS.day);
    expect(day.title.length).toBeLessThanOrEqual(500);
    expect(day.description).toContain("fim");
  });
});

describe("Asana API: comments, attachments and what is lost (6.3)", () => {
  test("comment_added stories are comments with html_text as markdown; system stories are not", () => {
    const m = parse();
    const comments = m.comments.filter((c) => c.entitySourceId === AS.full);
    expect(comments.map((c) => c.sourceId)).toEqual([AS.comment1, AS.comment2]);
    expect(comments[0]?.body).toBe("Primeiro **comentário**");
    expect(comments[0]?.authorSourceId).toBe(USERS.bruno.gid);
    expect(comments[0]?.importedAuthor).toEqual({
      name: "Bruno Exemplo",
      email: "bruno@example.com",
      source: ASANA_SOURCE,
    });
    expect(textOf(tree(comments[1]?.body ?? ""))).toBe(
      "Segundo, só texto\n# não é título",
    );
  });

  test("likes are a 👍 of each person who liked, once each", () => {
    const comment = parse().comments.find((c) => c.sourceId === AS.comment1);
    expect(comment?.reactions).toEqual([
      { personSourceId: USERS.ana.gid, emoji: "👍", createdAt: null },
      { personSourceId: USERS.carla.gid, emoji: "👍", createdAt: null },
    ]);
  });

  test("an Asana-hosted attachment is a file with its staged hash; one on another host is a link", () => {
    const m = parse();
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]).toMatchObject({
      sourceId: AS.attachment,
      taskSourceId: AS.full,
      fileName: "notas.txt",
      bytes: { kind: "url", withCredential: false },
    });
    expect(m.attachments[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(taskOf(m, AS.full).description).toContain(
      "- [Planilha (Drive)](https://drive.google.com/file/d/exemplo/view)",
    );
  });

  test("recurrence is reported once, with every task that has a due date, and the rest of what is not read", () => {
    const m = parse();
    const recurrence = lossesOf(m, "recurrence");
    expect(recurrence).toHaveLength(1);
    expect(recurrence[0]?.detail).toContain("does not expose recurrence");
    expect(
      lossesOf(m, "recurrence_unknown")
        .map((l) => l.sourceRef)
        .sort(),
    ).toEqual(
      m.tasks
        .filter((t) => t.dueAt)
        .map((t) => `task:${t.sourceId}`)
        .sort(),
    );
    expect(lossesOf(m, "not_read")[0]?.detail).toContain("portfolios");
  });

  test("the same read parses the same, so every id is stable from run to run", () => {
    expect(parse()).toEqual(parse());
  });
});

describe("Asana CSV (6.3)", () => {
  test("columns are read by their header in any order or spelling", () => {
    const shuffled = [...CSV_HEADER].reverse();
    const a = csv();
    const b = csv(csvRows(), shuffled);
    expect(b.tasks).toEqual(a.tasks);
    const helpPage = CSV_HEADER.map((h) =>
      h === "Projects"
        ? "Project Name"
        : h === "Completed At"
          ? "Completion Date"
          : h,
    );
    const rows = csvRows().map((r) => {
      const out: Record<string, string> = { ...r };
      if (r.Projects !== undefined) out["Project Name"] = r.Projects;
      if (r["Completed At"] !== undefined)
        out["Completion Date"] = r["Completed At"];
      return out;
    });
    expect(csv(rows, helpPage).tasks).toEqual(a.tasks);
  });

  test("sections are statuses in the order met, a completed row is DONE with its day at noon", () => {
    const m = csv();
    const workflow = m.workflows[0];
    expect(workflow?.statuses.map((s) => [s.name, s.category])).toEqual([
      ["Backlog", "TODO"],
      ["Fazendo", "TODO"],
      ["Concluída", "DONE"],
    ]);
    expect(statusOf(m, taskOf(m, "c3").statusSourceId)?.category).toBe("DONE");
    expect(taskOf(m, "c3").doneAt).toBe("2026-03-20T12:00:00-03:00");
  });

  test("dates: two days are a whole day; a day with a time is the mixed-precision rule", () => {
    const m = csv();
    expect(taskOf(m, "c1")).toMatchObject({
      allDay: true,
      startAt: "2026-03-01T12:00:00-03:00",
      dueAt: "2026-03-05T12:00:00-03:00",
    });
    expect(taskOf(m, "c3")).toMatchObject({
      allDay: false,
      startAt: "2026-03-08T12:00:00-03:00",
      dueAt: "2026-03-10T18:00:00.000Z",
    });
    expect(lossesOf(m, "date_precision").map((l) => l.sourceRef)).toEqual([
      "task:c3",
    ]);
  });

  test("the assignee with an e-mail matches by it; one without is a person by name and a loss", () => {
    const m = csv();
    expect(m.people.map((p) => [p.sourceId, p.email])).toEqual([
      ["email:ana@example.com", "ana@example.com"],
      ["name:Bruno Exemplo", null],
    ]);
    expect(lossesOf(m, "people_without_email")).toHaveLength(1);
  });

  test("tags are labels; Parent task is SUBTASK_OF; dependencies are BLOCKS once, an unknown one a loss", () => {
    const m = csv();
    expect(taskOf(m, "c1").labelSourceIds).toEqual([
      "tag:front",
      "tag:urgente",
    ]);
    expect(m.links.map((l) => [l.kind, l.fromSourceId, l.toSourceId])).toEqual([
      ["BLOCKS", "c1", "c3"],
      ["SUBTASK_OF", "c2", "c1"],
    ]);
    expect(lossesOf(m, "link_not_imported")[0]?.detail).toContain("nao-existe");
  });

  test("Notes are plain text, other columns a table, Prioridade the priority", () => {
    const c1 = taskOf(csv(), "c1");
    expect(
      textOf(tree(c1.description ?? "")).startsWith(
        "Primeira linha\n# não é título",
      ),
    ).toBe(true);
    expect(c1.priority).toBe(3);
    expect(c1.customFields).toEqual([
      { name: "Cliente", value: "Loja Exemplo" },
    ]);
  });

  test("a second project in Projects is a loss; the CSV says it carries no comments and no recurrence", () => {
    const m = csv();
    expect(lossesOf(m, "other_project").map((l) => l.sourceRef)).toEqual([
      "task:c1",
    ]);
    expect(lossesOf(m, "csv_without_comments")).toHaveLength(1);
    expect(lossesOf(m, "recurrence")).toHaveLength(1);
    expect(m.comments).toEqual([]);
    expect(m.attachments).toEqual([]);
  });

  test("an older export's section rows ending in a colon are sections, not tasks", () => {
    const header = CSV_HEADER.filter((h) => h !== "Section/Column");
    const rows: Record<string, string>[] = [
      { Name: "Backlog:" },
      { "Task ID": "x1", Name: "Primeira" },
      { Name: "Fazendo:" },
      { "Task ID": "x2", Name: "Segunda" },
    ];
    const m = csv(rows, header);
    expect(m.tasks.map((t) => t.sourceId)).toEqual(["x1", "x2"]);
    expect(statusOf(m, taskOf(m, "x2").statusSourceId)?.name).toBe("Fazendo");
  });

  test("a date in no shape the parser reads is kept as a field and reported", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first) {
      first["Due Date"] = "amanhã";
      first["Creation Date"] = "14/11/2026";
    }
    const m = csv(rows);
    expect(taskOf(m, "c1").customFields).toContainEqual({
      name: "Prazo",
      value: "amanhã",
    });
    expect(taskOf(m, "c1").customFields).toContainEqual({
      name: "Criada em",
      value: "14/11/2026",
    });
    expect(lossesOf(m, "date_unread").map((l) => l.sourceRef)).toEqual([
      "task:c1",
      "task:c1",
    ]);
  });

  test("a day the calendar does not have is kept as a field and reported, not an error", () => {
    const rows = csvRows();
    const first = rows[0];
    if (first) first["Due Date"] = "2026-02-30";
    const m = csv(rows);
    expect(taskOf(m, "c1").customFields).toContainEqual({
      name: "Prazo",
      value: "2026-02-30",
    });
    expect(taskOf(m, "c1").dueAt).toBeNull();
    expect(lossesOf(m, "date_unread").map((l) => l.sourceRef)).toEqual([
      "task:c1",
    ]);
  });

  test("the CSV does not say who saw the project, so it comes over private and says so", () => {
    const m = csv();
    expect(m.projects.map((p) => p.isPrivate)).toEqual([true]);
    expect(lossesOf(m, "privacy_unknown")).toHaveLength(1);
  });

  test("a row with no Task ID is named by its project and its content, the same in every run", () => {
    const header = CSV_HEADER.filter((h) => h !== "Task ID");
    const row = { Name: "Primeira", Notes: "n", "Creation Date": "2026-01-02" };
    const rows: Record<string, string>[] = [row, { ...row }];
    const ids = (projectName: string) =>
      parseAsanaCsv(asanaCsv(rows, header), {
        zone: ASANA_ZONE,
        projectName,
      }).tasks.map((t) => t.sourceId);
    const one = ids("Um");
    expect(new Set(one).size).toBe(2);
    expect(ids("Um")).toEqual(one);
    expect(ids("Dois").some((id) => one.includes(id))).toBe(false);
    // NOTE: The same rows with the columns in another order and spelling, and another Last Modified.
    const reordered = parseAsanaCsv(
      asanaCsv(
        rows.map((r) => ({
          ...r,
          "Created At": r["Creation Date"] ?? "",
          "Last Modified": "2026-11-14",
        })),
        [
          "Last Modified",
          ...header.filter((h) => h !== "Last Modified").reverse(),
        ].map((h) => (h === "Creation Date" ? "Created At" : h)),
      ),
      { zone: ASANA_ZONE, projectName: "Um" },
    ).tasks.map((t) => t.sourceId);
    expect(reordered).toEqual(one);
  });

  test("the project is the first one a row names, past a section row or a subtask that names none", () => {
    const m = parseAsanaCsv(
      "Task ID,Name,Projects\n,Backlog:,\n1,Tarefa,Projeto real\n",
      { zone: ASANA_ZONE },
    );
    expect(m.projects.map((p) => p.title)).toEqual(["Projeto real"]);
    expect(lossesOf(m, "other_project")).toEqual([]);
  });

  test("a parent named by two rows points at neither, and is a loss", () => {
    const rows = csvRows();
    rows.push({ "Task ID": "c4", Name: "Tarefa do CSV" });
    const m = csv(rows);
    expect(m.links.some((l) => l.kind === "SUBTASK_OF")).toBe(false);
    expect(lossesOf(m, "parent_not_imported").map((l) => l.sourceRef)).toEqual([
      "task:c2",
    ]);
  });

  test("a file without the Name column, or with a quote that never closes, is refused by name", () => {
    expect(() => parseAsanaCsv("Task ID\n1", { zone: ASANA_ZONE })).toThrow(
      AsanaCsvError,
    );
    expect(() => parseAsanaCsv('Name\n"aberto', { zone: ASANA_ZONE })).toThrow(
      AsanaCsvError,
    );
  });
});
