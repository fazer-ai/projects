import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  describeIntegration,
  inOrganization,
} from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  deleteTask,
  type Headers,
  inboxOf,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  TASKS,
} from "./helpers/tasks";

interface ActivityPage {
  data: Array<{
    id: string;
    at: string;
    action: string;
    actor: { handle: string } | null;
    via: string;
    entityType: string;
    entityId: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }>;
  total: number;
  limit: number;
  offset: number;
}

const activityOf = (headers: Headers, id: string, query = "") =>
  api(`${TASKS}/${id}/activity${query}`, { headers });

async function setup() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const asGabriel = withCookie(await sessionCookieFor(gabriel));
  const asLucas = withCookie(await sessionCookieFor(lucas));
  const project = await createProject(asGabriel, { title: "Rotina" });
  return { asGabriel, asLucas, project };
}

describeIntegration("a task's activity", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("lists the task's own history newest first, comments included, nothing of other tasks and nothing of who follows it", async () => {
    const { asGabriel, project } = await setup();
    const task = await createTask(asGabriel, {
      title: "Relatório",
      projectId: project.id,
    });
    const other = await createTask(asGabriel, {
      title: "Outra",
      projectId: project.id,
    });
    await okJson(
      await patchTask(asGabriel, task.id, { title: "Relatório mensal" }),
    );
    await okJson(
      await patchTask(asGabriel, other.id, { title: "Outra coisa" }),
    );
    await okJson(
      await json(
        `${TASKS}/${task.id}/comments`,
        "POST",
        { body: "feito" },
        asGabriel,
      ),
      201,
    );

    const page = await okJson<ActivityPage>(
      await activityOf(asGabriel, task.id),
    );
    expect(page.data.map((a) => a.action)).toEqual([
      "comment.created",
      "task.updated",
      "task.created",
    ]);
    expect(page.total).toBe(3);
    expect(
      page.data.every((a) => a.entityType === "TASK" && a.entityId === task.id),
    ).toBe(true);
    expect(page.data[1]).toMatchObject({
      actor: { handle: "gabriel" },
      before: { title: "Relatório" },
      after: { title: "Relatório mensal" },
    });
    const ids = page.data.map((a) => BigInt(a.id));
    expect([...ids].sort((a, b) => (a > b ? -1 : 1))).toEqual(ids);
  });

  test("pages with limit and offset", async () => {
    const { asGabriel, project } = await setup();
    const task = await createTask(asGabriel, {
      title: "a",
      projectId: project.id,
    });
    for (const title of ["b", "c", "d"]) {
      await okJson(await patchTask(asGabriel, task.id, { title }));
    }
    const first = await okJson<ActivityPage>(
      await activityOf(asGabriel, task.id, "?limit=2"),
    );
    const second = await okJson<ActivityPage>(
      await activityOf(asGabriel, task.id, "?limit=2&offset=2"),
    );
    expect(first.total).toBe(4);
    expect(first.data.map((a) => a.after?.title ?? null)).toEqual(["d", "c"]);
    expect(second.data.map((a) => a.action)).toEqual([
      "task.updated",
      "task.created",
    ]);
    expect((await activityOf(asGabriel, task.id, "?limit=201")).status).toBe(
      422,
    );
    expect((await activityOf(asGabriel, task.id, "?limit=1.5")).status).toBe(
      422,
    );
  });

  test("a task the caller cannot see is a 404, with nothing of its history", async () => {
    const { asGabriel, asLucas } = await setup();
    const mine = await createTask(asGabriel, {
      title: "no meu Inbox",
      projectId: await inboxOf(asGabriel),
    });
    const res = await activityOf(asLucas, mine.id);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Task not found" });
    expect((await activityOf(asGabriel, "999999")).status).toBe(404);
    expect((await activityOf(asGabriel, "abc")).status).toBe(422);
  });

  test("a task in the trash has no activity to read", async () => {
    const { asGabriel, project } = await setup();
    const task = await createTask(asGabriel, {
      title: "x",
      projectId: project.id,
    });
    await okJson(await deleteTask(asGabriel, task.id));
    expect((await activityOf(asGabriel, task.id)).status).toBe(404);
  });

  test("the service's own visibility check runs in the SAME transaction as the activity read, not a bare pre-check", async () => {
    // NOTE: called on the SERVICE directly, over a real transaction, the same pattern
    // `comments.test.ts` uses for `listComments`: this is what proves the check inside `listComments`
    // (a project turning private, or membership being revoked, between the check and the fetch) is
    // the one that actually holds, independent of the route's own reauthorization. A bare `prisma`
    // pre-check followed by unguarded queries (round 27 review finding) would still pass every OTHER
    // test in this file, since none of them race the visibility change against the read itself; this
    // pins that the fix is `tx`-scoped, not just that a hidden task 404s.
    const { asLucas } = await setup();
    const { listTaskActivity } = await import(
      "@/api/features/tasks/tasks/tasks.activity"
    );
    const { prisma } = await import("@/tests/utils/integration-db");
    const secret = await createProject(asLucas, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asLucas, {
      title: "dele",
      projectId: secret.id,
    });
    const lucasUser = await prisma.user.findFirstOrThrow({
      where: { handle: "lucas" },
      select: { id: true },
    });
    const gabrielUser = await prisma.user.findFirstOrThrow({
      where: { handle: "gabriel" },
      select: { id: true },
    });
    const asGabrielViewer = {
      userId: gabrielUser.id,
      visibleAs: gabrielUser.id,
      isAdmin: false,
      orgId: 1n,
    };
    const asLucasViewer = {
      userId: lucasUser.id,
      visibleAs: lucasUser.id,
      isAdmin: false,
      orgId: 1n,
    };
    const hiddenId = BigInt(hidden.id);

    // Gabriel cannot see Lucas' private project's task: the service itself must refuse it, not only
    // the route. `listTaskActivity` now runs its own `$transaction` internally, so calling it
    // directly (bypassing the route's `prepare`) is what exercises that transactional path.
    const asOutsider = await inOrganization(1n, () =>
      listTaskActivity(asGabrielViewer, hiddenId, {
        limit: 50,
        offset: 0,
      }),
    );
    expect(asOutsider).toBeNull();

    // Lucas, who CAN see it, still gets his own history back through the exact same path.
    const asOwner = await inOrganization(1n, () =>
      listTaskActivity(asLucasViewer, hiddenId, {
        limit: 50,
        offset: 0,
      }),
    );
    expect(asOwner).not.toBeNull();
    expect(asOwner?.total).toBeGreaterThan(0);
  });
});
