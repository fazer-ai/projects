import { beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  type Comment,
  deleteComment,
  follow,
  people,
  postProjectComment,
  postTaskComment,
  subscribeToProject,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie } from "./helpers/principals";
import { requestChanges, requestReview } from "./helpers/reviews";
import { createProject, createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#1350. What is unread of one task is one row of the Inbox and one on the bell.

type Headers = Record<string, string>;
interface Item {
  id: string;
  kind: string;
  path: string | null;
  readAt: string | null;
  excerpt: string | null;
  task: { id: string; title: string } | null;
}
interface Row extends Item {
  group: {
    count: number;
    ids: string[];
    actors: { handle: string }[];
    path: string | null;
    items: Item[];
    moreComments: number;
  } | null;
}
interface Page {
  data: Row[];
  total: number;
  unread: number;
  kindUnread: number;
  nextCursor: string | null;
}

const list = async (headers: Headers, query = "grouped=true") =>
  okJson<Page>(await api(`/api/v1/notifications?${query}`, { headers }));
const counts = async (headers: Headers) =>
  okJson<{ unread: number; unreadGrouped: number }>(
    await api("/api/v1/notifications/counts", { headers }),
  );
const write = async (headers: Headers, what: string, ids: string[]) =>
  okJson(
    await api(`/api/v1/notifications/${what}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    }),
  );

async function setup() {
  const { gabriel, lucas, asGabriel, asLucas } = await people();
  const project = await createProject(asGabriel, { title: "Site" });
  const assign = (title: string) =>
    createTask(asGabriel, {
      projectId: project.id,
      title,
      assigneeIds: [lucas.id.toString()],
    });
  const say = async (taskId: string, body: string) => {
    const comment = await okJson<Comment>(
      await postTaskComment(asGabriel, taskId, { body }),
      201,
    );
    await dispatchPending(new Date());
    return comment;
  };
  return { gabriel, lucas, asGabriel, asLucas, project, assign, say };
}

describeIntegration("the Inbox grouped by task", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("an assignment, comments and a mention of one task are one row, which leads to the oldest comment", async () => {
    const { gabriel, lucas, asLucas, assign, say } = await setup();
    const banner = await assign("Trocar o banner");
    await dispatchPending(new Date());
    const first = await say(banner.id, "Mudei o botão");
    await say(banner.id, "Subi as duas versões");
    await say(banner.id, "Ajustei o contraste");
    await say(banner.id, `@${lucas.handle} qual prefere?`);
    await assign("Outra");
    await dispatchPending(new Date());

    const page = await list(asLucas);
    expect(page.data.map((row) => row.task?.title)).toEqual([
      "Outra",
      "Trocar o banner",
    ]);
    expect(page).toMatchObject({ total: 2, unread: 2, kindUnread: 2 });
    expect(page.data[0]?.group).toBeNull();
    const group = page.data[1]?.group;
    expect(page.data[1]?.kind).toBe("mention");
    expect(group?.count).toBe(5);
    expect(group?.ids[0]).toBe(page.data[1]?.id as string);
    expect(group?.ids).toHaveLength(5);
    expect(group?.actors.map((each) => each.handle)).toEqual([gabriel.handle]);
    expect(group?.path).toBe(`/t/${banner.id}#c-${first.id}`);
    // NOTE: the mention and the assignment always, and the newest comment fills the third line.
    expect(group?.items.map((each) => each.kind)).toEqual([
      "mention",
      "comment",
      "assignment",
    ]);
    expect(group?.items[1]?.excerpt).toBe("Ajustei o contraste");
    expect(group?.moreComments).toBe(2);
    expect(await counts(asLucas)).toEqual({ unread: 6, unreadGrouped: 2 });

    const flat = await list(asLucas, "limit=50");
    expect(flat).toMatchObject({ total: 6, unread: 6 });
    expect(flat.data.every((row) => row.group === null)).toBe(true);
  });

  test("read together they stay one row, what comes later is another, and unread again they join it", async () => {
    const { asLucas, assign, say } = await setup();
    const task = await assign("Trocar o banner");
    await say(task.id, "um");
    const [row] = (await list(asLucas)).data;
    await write(asLucas, "read", row?.group?.ids ?? []);
    expect((await counts(asLucas)).unreadGrouped).toBe(0);
    await say(task.id, "dois");

    const after = await list(asLucas);
    expect(after.data.map((each) => each.group?.count ?? 1)).toEqual([1, 2]);
    expect(after.data.map((each) => each.readAt === null)).toEqual([
      true,
      false,
    ]);
    expect(after.data[1]?.group?.ids).toEqual(row?.group?.ids as string[]);
    expect(after.unread).toBe(1);

    await write(asLucas, "unread", after.data[1]?.group?.ids ?? []);
    const joined = await list(asLucas);
    expect(joined.data.map((each) => each.group?.count)).toEqual([3]);

    await write(asLucas, "archive", joined.data[0]?.group?.ids ?? []);
    expect((await list(asLucas)).data).toEqual([]);
    const archived = await list(asLucas, "grouped=true&archived=true");
    expect(archived.data.map((each) => each.group?.count)).toEqual([3]);
  });

  test("a row of hundreds is read and archived whole, on REST and MCP", async () => {
    const { lucas, asLucas, assign } = await setup();
    const task = await assign("Trocar o banner");
    await dispatchPending(new Date());
    const [seed] = await prisma.notification.findMany({
      where: { userId: lucas.id, channel: "WEB" },
    });
    if (!seed) throw new Error("no notification to copy");
    const { id: _id, payload, ...rest } = seed;
    await prisma.notification.createMany({
      data: Array.from({ length: 450 }, (_, i) => ({
        ...rest,
        payload: payload as object,
        dedupeKey: `${seed.dedupeKey}:${i}`,
      })),
    });
    const shape = async (query: string) =>
      (await list(asLucas, query)).data.map((row) => [
        row.task?.id,
        row.group?.count,
      ]);
    const ids = (await list(asLucas)).data[0]?.group?.ids ?? [];
    expect(ids).toHaveLength(451);
    await write(asLucas, "read", ids);
    expect(await shape("grouped=true")).toEqual([[task.id, 451]]);
    await write(asLucas, "archive", ids);
    expect(await shape("grouped=true&archived=true")).toEqual([[task.id, 451]]);

    await prisma.notification.updateMany({
      where: { userId: lucas.id },
      data: { archivedAt: null, readAt: null },
    });
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    for (const [tool, query] of [
      ["notifications_read", "grouped=true"],
      ["notifications_unread", "grouped=true"],
      ["notifications_archive", "grouped=true&archived=true"],
    ] as const) {
      expect(
        await toolData<{ updated: number }>(key.token, tool, { ids }),
      ).toMatchObject({ updated: 451 });
      expect(await shape(query)).toEqual([[task.id, 451]]);
    }
  });

  test("a row leads to its oldest comment that was not deleted", async () => {
    const { lucas, asGabriel, asLucas, assign, say } = await setup();
    const task = await assign("Trocar o banner");
    const said = [
      await say(task.id, `@${lucas.handle} um`),
      await say(task.id, "dois"),
      await say(task.id, "três"),
      await say(task.id, "quatro"),
      await say(task.id, "cinco"),
    ];
    const lead = async () => (await list(asLucas)).data[0]?.group?.path;
    const at = (i: number) => `/t/${task.id}#c-${said[i]?.id}`;
    await write(
      asLucas,
      "read",
      (await list(asLucas)).data[0]?.group?.ids ?? [],
    );
    expect(await lead()).toBe(at(0));
    for (const [gone, next] of [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 4],
      // NOTE: with none left, the oldest one, whose panel says it was removed.
      [4, 0],
    ] as const) {
      const res = await deleteComment(asGabriel, said[gone]?.id as string);
      expect(res.ok).toBe(true);
      await dispatchPending(new Date());
      expect(await lead()).toBe(at(next));
    }
  });

  test("a request for changes is a comment too: the row leads to it when it is the oldest", async () => {
    const { gabriel, asGabriel, asLucas, assign, say } = await setup();
    const task = await assign("Trocar o banner");
    await okJson(
      await requestReview(asLucas, task.id, {
        approverId: gabriel.id.toString(),
      }),
      201,
    );
    const { comment } = await okJson<{ comment: Comment }>(
      await requestChanges(asGabriel, task.id, { comment: "Falta o anexo" }),
    );
    await dispatchPending(new Date());
    await say(task.id, "Ajustei o contraste");
    const [row] = (await list(asLucas)).data;
    expect(row?.group?.items.map((each) => each.kind)).toContain("review");
    expect(row?.group?.path).toBe(`/t/${task.id}#c-${comment.id}`);
  });

  test("pages by row: no row repeats, is skipped or comes cut in half", async () => {
    const { asLucas, assign, say } = await setup();
    const tasks = [];
    for (const title of ["a", "b", "c", "d", "e"])
      tasks.push(await assign(title));
    await dispatchPending(new Date());
    // NOTE: the comments come after every assignment, so each row spans the others' ids.
    for (const task of tasks) await say(task.id, "oi");

    const rows: Row[] = [];
    let page = await list(asLucas, "grouped=true&limit=2");
    rows.push(...page.data);
    await say(tasks[4]?.id as string, "chegou no meio");
    while (page.nextCursor) {
      page = await list(
        asLucas,
        `grouped=true&limit=2&before=${page.nextCursor}`,
      );
      rows.push(...page.data);
    }
    expect(rows.map((row) => row.task?.title)).toEqual([
      "e",
      "d",
      "c",
      "b",
      "a",
    ]);
    expect(rows.map((row) => row.group?.count)).toEqual([2, 2, 2, 2, 2]);
    const second = await list(asLucas, "grouped=true&limit=2&offset=2");
    expect(second.data.map((row) => row.task?.title)).toEqual(["c", "b"]);
    expect(second.total).toBe(5);
  });

  test("a filter by kind holds only that kind, and ids bring their whole row", async () => {
    const { asLucas, assign, say } = await setup();
    const task = await assign("Trocar o banner");
    await say(task.id, "um");
    await say(task.id, "dois");
    const comments = await list(asLucas, "grouped=true&kind=comment");
    expect(comments.data.map((row) => row.group?.count)).toEqual([2]);
    expect(comments).toMatchObject({ kindUnread: 1, unread: 1 });

    const whole = (await list(asLucas)).data[0]?.group?.ids ?? [];
    const byOne = await list(asLucas, `grouped=true&ids=${whole[2]}`);
    expect(byOne.data.map((row) => row.group?.ids)).toEqual([whole]);
  });

  test("people act apart, and a hidden task leaves the count", async () => {
    const { gabriel, lucas, asGabriel, asLucas, assign } = await setup();
    const task = await assign("Trocar o banner");
    await follow(asGabriel, task.id, gabriel.id.toString());
    await okJson(await postTaskComment(asLucas, task.id, { body: "oi" }), 201);
    await dispatchPending(new Date());
    expect((await list(asGabriel)).data.map((row) => row.kind)).toEqual([
      "comment",
    ]);
    expect((await counts(asLucas)).unreadGrouped).toBe(1);
    await okJson(
      await api(`/api/v1/tasks/${task.id}`, {
        method: "DELETE",
        headers: asGabriel,
      }),
    );
    expect(await counts(asLucas)).toEqual({ unread: 0, unreadGrouped: 0 });
    expect(lucas.id).not.toBe(gabriel.id);
  });

  test("a project's comments stay one row each, beside the row of a task", async () => {
    const { asGabriel, asLucas, project, assign, say } = await setup();
    await okJson(await subscribeToProject(asLucas, project.id));
    for (const body of ["um", "dois"]) {
      await okJson(
        await postProjectComment(asGabriel, project.id, { body }),
        201,
      );
      await dispatchPending(new Date());
    }
    const task = await assign("Trocar o banner");
    await say(task.id, "três");
    await say(task.id, "quatro");
    const { data, total } = await list(asLucas);
    expect(
      data.map((row) => [row.task?.id ?? null, row.group?.count ?? null]),
    ).toEqual([
      [task.id, expect.any(Number)],
      [null, null],
      [null, null],
    ]);
    expect(total).toBe(3);
    expect((await counts(asLucas)).unreadGrouped).toBe(3);
  });

  test("an order that is not newest first is refused, on REST and MCP, and the tool answers the same rows", async () => {
    const { asLucas, assign, say } = await setup();
    const task = await assign("Trocar o banner");
    await say(task.id, "um");
    for (const extra of ["unreadFirst=true", "through=1"]) {
      const refused = await api(`/api/v1/notifications?grouped=true&${extra}`, {
        headers: asLucas,
      });
      expect(refused.status).toBe(422);
    }
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read"],
    });
    expect(
      (
        await toolError(key.token, "notifications_list", {
          grouped: true,
          unreadFirst: true,
        })
      ).code,
    ).toBe("invalid_arguments");
    expect(
      await toolData<Page>(key.token, "notifications_list", { grouped: true }),
    ).toEqual(await list(asLucas));
  });
});
