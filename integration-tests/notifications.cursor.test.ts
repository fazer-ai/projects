import { beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { people } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie } from "./helpers/principals";
import { createProject, createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#974. The Inbox's "Load more" continues from a cursor (the id of the last
// notification on screen), so notifications that arrive between two clicks neither repeat nor skip a
// row at the boundary, as an offset did. And the live reread of what is on screen reads down to the
// last row loaded, the new ones included, in one request.

interface Page {
  data: Array<{ id: string; task: { title: string } | null }>;
  total: number;
  nextCursor: string | null;
}

const list = async (headers: Record<string, string>, query = "") =>
  okJson<Page>(await api(`/api/v1/notifications${query}`, { headers }));

describeIntegration("the Inbox paged by cursor", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("notifications created between two Load more neither repeat nor go missing", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const assign = async (titles: string[]) => {
      for (const title of titles) {
        await createTask(asGabriel, {
          projectId: project.id,
          title,
          assigneeIds: [lucas.id.toString()],
        });
      }
      await dispatchPending(new Date());
    };
    const older = Array.from({ length: 12 }, (_, i) => `antiga ${i + 1}`);
    await assign(older);

    const seen: string[] = [];
    let page = await list(asLucas, "?limit=5");
    seen.push(...page.data.map((n) => n.task?.title ?? ""));
    expect(page.nextCursor).toBe(page.data.at(-1)?.id ?? "");
    // NOTE: three arrive at the top while the person reads: with an offset the next page would
    // start three rows earlier and repeat them.
    await assign(["nova 1", "nova 2", "nova 3"]);
    while (page.nextCursor) {
      page = await list(asLucas, `?limit=5&before=${page.nextCursor}`);
      seen.push(...page.data.map((n) => n.task?.title ?? ""));
    }
    expect(seen).toEqual([...older].reverse());
    expect(new Set(seen).size).toBe(seen.length);
  });

  test("the reread of what is on screen reads down to the last row loaded, the new ones first", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    for (const title of ["um", "dois", "três", "quatro", "cinco"]) {
      await createTask(asGabriel, {
        projectId: project.id,
        title,
        assigneeIds: [lucas.id.toString()],
      });
    }
    await dispatchPending(new Date());
    const first = await list(asLucas, "?limit=3");
    const tail = first.data.at(-1)?.id as string;
    await createTask(asGabriel, {
      projectId: project.id,
      title: "seis",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatchPending(new Date());
    const reread = await list(asLucas, `?through=${tail}`);
    expect(reread.data.map((n) => n.task?.title)).toEqual([
      "seis",
      "cinco",
      "quatro",
      "três",
    ]);
    // NOTE: the whole list's total, so the page knows there is more below what it holds.
    expect(reread.total).toBe(6);

    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read"],
    });
    expect(
      await toolData<unknown>(key.token, "notifications_list", {
        limit: 3,
        before: first.nextCursor,
      }),
    ).toEqual(await list(asLucas, `?limit=3&before=${first.nextCursor}`));
  });

  test("a cursor of 0 is a cursor, and a cursor does not combine with unreadFirst", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    await createTask(asGabriel, {
      projectId: project.id,
      title: "um",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatchPending(new Date());
    // NOTE: nothing has an id below 0, and every row has one from 0 up.
    expect((await list(asLucas, "?before=0")).data).toHaveLength(0);
    // NOTE: a full page with nothing below it is the last one.
    expect((await list(asLucas, "?limit=1")).nextCursor).toBeNull();
    // NOTE: the grouped order of unreadFirst pages by offset, so no cursor comes back with it.
    expect(
      (await list(asLucas, "?unreadFirst=true&limit=1")).nextCursor,
    ).toBeNull();
    expect((await list(asLucas, "?through=0")).data).toHaveLength(1);
    expect(
      (await list(asLucas, "?before=99999999999999999999999")).data,
    ).toHaveLength(1);

    const refused = await api(
      "/api/v1/notifications?unreadFirst=true&before=5",
      {
        headers: asLucas,
      },
    );
    expect(refused.status).toBe(422);
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read"],
    });
    expect(
      (
        await toolError(key.token, "notifications_list", {
          unreadFirst: true,
          through: "1",
        })
      ).code,
    ).toBe("invalid_arguments");
    expect(
      await toolData<{ data: unknown[] }>(key.token, "notifications_list", {
        before: "0",
      }),
    ).toMatchObject({ data: [] });
  });
});
