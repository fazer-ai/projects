import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { REPLIES_SHOWN } from "@/api/features/tasks/comments/comments.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { type Comment, people, postTaskComment } from "./helpers/collaboration";
import { toolData } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import {
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1240. Comments read in the order they were written, by createdAt with the
// id breaking a tie, and not by id: an import writes a comment's original date under a new id, and a
// task merge puts the comments of two tasks together.

type Reply = Comment & { parentId: string | null };
type Root = Reply & { replies: Reply[]; repliesCount: number };
type Page<T> = { data: T[]; total: number; limit: number; offset: number };

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.parse("2026-01-10T12:00:00.000Z");

async function dated(id: string, daysAfterBase: number): Promise<void> {
  await prisma.comment.update({
    where: { id: BigInt(id) },
    data: { createdAt: new Date(BASE + daysAfterBase * DAY) },
  });
}

async function setup() {
  const who = await people();
  const project = await createProject(who.asGabriel, { title: "Time" });
  const task = await createTask(who.asGabriel, {
    title: "Contrato",
    projectId: project.id,
  });
  return { ...who, task };
}

async function comment(
  headers: Record<string, string>,
  taskId: string,
  body: string,
): Promise<Reply> {
  return okJson<Reply>(await postTaskComment(headers, taskId, { body }), 201);
}

async function replyTo(
  headers: Record<string, string>,
  rootId: string,
  body: string,
): Promise<Reply> {
  return okJson<Reply>(
    await json(`/api/v1/comments/${rootId}/replies`, "POST", { body }, headers),
    201,
  );
}

const bodies = (rows: { body: string }[]) => rows.map((row) => row.body);

describeIntegration("comments in the order they were written", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("roots whose ids run against their dates list by date, page by date, and answer the same over MCP", async () => {
    const { asGabriel, task } = await setup();
    const newest = await comment(asGabriel, task.id, "terceiro");
    const oldest = await comment(asGabriel, task.id, "primeiro");
    const middle = await comment(asGabriel, task.id, "segundo");
    await dated(newest.id, 3);
    await dated(oldest.id, 1);
    await dated(middle.id, 2);

    const all = await okJson<Page<Root>>(
      await api(`/api/v1/tasks/${task.id}/comments`, { headers: asGabriel }),
      200,
    );
    expect(bodies(all.data)).toEqual(["primeiro", "segundo", "terceiro"]);

    const first = await okJson<Page<Root>>(
      await api(`/api/v1/tasks/${task.id}/comments?limit=2&offset=0`, {
        headers: asGabriel,
      }),
      200,
    );
    const second = await okJson<Page<Root>>(
      await api(`/api/v1/tasks/${task.id}/comments?limit=2&offset=2`, {
        headers: asGabriel,
      }),
      200,
    );
    expect([...bodies(first.data), ...bodies(second.data)]).toEqual([
      "primeiro",
      "segundo",
      "terceiro",
    ]);

    const key = (
      await createKeyByCookie(asGabriel.Cookie as string, {
        name: "claude",
        scopes: ["read"],
      })
    ).token;
    const viaMcp = await toolData<Page<Root>>(key, "task_comments", {
      taskId: task.id,
    });
    expect(bodies(viaMcp.data)).toEqual(["primeiro", "segundo", "terceiro"]);
  });

  test("two comments written in the same instant keep the order of their ids", async () => {
    const { asGabriel, task } = await setup();
    const a = await comment(asGabriel, task.id, "a");
    const b = await comment(asGabriel, task.id, "b");
    await dated(b.id, 1);
    await dated(a.id, 1);
    const all = await okJson<Page<Root>>(
      await api(`/api/v1/tasks/${task.id}/comments`, { headers: asGabriel }),
      200,
    );
    expect(bodies(all.data)).toEqual(["a", "b"]);
  });

  test("a thread shows its newest replies by date, oldest first, and the replies route lists and pages them by date", async () => {
    const { asGabriel, task } = await setup();
    const root = await comment(asGabriel, task.id, "raiz");
    const count = REPLIES_SHOWN + 2;
    const written: Reply[] = [];
    for (let i = 0; i < count; i++) {
      written.push(await replyTo(asGabriel, root.id, `r${i}`));
    }
    // NOTE: the first reply written is the newest by date, the last the oldest.
    for (const [i, row] of written.entries()) await dated(row.id, count - i);
    const byDate = written.map((row) => row.body).reverse();

    const page = await okJson<Page<Root>>(
      await api(`/api/v1/tasks/${task.id}/comments`, { headers: asGabriel }),
      200,
    );
    expect(page.data[0]?.repliesCount).toBe(count);
    expect(bodies(page.data[0]?.replies ?? [])).toEqual(
      byDate.slice(-REPLIES_SHOWN),
    );

    const replies = await okJson<Page<Reply>>(
      await api(`/api/v1/comments/${root.id}/replies`, { headers: asGabriel }),
      200,
    );
    expect(bodies(replies.data)).toEqual(byDate);

    const firstPage = await okJson<Page<Reply>>(
      await api(`/api/v1/comments/${root.id}/replies?limit=2&offset=0`, {
        headers: asGabriel,
      }),
      200,
    );
    expect(bodies(firstPage.data)).toEqual(byDate.slice(0, 2));
  });
});
