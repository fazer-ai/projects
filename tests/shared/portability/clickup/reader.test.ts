import { describe, expect, test } from "bun:test";
import {
  CLICKUP_ZONE,
  CU,
  clickUpWorkspace,
} from "@/../scripts/portability/clickup-fixtures";
import { parseClickUpWorkspace } from "@/shared/portability/clickup/parse";
import {
  CLICKUP_COMMENT_PAGE,
  CLICKUP_TASK_PAGE,
  ClickUpWorkspaceNotFound,
  readClickUpWorkspace,
} from "@/shared/portability/clickup/reader";
import type {
  ClickUpComment,
  ClickUpTask,
} from "@/shared/portability/clickup/types";
import { memoryStaging } from "@/shared/portability/http";
import { fakeClickUp } from "./fake";

// NOTE: A fake ClickUp API serving the fixture workspace the way the reference documents each route:
// tasks 100 a page with `last_page`, comments 25 a page from the newest, the next page starting at
// the oldest one held (and repeating it, as an anchor may), replies by comment.
function serve(options: { extraTasks?: number; extraComments?: number } = {}) {
  const fixture = clickUpWorkspace();
  const tasks: ClickUpTask[] = [...fixture.tasks];
  for (let i = 0; i < (options.extraTasks ?? 0); i++)
    tasks.push({
      id: `bulk-${i}`,
      name: `Em massa ${i}`,
      status: { status: "to do", type: "open" },
      list: { id: CU.listSprint },
    });
  const comments = { ...fixture.comments };
  const many: ClickUpComment[] = [];
  for (let i = 0; i < (options.extraComments ?? 0); i++)
    many.push({
      id: `m-${i}`,
      comment_text: `comentário ${i}`,
      date: String(1_800_000_000_000 - i * 1000),
      reply_count: "0",
    });
  if (many.length) comments[CU.waits] = many;
  const space = fixture.spaces[0];
  const route = (url: URL) => {
    const path = url.pathname.replace(/^\/api/, "");
    const q = url.searchParams;
    if (path === "/v2/team") return Response.json({ teams: [fixture.team] });
    if (path === `/v2/team/${CU.team}/space`)
      return Response.json({ spaces: [space?.space] });
    if (path === `/v2/space/${CU.space}/folder`)
      return Response.json({
        folders: space?.folders.filter((f) => !f.hidden),
      });
    if (path === `/v2/folder/${CU.folder}/list`)
      return Response.json({ lists: [{ id: CU.listSprint }] });
    if (path === `/v2/space/${CU.space}/list`)
      return Response.json({ lists: [{ id: CU.listIdeas }] });
    const listOne = /^\/v2\/list\/([^/]+)$/.exec(path);
    if (listOne)
      return Response.json(
        space?.lists.find((l) => l.list.id === listOne[1])?.list,
      );
    const listTasks = /^\/v2\/list\/([^/]+)\/task$/.exec(path);
    if (listTasks) {
      const inList = tasks.filter((t) => t.list?.id === listTasks[1]);
      const page = Number(q.get("page"));
      const slice = inList.slice(
        page * CLICKUP_TASK_PAGE,
        (page + 1) * CLICKUP_TASK_PAGE,
      );
      // NOTE: The list answer leaves the attachments out, as the reference shows.
      return Response.json({
        tasks: slice.map(({ attachments: _, ...t }) => t),
        last_page: (page + 1) * CLICKUP_TASK_PAGE >= inList.length,
      });
    }
    const taskComments = /^\/v2\/task\/([^/]+)\/comment$/.exec(path);
    if (taskComments) {
      const all = [...(comments[taskComments[1] ?? ""] ?? [])].sort(
        (a, b) => Number(b.date) - Number(a.date),
      );
      const startId = q.get("start_id");
      const from = startId ? all.findIndex((c) => c.id === startId) : 0;
      return Response.json({
        comments: all.slice(from, from + CLICKUP_COMMENT_PAGE),
      });
    }
    const replies = /^\/v2\/comment\/([^/]+)\/reply$/.exec(path);
    if (replies)
      return Response.json({
        comments: fixture.replies[replies[1] ?? ""] ?? [],
      });
    const taskOne = /^\/v2\/task\/([^/]+)$/.exec(path);
    if (taskOne) return Response.json(tasks.find((t) => t.id === taskOne[1]));
    return new Response("", { status: 404 });
  };
  return fakeClickUp(route);
}

