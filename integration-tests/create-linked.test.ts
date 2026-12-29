import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import * as entityNumbers from "@/api/lib/entity-numbers";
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
  createLabel,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  moveTask,
  okJson,
  patchTask,
  reorderTasks,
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

    // NOTE: past the ceiling of an id, so it is a number no task can have.
    const pastCeiling = await postTask(asGabriel, {
      title: "nova",
      projectId: open.id,
      links: [{ kind: "RELATED", taskId: "9".repeat(30) }],
    });
    expect(pastCeiling.status).toBe(404);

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
    const next = await createTask(asGabriel, {
      title: "seguinte",
      projectId: project.id,
    });

    const { task } = await toolData<{ task: { id: string } }>(
      token,
      "task_create",
      {
        title: "subtarefa",
        projectId: project.id,
        links: [
          { kind: "PRECEDES", taskId: Number(next.id) },
          { kind: "SUBTASK_OF", taskId: `#${current.id}` },
        ],
      },
    );

    expect(kinds(await linkList(asGabriel, task.id))).toEqual(
      [
        ["PRECEDES", next.id],
        ["SUBTASK_OF", current.id],
      ].sort(),
    );
    expect(kinds(await linkList(asGabriel, current.id))).toEqual([
      ["PARENT_OF", task.id],
    ]);
    expect(kinds(await linkList(asGabriel, next.id))).toEqual([
      ["FOLLOWS", task.id],
    ]);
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
  // NOTE: Codex r3 on #1346 and fazer-ai/projects#1356. The other writes take the same locks in
  // orders that contradict each other: a reorder holds the project's order lock and then the project's tasks, a move holds its task and
  // then the order lock of the project it goes to, a merge holds its two tasks in id order wherever
  // they are, and then the subtask tree's lock and the subscriptions'. A writer holding the first lock of each pair and
  // then asking for the second must not meet the create holding that second one, or Postgres aborts
  // one of the two as a deadlock.
  type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
  const holdTask = (tx: Tx, id: bigint) =>
    tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
  const holdKey = (tx: Tx, key: bigint | number) =>
    tx.$executeRaw`SELECT pg_advisory_xact_lock(${key}::bigint)`;
  // NOTE: "here" is a task in the project the create names, older than "elsewhere", one in another
  // project, and "captured" is one in the Inbox.
  interface Held {
    here: { id: bigint; projectId: bigint };
    elsewhere: { id: bigint };
    captured: { id: bigint; projectId: bigint };
    tree: bigint | number;
    subscriptions: bigint | number;
  }

  const writers: Array<
    [
      name: string,
      inbox: boolean,
      first: (tx: Tx, held: Held) => PromiseLike<unknown>,
      second: (tx: Tx, held: Held) => PromiseLike<unknown>,
    ]
  > = [
    [
      "a reorder of the project",
      false,
      (tx, { here }) => holdKey(tx, -here.projectId),
      (tx, { here }) => holdTask(tx, here.id),
    ],
    [
      "a reorder of the Inbox a create with no project goes to",
      true,
      (tx, { captured }) => holdKey(tx, -captured.projectId),
      (tx, { captured }) => holdTask(tx, captured.id),
    ],
    [
      "a move into the project",
      false,
      (tx, { elsewhere }) => holdTask(tx, elsewhere.id),
      (tx, { here }) => holdKey(tx, -here.projectId),
    ],
    [
      "a merge of a task of the project with one of another",
      false,
      (tx, { here }) => holdTask(tx, here.id),
      (tx, { elsewhere }) => holdTask(tx, elsewhere.id),
    ],
    [
      "a merge that already holds the subtask tree",
      false,
      (tx, { tree }) => holdKey(tx, tree),
      (tx, { subscriptions }) => holdKey(tx, subscriptions),
    ],
  ];

  test.each(writers)(
    "a linked create and %s both go through",
    async (_name, inbox, first, second) => {
      const { TASK_LINK_TREE_LOCK_KEY } = await import(
        "@/api/features/tasks/links/links.service"
      );
      const { SUBSCRIPTION_LOCK_KEY } = await import(
        "@/api/features/tasks/subscriptions/subscriptions.store"
      );
      const { asGabriel } = await team();
      const project = await createProject(asGabriel, { title: "P" });
      const here = await createTask(asGabriel, {
        title: "aqui",
        projectId: project.id,
      });
      const other = await createProject(asGabriel, { title: "Q" });
      const elsewhere = await createTask(asGabriel, {
        title: "fora",
        projectId: other.id,
      });
      const captured = await createTask(asGabriel, { title: "capturada" });
      const row = (title: string) =>
        prisma.task.findFirstOrThrow({
          where: { title },
          select: { id: true, projectId: true },
        });
      const held: Held = {
        here: await row("aqui"),
        elsewhere: await row("fora"),
        captured: await row("capturada"),
        tree: TASK_LINK_TREE_LOCK_KEY,
        subscriptions: SUBSCRIPTION_LOCK_KEY,
      };
      const body = inbox
        ? { links: [{ kind: "RELATED", taskId: captured.id }] }
        : {
            projectId: project.id,
            links: [
              { kind: "SUBTASK_OF", taskId: here.id },
              { kind: "RELATED", taskId: elsewhere.id },
            ],
          };

      let pending: Promise<Response> | null = null;
      const writer = prisma.$transaction(
        async (tx) => {
          await first(tx, held);
          pending = postTask(asGabriel, { title: "nova", ...body });
          await waitForLockWaiters(1);
          // NOTE: what the create holds by now is what this second lock meets.
          await Bun.sleep(300);
          await second(tx, held);
        },
        { timeout: 20_000 },
      );
      const outcome = await writer.then(
        () => "committed",
        (error: Error) => error.message,
      );
      const created = await (pending as unknown as Promise<Response>);
      expect({ outcome, created: created.status }).toEqual({
        outcome: "committed",
        created: 201,
      });
      const { id } = (await created.json()) as Task;
      expect(await linkList(asGabriel, id)).toHaveLength(body.links.length);
    },
  );

  // NOTE: fazer-ai/projects#1360. The Inbox is born while a linked create waits for the subtask tree
  // with no Inbox to lock. The next one finds it, and holds its order lock while it waits for the tree
  // too: the first, once it has the tree, must not ask for that lock holding the tree.
  test("two linked captures go through when the Inbox is born while the first waits for the subtask tree", async () => {
    const { TASK_LINK_TREE_LOCK_KEY } = await import(
      "@/api/features/tasks/links/links.service"
    );
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const parent = await createTask(asGabriel, {
      title: "pai",
      projectId: project.id,
    });
    const inboxes = () =>
      prisma.project.count({
        where: { kind: "PERSONAL", tasks: { none: {} } },
      });
    expect(await inboxes()).toBe(0);
    const capture = (title: string) =>
      postTask(asGabriel, {
        title,
        links: [{ kind: "SUBTASK_OF", taskId: parent.id }],
      });
    const tree = holdTransaction((tx) => holdKey(tx, TASK_LINK_TREE_LOCK_KEY));
    await tree.held;
    const first = capture("primeira");
    await waitForLockWaiters(1);
    await okJson(
      await json("/api/v1/projects/tree", "GET", undefined, asGabriel),
    );
    expect(await inboxes()).toBe(1);
    const second = capture("segunda");
    await waitForLockWaiters(2);
    tree.release();
    await tree.done;

    expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([
      201, 201,
    ]);
    expect(await linkList(asGabriel, parent.id)).toHaveLength(2);
  });

  test("a linked capture that is what creates the Inbox records its birth, once and before the task", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const parent = await createTask(asGabriel, {
      title: "pai",
      projectId: project.id,
    });
    await okJson(
      await postTask(asGabriel, {
        title: "nova",
        links: [{ kind: "SUBTASK_OF", taskId: parent.id }],
      }),
      201,
    );
    const inbox = await prisma.project.findFirstOrThrow({
      where: { kind: "PERSONAL" },
      select: { id: true },
    });
    const rows = await prisma.activity.findMany({
      orderBy: { id: "desc" },
      take: 4,
      select: { action: true, entityType: true, entityId: true },
    });
    const born = rows.filter(
      (row) => row.entityType === "PROJECT" && row.entityId === inbox.id,
    );
    expect(born.map((row) => row.action)).toEqual(["project.created"]);
    const actions = rows.reverse().map((row) => row.action);
    expect(actions.indexOf("project.created")).toBeLessThan(
      actions.indexOf("task.created"),
    );
  });

  // NOTE: fazer-ai/projects#1360. A label being deleted waits for the tasks that carry it, and a move
  // holding one of them may be waiting for the project's order lock: the holder below stands for both.
  test.each(["REST", "MCP"])(
    "a linked create that waits for a label does not hold the project's order lock, on %s",
    async (transport) => {
      const { asGabriel, token } = await team();
      const project = await createProject(asGabriel, { title: "P" });
      const target = await createTask(asGabriel, {
        title: "alvo",
        projectId: project.id,
      });
      const label = await createLabel(asGabriel, { title: "urgente" });
      const { projectId } = await prisma.task.findFirstOrThrow({
        where: { title: "alvo" },
        select: { projectId: true },
      });
      const body = {
        title: "nova",
        projectId: project.id,
        labelIds: [label.id],
        links: [{ kind: "RELATED", taskId: target.id }],
      };
      let pending: Promise<unknown> | null = null;
      const outcome = await prisma
        .$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "labels" WHERE "title" = 'urgente' FOR UPDATE`;
            pending =
              transport === "REST"
                ? postTask(asGabriel, body).then((res) => okJson(res, 201))
                : toolData(token, "task_create", body);
            pending.catch(() => {});
            await waitForLockWaiters(1);
            await Bun.sleep(300);
            await holdKey(tx, -projectId);
          },
          { timeout: 20_000 },
        )
        .then(
          () => "committed",
          (error: Error) => error.message,
        );
      expect(outcome).toBe("committed");
      await (pending as unknown as Promise<unknown>);
      expect(await linkList(asGabriel, target.id)).toHaveLength(1);
    },
  );

  // NOTE: fazer-ai/projects#1360. A plain capture holds its status, and then asks for the order lock
  // of the project it lands in. A replacement of the statuses holds one and waits for the capture's.
  // Whoever asks for the first status must not hold that order lock meanwhile, or the three wait for
  // each other.
  describe("a capture, a replacement of the statuses and a third write", () => {
    type Third = (at: {
      headers: Headers;
      project: { id: string };
      other: { id: string };
      trashed: { id: string };
      inside: { id: string };
      statusId: string;
    }) => Promise<Response>;
    const thirds: Array<
      [name: string, inbox: boolean, status: number, third: Third]
    > = [
      [
        "a linked create in the Inbox",
        true,
        201,
        ({ headers, other, statusId }) =>
          postTask(headers, {
            title: "nova",
            statusId,
            links: [{ kind: "RELATED", taskId: other.id }],
          }),
      ],
      [
        "a linked create in a project",
        false,
        201,
        ({ headers, project, other, statusId }) =>
          postTask(headers, {
            title: "nova",
            projectId: project.id,
            statusId,
            links: [{ kind: "RELATED", taskId: other.id }],
          }),
      ],
      [
        "a move into a project of another workflow",
        false,
        200,
        ({ headers, project, other }) =>
          moveTask(headers, other.id, project.id),
      ],
      [
        "a restore into the project its own was merged into, of another workflow",
        false,
        200,
        ({ headers, trashed }) =>
          json(`${TASKS}/${trashed.id}/restore`, "POST", {}, headers),
      ],
      [
        "a reorder into another status",
        false,
        200,
        ({ headers, inside, statusId }) =>
          reorderTasks(headers, { ids: [inside.id], statusId }),
      ],
    ];
    test.each(thirds)(
      "%s all go through",
      async (_name, inbox, code, third) => {
        const { asGabriel } = await team();
        const project = await createProject(asGabriel, { title: "P" });
        const q = await createProject(asGabriel, { title: "Q" });
        const other = await createTask(asGabriel, {
          title: "fora",
          projectId: q.id,
        });
        const gone = await createProject(asGabriel, { title: "R" });
        const trashed = await createTask(asGabriel, {
          title: "na lixeira",
          projectId: gone.id,
        });
        await okJson(await deleteTask(asGabriel, trashed.id));
        const { id: workflow } = await okJson<{ id: string }>(
          await json("/api/v1/workflows", "POST", { name: "Outro" }, asGabriel),
          201,
        );
        await okJson(
          await json(
            `/api/v1/projects/${project.id}/workflow`,
            "PUT",
            { workflowId: workflow },
            asGabriel,
          ),
        );
        await okJson(
          await json(
            `/api/v1/projects/${gone.id}/merge`,
            "POST",
            { intoId: project.id },
            asGabriel,
          ),
        );
        const inside = await createTask(asGabriel, {
          title: "dentro",
          projectId: project.id,
        });
        await createTask(asGabriel, { title: "capturada" });
        const landing = await prisma.project.findFirstOrThrow({
          where: inbox ? { kind: "PERSONAL" } : { title: "P" },
          select: { id: true, workflowId: true },
        });
        const statuses = await prisma.taskStatus.findMany({
          where: { workflowId: landing.workflowId },
          orderBy: { id: "asc" },
          select: { id: true },
        });
        const small = statuses[0];
        const big = statuses.at(-1);
        if (!small || !big) throw new Error("no statuses");
        const holdStatus = (tx: Tx, id: bigint) =>
          tx.$queryRaw`SELECT "id" FROM "task_statuses" WHERE "id" = ${id} FOR UPDATE`;

        let pending: Promise<Response> | null = null;
        let replacement: Promise<string> | null = null;
        const outcomeOf = (run: Promise<unknown>) =>
          run.then(
            () => "committed",
            (error: Error) => error.message,
          );
        const capture = await outcomeOf(
          prisma.$transaction(
            async (tx) => {
              await tx.$queryRaw`SELECT "id" FROM "task_statuses" WHERE "id" = ${big.id} FOR SHARE`;
              replacement = outcomeOf(
                prisma.$transaction(
                  async (inner) => {
                    await holdStatus(inner, small.id);
                    await holdStatus(inner, big.id);
                  },
                  { timeout: 20_000 },
                ),
              );
              await waitForLockWaiters(1);
              pending = third({
                headers: asGabriel,
                project,
                other,
                trashed,
                inside,
                statusId: small.id.toString(),
              });
              await waitForLockWaiters(2);
              await Bun.sleep(300);
              await holdKey(tx, -landing.id);
            },
            { timeout: 20_000 },
          ),
        );
        const response = await (pending as unknown as Promise<Response>);
        expect({
          capture,
          replacement: await (replacement as unknown as Promise<string>),
          third: response.status,
        }).toEqual({
          capture: "committed",
          replacement: "committed",
          third: code,
        });
      },
    );
  });

  // NOTE: fazer-ai/projects#1360. The insert of an Inbox holds the organization's number counter to the
  // commit, so a restore waits for its task's status before creating one, never after. The Inbox born
  // meanwhile here would wait for an insert the restore had already made.
  test("a restore that waits for its task's status has not created the Inbox yet", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "na lixeira",
      projectId: project.id,
    });
    await okJson(await deleteTask(asGabriel, task.id));
    await okJson(
      await json(
        `/api/v1/projects/${project.id}/archive`,
        "POST",
        {},
        asGabriel,
      ),
    );
    const { statusId } = await prisma.task.findFirstOrThrow({
      where: { title: "na lixeira" },
      select: { statusId: true },
    });
    const inboxes = () =>
      prisma.project.count({
        where: { kind: "PERSONAL", tasks: { none: {} } },
      });
    expect(await inboxes()).toBe(0);
    const status = holdTransaction(
      (tx) =>
        tx.$queryRaw`SELECT "id" FROM "task_statuses" WHERE "id" = ${statusId} FOR UPDATE`,
    );
    await status.held;
    const restore = json(`${TASKS}/${task.id}/restore`, "POST", {}, asGabriel);
    await waitForLockWaiters(1);
    const tree = json("/api/v1/projects/tree", "GET", undefined, asGabriel);
    const first = await Promise.race([
      tree.then(() => "born"),
      waitForLockWaiters(2).then(() => "waiting"),
    ]);
    status.release();
    await status.done;
    expect(first).toBe("born");
    expect((await tree).status).toBe(200);
    expect((await restore).status).toBe(200);
    expect(
      await prisma.task.count({
        where: { title: "na lixeira", project: { kind: "PERSONAL" } },
      }),
    ).toBe(1);
  });

  // NOTE: fazer-ai/projects#1360. A write re-plans the reminders of the tasks it touched at its end, by
  // the status of each. A status being replaced must not find it holding the project's order lock or
  // the subtask tree meanwhile, which a create holding another status may be waiting for.
  describe("a write on a task with a reminder that waits for its status", () => {
    interface Fixture {
      headers: Headers;
      task: { id: string };
      into: { id: string };
      from: { id: string };
      project: { id: string };
    }
    const writes: Array<
      [
        name: string,
        lock: "order" | "tree",
        prepare: (at: Fixture) => Promise<unknown>,
        write: (at: Fixture) => Promise<Response>,
      ]
    > = [
      [
        "a move into a project of the same workflow",
        "order",
        async () => {},
        ({ headers, task, project }) => moveTask(headers, task.id, project.id),
      ],
      [
        "a reorder that keeps the status",
        "order",
        ({ headers, task, project }) => moveTask(headers, task.id, project.id),
        ({ headers, task }) => reorderTasks(headers, { ids: [task.id] }),
      ],
      [
        "a restore into the project its own was merged into",
        "order",
        async ({ headers, task, from, project }) => {
          await okJson(await deleteTask(headers, task.id));
          await okJson(
            await json(
              `/api/v1/projects/${from.id}/merge`,
              "POST",
              { intoId: project.id },
              headers,
            ),
          );
        },
        ({ headers, task }) =>
          json(`${TASKS}/${task.id}/restore`, "POST", {}, headers),
      ],
      [
        "a merge",
        "tree",
        async () => {},
        ({ headers, task, into }) =>
          json(
            `${TASKS}/${into.id}/merge`,
            "POST",
            { intoId: task.id },
            headers,
          ),
      ],
      [
        "the undo of a merge",
        "tree",
        ({ headers, task, into }) =>
          json(
            `${TASKS}/${into.id}/merge`,
            "POST",
            { intoId: task.id },
            headers,
          ),
        ({ headers, into }) =>
          json(`${TASKS}/${into.id}/unmerge`, "POST", {}, headers),
      ],
    ];
    test.each(writes)(
      "%s lets go through whoever holds that status and asks for the lock",
      async (_name, lock, prepare, write) => {
        const { TASK_LINK_TREE_LOCK_KEY } = await import(
          "@/api/features/tasks/links/links.service"
        );
        const { asGabriel } = await team();
        const project = await createProject(asGabriel, { title: "P" });
        const q = await createProject(asGabriel, { title: "Q" });
        const task = await createTask(asGabriel, {
          title: "com lembrete",
          projectId: q.id,
        });
        const into = await createTask(asGabriel, {
          title: "outra",
          projectId: q.id,
        });
        await okJson(
          await json(
            `${TASKS}/${task.id}/reminders`,
            "POST",
            { remindAt: "2099-11-29T08:30:00-03:00" },
            asGabriel,
          ),
          201,
        );
        const at = { headers: asGabriel, task, into, from: q, project };
        await prepare(at);
        const { id: projectId } = await prisma.project.findFirstOrThrow({
          where: { title: "P" },
          select: { id: true },
        });
        let pending: Promise<Response> | null = null;
        const outcome = await prisma
          .$transaction(
            async (tx) => {
              await tx.$queryRaw`SELECT "id" FROM "task_statuses" WHERE "id" = (SELECT "status_id" FROM "tasks" WHERE "title" = 'com lembrete') FOR UPDATE`;
              pending = write(at);
              await waitForLockWaiters(1);
              await Bun.sleep(300);
              await holdKey(
                tx,
                lock === "tree" ? TASK_LINK_TREE_LOCK_KEY : -projectId,
              );
            },
            { timeout: 20_000 },
          )
          .then(
            () => "committed",
            (error: Error) => error.message,
          );
        const response = await (pending as unknown as Promise<Response>);
        expect({ outcome, status: response.status }).toEqual({
          outcome: "committed",
          status: 200,
        });
      },
    );
  });

  // NOTE: fazer-ai/projects#1360. A merge holds the subtask tree, and the tasks linked to the merged one
  // only have that link repointed: the status of one of them is not the merge's to wait for.
  test("a merge does not wait for the status of a task linked to the merged one", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const make = (title: string) =>
      createTask(asGabriel, { title, projectId: project.id });
    const linked = await make("com lembrete");
    const source = await make("fonte");
    const target = await make("alvo");
    await okJson(
      await json(
        `${TASKS}/${linked.id}/reminders`,
        "POST",
        { remindAt: "2099-11-29T08:30:00-03:00" },
        asGabriel,
      ),
      201,
    );
    await okJson(
      await json(
        `${TASKS}/${source.id}/links`,
        "POST",
        { kind: "RELATED", toTaskId: linked.id },
        asGabriel,
      ),
      201,
    );
    const { statusId, project: at } = await prisma.task.findFirstOrThrow({
      where: { title: "com lembrete" },
      select: { statusId: true, project: { select: { workflowId: true } } },
    });
    const another = await prisma.taskStatus.findFirstOrThrow({
      where: { workflowId: at.workflowId, id: { not: statusId } },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    await okJson(
      await reorderTasks(asGabriel, {
        ids: [linked.id],
        statusId: another.id.toString(),
      }),
    );
    const replacement = holdTransaction(
      (tx) =>
        tx.$queryRaw`SELECT "id" FROM "task_statuses" WHERE "id" = ${another.id} FOR UPDATE`,
    );
    await replacement.held;
    const merge = json(
      `${TASKS}/${source.id}/merge`,
      "POST",
      { intoId: target.id },
      asGabriel,
    );
    const first = await Promise.race([
      merge.then((response) => response.status),
      waitForLockWaiters(1).then(
        () => "waited for the status",
        () => "neither answered nor waited",
      ),
    ]);
    replacement.release();
    await replacement.done;
    await merge;
    expect(first).toBe(200);
  });

  // NOTE: Codex r1 on #1358. Each create queued behind one order lock keeps it once it is its turn: one
  // that let go of it to try again would hand it to the next in the queue and never get there.
  test("several linked creates queued behind one order lock all go through", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const target = await createTask(asGabriel, {
      title: "alvo",
      projectId: project.id,
    });
    const { projectId } = await prisma.task.findFirstOrThrow({
      where: { title: "alvo" },
      select: { projectId: true },
    });
    const order = holdTransaction((tx) => holdKey(tx, -projectId));
    await order.held;
    const pending = Array.from({ length: 5 }, (_, i) =>
      postTask(asGabriel, {
        title: `nova ${i}`,
        projectId: project.id,
        links: [{ kind: "RELATED", taskId: target.id }],
      }),
    );
    await waitForLockWaiters(4);
    order.release();
    await order.done;

    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([201, 201, 201, 201, 201]);
    expect(await linkList(asGabriel, target.id)).toHaveLength(5);
  });

  // NOTE: a reorder that comes in while the create waits for a task holds the order lock the create
  // asks for next, and wants that same task.
  test("a linked create lets go of the task it waited for before it asks for the project again", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const target = await createTask(asGabriel, {
      title: "alvo",
      projectId: project.id,
    });
    const row = await prisma.task.findFirstOrThrow({
      where: { title: "alvo" },
      select: { id: true, projectId: true },
    });
    const edit = holdTransaction((tx) => holdTask(tx, row.id));
    await edit.held;
    const pending = postTask(asGabriel, {
      title: "nova",
      projectId: project.id,
      links: [{ kind: "RELATED", taskId: target.id }],
    });
    await waitForLockWaiters(1);
    const reorder = prisma
      .$transaction(
        async (tx) => {
          await holdKey(tx, -row.projectId);
          await holdTask(tx, row.id);
        },
        { timeout: 20_000 },
      )
      .then(
        () => "committed",
        (error: Error) => error.message,
      );
    await waitForLockWaiters(2);
    edit.release();
    await edit.done;

    expect({
      reorder: await reorder,
      created: (await pending).status,
    }).toEqual({ reorder: "committed", created: 201 });
  });

  // NOTE: fazer-ai/projects#1356. The create waits for a held task and tries again, and a task that is
  // gone by then would never be free.
  test("a linked task purged while the create waits for it is a 404, and creates nothing", async () => {
    const { asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const target = await createTask(asGabriel, {
      title: "alvo",
      projectId: project.id,
    });
    const { id } = await prisma.task.findFirstOrThrow({
      where: { title: "alvo" },
      select: { id: true },
    });
    const purge = holdTransaction((tx) => tx.task.delete({ where: { id } }));
    await purge.held;
    const pending = postTask(asGabriel, {
      title: "nova",
      projectId: project.id,
      links: [{ kind: "RELATED", taskId: target.id }],
    });
    await waitForLockWaiters(1);
    purge.release();
    await purge.done;

    expect((await pending).status).toBe(404);
    expect(await prisma.task.count()).toBe(0);
  });

  test("the numbers in links are resolved in one query, however many there are, on REST and MCP", async () => {
    const { asGabriel, token } = await team();
    const project = await createProject(asGabriel, { title: "P" });
    const targets: Task[] = [];
    for (const title of ["a", "b", "c", "d"]) {
      targets.push(
        await createTask(asGabriel, { title, projectId: project.id }),
      );
    }
    const linksTo = (tasks: Task[]) =>
      tasks.map((task) => ({ kind: "RELATED", taskId: task.id }));
    // NOTE: each call is a query of its own.
    const lookups = async (create: () => Promise<unknown>) => {
      const spies = [
        spyOn(entityNumbers, "idOfNumber"),
        spyOn(entityNumbers, "idsOfNumbers"),
      ];
      try {
        await create();
        return spies.reduce(
          (sum, spy) =>
            sum + spy.mock.calls.filter(([kind]) => kind === "task").length,
          0,
        );
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    const rest = (tasks: Task[]) =>
      lookups(async () =>
        okJson(
          await postTask(asGabriel, {
            title: "nova",
            projectId: project.id,
            links: linksTo(tasks),
          }),
          201,
        ),
      );
    const mcp = (tasks: Task[]) =>
      lookups(() =>
        toolData(token, "task_create", {
          title: "nova",
          projectId: project.id,
          links: linksTo(tasks),
        }),
      );

    const one = {
      rest: await rest(targets.slice(0, 1)),
      mcp: await mcp(targets.slice(0, 1)),
    };
    expect(one.rest).toBeGreaterThan(0);
    expect(one.mcp).toBeGreaterThan(0);
    expect({ rest: await rest(targets), mcp: await mcp(targets) }).toEqual(one);
  });
});
