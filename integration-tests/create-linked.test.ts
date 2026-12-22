import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  holdTransaction,
  type Link,
  linkList,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  type Headers,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  TASKS,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1242. `POST /tasks` and MCP `task_create` take `links` and create the
// task and its links in one transaction: a link the caller may not make refuses the whole create.

async function team() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    name: "Ana",
  });
  const gabrielCookie = await sessionCookieFor(gabriel);
  const anaCookie = await sessionCookieFor(ana);
  const gabrielKey = await createKeyByCookie(gabrielCookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  const anaKey = await createKeyByCookie(anaCookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  return {
    asGabriel: withCookie(gabrielCookie),
    asAna: withCookie(anaCookie),
    token: gabrielKey.token,
    anaToken: anaKey.token,
  };
}

async function counts() {
  return {
    tasks: await prisma.task.count(),
    links: await prisma.entityLink.count(),
    activities: await prisma.activity.count(),
  };
}

const postTask = (headers: Headers, body: unknown) =>
  json(TASKS, "POST", body, headers);

function kinds(links: Link[]) {
  return links.map((link) => [link.kind, link.task.id]).sort();
}

describeIntegration("a task created already linked", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("POST /tasks with links creates the task and every link, each read from the new task's side", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const parent = await createTask(asGabriel, {
      title: "pai",
      projectId: project.id,
    });
    const blocked = await createTask(asGabriel, {
      title: "bloqueada",
      projectId: project.id,
    });

    const created = await okJson<Task>(
      await postTask(asGabriel, {
        title: "nova",
        projectId: project.id,
        links: [
          { kind: "SUBTASK_OF", taskId: parent.id },
          { kind: "BLOCKS", taskId: blocked.id },
        ],
      }),
      201,
    );

    expect(kinds(created.links as Link[])).toEqual(
      [
        ["BLOCKS", blocked.id],
        ["SUBTASK_OF", parent.id],
      ].sort(),
    );
    expect(kinds(await linkList(asGabriel, parent.id))).toEqual([
      ["PARENT_OF", created.id],
    ]);
    expect(kinds(await linkList(asGabriel, blocked.id))).toEqual([
      ["BLOCKED_BY", created.id],
    ]);
    expect(
      await prisma.activity.count({ where: { action: "link.created" } }),
    ).toBe(2);
  });

  test("POST /tasks with a link to a task the caller cannot see, a SUBTASK_OF cycle or an unknown kind creates nothing", async () => {
    const { asGabriel, asAna } = await team();
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const visible = await createTask(asGabriel, {
      title: "pública",
      projectId: open.id,
    });
    const hidden = await createTask(asGabriel, {
      title: "secreta",
      projectId: secret.id,
    });
    const before = await counts();

    const invisible = await postTask(asAna, {
      title: "nova",
      projectId: open.id,
      links: [
        { kind: "RELATED", taskId: visible.id },
        { kind: "BLOCKS", taskId: hidden.id },
      ],
    });
    expect(invisible.status).toBe(404);
    expect(await invisible.text()).not.toContain("secreta");

    const cycle = await postTask(asGabriel, {
      title: "nova",
      projectId: open.id,
      links: [
        { kind: "SUBTASK_OF", taskId: visible.id },
        { kind: "PARENT_OF", taskId: visible.id },
      ],
    });
    expect(cycle.status).toBe(422);

    const unknownKind = await postTask(asGabriel, {
      title: "nova",
      projectId: open.id,
      links: [{ kind: "CHILD_OF", taskId: visible.id }],
    });
    expect(unknownKind.status).toBe(422);

    const missing = await postTask(asGabriel, {
      title: "nova",
      projectId: open.id,
      links: [{ kind: "RELATED", taskId: "999999" }],
    });
    expect(missing.status).toBe(404);

    expect(await counts()).toEqual(before);
    expect(await prisma.task.count({ where: { title: "nova" } })).toBe(0);
  });

  test("task_create with links creates the task and its links, the same as the REST route", async () => {
    const { asGabriel, token } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const current = await createTask(asGabriel, {
      title: "atual",
      projectId: project.id,
    });

    const { task } = await toolData<{ task: { id: string } }>(
      token,
      "task_create",
      {
        title: "subtarefa",
        projectId: project.id,
        links: [
          { kind: "SUBTASK_OF", taskId: `#${current.id}` },
          { kind: "PRECEDES", taskId: Number(current.id) },
        ],
      },
    );

    expect(kinds(await linkList(asGabriel, task.id))).toEqual(
      [
        ["PRECEDES", current.id],
        ["SUBTASK_OF", current.id],
      ].sort(),
    );
    expect(kinds(await linkList(asGabriel, current.id))).toEqual(
      [
        ["FOLLOWS", task.id],
        ["PARENT_OF", task.id],
      ].sort(),
    );
  });

  test("task_create with a link to a task the caller cannot see, a SUBTASK_OF cycle or an unknown kind creates nothing", async () => {
    const { asGabriel, token, anaToken } = await team();
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const visible = await createTask(asGabriel, {
      title: "pública",
      projectId: open.id,
    });
    const hidden = await createTask(asGabriel, {
      title: "secreta",
      projectId: secret.id,
    });
    const before = await counts();

    const invisible = await toolError(anaToken, "task_create", {
      title: "nova",
      projectId: open.id,
      links: [
        { kind: "RELATED", taskId: visible.id },
        { kind: "BLOCKS", taskId: hidden.id },
      ],
    });
    expect(invisible.code).toBe("not_found");
    expect(invisible.message).not.toContain("secreta");

    const cycle = await toolError(token, "task_create", {
      title: "nova",
      projectId: open.id,
      links: [
        { kind: "SUBTASK_OF", taskId: visible.id },
        { kind: "PARENT_OF", taskId: visible.id },
      ],
    });
    expect(cycle.code).toBe("unprocessable");

    const unknownKind = await toolError(token, "task_create", {
      title: "nova",
      projectId: open.id,
      links: [{ kind: "CHILD_OF", taskId: visible.id }],
    });
    expect(unknownKind.code).toBe("invalid_arguments");

    expect(await counts()).toEqual(before);
    expect(await prisma.task.count({ where: { title: "nova" } })).toBe(0);
  });
  // NOTE: Codex r2 on #1346. The create's activities are held to the end of the write, after every
  // lock its links wait on: one handed an id before the wait would sit uncommitted behind a later
  // write's, and a reader of `/changes` whose cursor passed that one would never see it.
  test("a create that waits on the subtask tree's lock records its activities after a write that committed meanwhile, on REST and MCP", async () => {
    const { TASK_LINK_TREE_LOCK_KEY } = await import(
      "@/api/features/tasks/links/links.service"
    );
    const { asGabriel, token } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const parent = await createTask(asGabriel, {
      title: "pai",
      projectId: project.id,
    });
    const other = await createTask(asGabriel, {
      title: "outra",
      projectId: project.id,
    });

    for (const [transport, create] of [
      [
        "REST",
        () =>
          postTask(asGabriel, {
            title: "filha REST",
            projectId: project.id,
            links: [{ kind: "SUBTASK_OF", taskId: parent.id }],
          }).then((res) => okJson<Task>(res, 201)),
      ],
      [
        "MCP",
        () =>
          toolData(token, "task_create", {
            title: "filha MCP",
            projectId: project.id,
            links: [{ kind: "SUBTASK_OF", taskId: parent.id }],
          }),
      ],
    ] as const) {
      const holder = holdTransaction(
        (tx) =>
          tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`,
      );
      await holder.held;
      const pending = create();
      await waitForLockWaiters(1);
      await okJson(
        await patchTask(asGabriel, other.id, { title: `outra ${transport}` }),
      );
      holder.release();
      await holder.done;
      await pending;

      const rows = await prisma.activity.findMany({
        orderBy: { id: "asc" },
        select: { id: true, action: true, after: true },
      });
      const createdAt = rows.findIndex(
        (row) =>
          row.action === "task.created" &&
          (row.after as { title?: string } | null)?.title ===
            `filha ${transport}`,
      );
      const patchedAt = rows.findIndex(
        (row) =>
          row.action === "task.updated" &&
          (row.after as { title?: string } | null)?.title ===
            `outra ${transport}`,
      );
      expect(`${transport} ${patchedAt >= 0 && createdAt > patchedAt}`).toBe(
        `${transport} true`,
      );
    }
  });
  // NOTE: Codex r3 on #1346. A create whose linked task was merged since (an offline create replayed
  // after a merge) is a 409 that names its rule, which the offline queue reads as a refusal.
  test("a link to a task merged since is a 409 with code merged, and creates nothing", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const parent = await createTask(asGabriel, {
      title: "pai",
      projectId: project.id,
    });
    const target = await createTask(asGabriel, {
      title: "alvo",
      projectId: project.id,
    });
    await okJson(
      await json(
        `${TASKS}/${parent.id}/merge`,
        "POST",
        { intoId: target.id },
        asGabriel,
      ),
    );
    const before = await counts();
    const refused = await postTask(asGabriel, {
      title: "nova",
      projectId: project.id,
      links: [{ kind: "SUBTASK_OF", taskId: parent.id }],
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "merged" });
    expect(await counts()).toEqual(before);
  });
  // NOTE: Codex r3 on #1346. A linked create takes its locks in the order the other writes take them:
  // a reorder holds the project's order lock and then the project's tasks, a move holds its task and
  // then the order lock of the project it goes to, and a merge holds the subtask tree's lock and then
  // the subscriptions'. A writer holding the first lock of each pair and
  // then asking for the second must not meet the create holding that second one, or Postgres aborts
  // one of the two as a deadlock.
  test("a linked create waits behind a reorder's, a move's and a merge's first lock instead of deadlocking with them", async () => {
    const { TASK_LINK_TREE_LOCK_KEY } = await import(
      "@/api/features/tasks/links/links.service"
    );
    const { SUBSCRIPTION_LOCK_KEY } = await import(
      "@/api/features/tasks/subscriptions/subscriptions.store"
    );
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const parent = await createTask(asGabriel, {
      title: "pai",
      projectId: project.id,
    });
    const projectRow = await prisma.project.findFirstOrThrow({
      where: { title: "P" },
      select: { id: true },
    });
    const parentRow = await prisma.task.findFirstOrThrow({
      where: { title: "pai" },
      select: { id: true },
    });
    const elsewhere = await createProject(asGabriel, { title: "Q" });
    const other = await createTask(asGabriel, {
      title: "outra",
      projectId: elsewhere.id,
    });
    const otherRow = await prisma.task.findFirstOrThrow({
      where: { title: "outra" },
      select: { id: true },
    });

    for (const [name, first, second] of [
      [
        "reorder",
        (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) =>
          tx.$executeRaw`SELECT pg_advisory_xact_lock(${-projectRow.id}::bigint)`,
        (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) =>
          tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${parentRow.id} FOR UPDATE`,
      ],
      [
        "move",
        (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) =>
          tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${otherRow.id} FOR UPDATE`,
        (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) =>
          tx.$executeRaw`SELECT pg_advisory_xact_lock(${-projectRow.id}::bigint)`,
      ],
      [
        "merge",
        (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) =>
          tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`,
        (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) =>
          tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUBSCRIPTION_LOCK_KEY}::bigint)`,
      ],
    ] as const) {
      let pending: Promise<Response> | null = null;
      const writer = prisma.$transaction(
        async (tx) => {
          await first(tx);
          pending = postTask(asGabriel, {
            title: `filha ${name}`,
            projectId: project.id,
            links: [
              { kind: "SUBTASK_OF", taskId: parent.id },
              { kind: "RELATED", taskId: other.id },
            ],
          });
          await waitForLockWaiters(1);
          // NOTE: what the create holds by now is what this second lock meets.
          await Bun.sleep(300);
          await second(tx);
        },
        { timeout: 20_000 },
      );
      const outcome = await writer.then(
        () => "committed",
        (error: Error) => error.message,
      );
      const created = await (pending as unknown as Promise<Response>);
      expect(`${name}: ${outcome} ${created.status}`).toBe(
        `${name}: committed 201`,
      );
    }
  });
});