describe("reading a ClickUp workspace through the API", () => {
  test("reads the tree, every task with its attachments, comments and replies, and parses like the fixture", async () => {
    const { client, seen } = serve();
    const read = await readClickUpWorkspace(client(), CU.team);
    expect(seen.every((s) => s.init.method === "GET")).toBe(true);
    expect(read.spaces[0]?.lists.map((l) => [l.list.id, l.folderId])).toEqual([
      [CU.listSprint, CU.folder],
      [CU.listIdeas, null],
    ]);
    expect(read.tasks.find((t) => t.id === CU.full)?.attachments).toHaveLength(
      1,
    );
    expect(read.comments[CU.full]?.map((c) => c.id)).toEqual([
      CU.comment2,
      CU.comment1,
    ]);
    expect(read.replies[CU.comment1]?.map((c) => c.id)).toEqual([CU.reply1]);
    const fromApi = parseClickUpWorkspace(read, { zone: CLICKUP_ZONE });
    const fromFixture = parseClickUpWorkspace(clickUpWorkspace(), {
      zone: CLICKUP_ZONE,
    });
    expect(fromApi.tasks.map((t) => t.sourceId).sort()).toEqual(
      fromFixture.tasks.map((t) => t.sourceId).sort(),
    );
    expect(fromApi.comments).toHaveLength(fromFixture.comments.length);
    expect(fromApi.attachments).toEqual(fromFixture.attachments);
  });

  test("asks for subtasks, closed tasks and the markdown description", async () => {
    const { client, seen } = serve();
    await readClickUpWorkspace(client(), CU.team);
    const listCall = seen.find((s) =>
      s.url.pathname.endsWith(`/list/${CU.listSprint}/task`),
    );
    expect(Object.fromEntries(listCall?.url.searchParams ?? [])).toMatchObject({
      subtasks: "true",
      include_closed: "true",
      include_markdown_description: "true",
    });
  });

  test("pages a List past 100 tasks until last_page", async () => {
    const { client, seen } = serve({ extraTasks: 101 });
    const read = await readClickUpWorkspace(client(), CU.team);
    const pages = seen
      .filter((s) => s.url.pathname.endsWith(`/list/${CU.listSprint}/task`))
      .map((s) => s.url.searchParams.get("page"));
    expect(pages).toEqual(["0", "1"]);
    expect(read.tasks.filter((t) => t.id.startsWith("bulk-"))).toHaveLength(
      101,
    );
  });

  test("pages comments 25 at a time from the oldest held, with no comment twice, even at exactly 25", async () => {
    for (const count of [25, 26, 60]) {
      const { client, seen } = serve({ extraComments: count });
      const read = await readClickUpWorkspace(client(), CU.team);
      const held = read.comments[CU.waits] ?? [];
      expect(held).toHaveLength(count);
      expect(new Set(held.map((c) => c.id)).size).toBe(count);
      const calls = seen.filter((s) =>
        s.url.pathname.endsWith(`/task/${CU.waits}/comment`),
      );
      expect(calls[1]?.url.searchParams.get("start_id")).toBe(
        `m-${CLICKUP_COMMENT_PAGE - 1}`,
      );
    }
  });

  test("a retried read with the same staging spends no request", async () => {
    const staging = memoryStaging();
    const first = serve();
    await readClickUpWorkspace(first.client(staging), CU.team);
    const second = serve();
    await readClickUpWorkspace(second.client(staging), CU.team);
    expect(first.seen.length).toBeGreaterThan(0);
    expect(second.seen).toHaveLength(0);
  });

  test("a workspace the token does not reach is refused by name", async () => {
    const { client } = serve();
    await expect(readClickUpWorkspace(client(), "123")).rejects.toBeInstanceOf(
      ClickUpWorkspaceNotFound,
    );
  });
});
