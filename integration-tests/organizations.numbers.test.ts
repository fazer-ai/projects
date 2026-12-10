import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { ensureInbox } from "@/api/features/tasks/projects/projects.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { dispatch } from "./helpers/reviews";
import {
  agentWithKey,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#647, slice S4 (docs/organizations.md, section 4.1 and 4.3): a task and a
// project get a number in their organization from its counter, inside the creating transaction, so
// `#1` exists in each organization and is a different task in each; and an activity or a
// notification about a task or a project carries the entity's number, a purged task's included.

const B = 2n;

describeIntegration("numbers per organization", () => {
  beforeAll(() => snapshotSeedStatuses());
  beforeEach(async () => {
    await resetTaskFixtures();
    await dropOtherOrganizations();
  });
  afterEach(async () => {
    await resetTaskFixtures();
    await dropOtherOrganizations();
  });

  async function world() {
    await openOrganization(B, "org-b");
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const asAna = withCookie(await sessionCookieFor(ana));
    const a = await agentWithKey(asAna, "ana-robo");
    const beto = await createHuman({
      email: "beto@example.com",
      handle: "beto",
    });
    await prisma.organizationMember.deleteMany({ where: { userId: beto.id } });
    await prisma.organizationMember.create({
      data: { orgId: B, userId: beto.id, role: "owner" },
    });
    const b = await agentWithKey(
      withCookie(await sessionCookieFor(beto), {
        "X-Organization": "org-b",
        "X-Organization-Id": "org-b:",
      }),
      "beto-robo",
    );
    await prisma.apiKey.updateMany({
      where: { userId: BigInt(b.id) },
      data: { orgId: B },
    });
    // NOTE: section 4.2: throwaway rows first, so B's internal ids and its numbers never coincide.
    for (let i = 0; i < 5; i++)
      await okJson(
        await json(
          "/api/v1/tasks",
          "POST",
          { title: `Descartável ${i}` },
          a.headers,
        ),
        201,
      );
    return { asA: a.headers, asB: b.headers, beto };
  }

  const create = async (
    path: string,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    (await okJson<{ id: string }>(await json(path, "POST", body, headers), 201))
      .id;

  // NOTE: S4b: the wire names a task or a project by its number in the organization, so the
  // internal id of what the API answered is read back by that number.
  const idIn = async (
    kind: "task" | "project",
    wire: string,
    org: bigint = B,
  ): Promise<bigint> =>
    kind === "task"
      ? (
          await prisma.task.findFirstOrThrow({
            where: { orgId: org, number: BigInt(wire) },
            select: { id: true },
          })
        ).id
      : (
          await prisma.project.findFirstOrThrow({
            where: { orgId: org, number: BigInt(wire) },
            select: { id: true },
          })
        ).id;

  const numberOfTask = async (wire: string, org: bigint = B) =>
    (
      await prisma.task.findUniqueOrThrow({
        where: { id: await idIn("task", wire, org) },
        select: { number: true },
      })
    ).number;

  test("each organization counts its own tasks and projects, so #1 is a different task in each", async () => {
    const { asA, asB } = await world();
    // NOTE: A writes first, so B's rows get ids past A's while B's numbers start at its own 1.
    const projectA = await create(
      "/api/v1/projects",
      { title: "Projeto A" },
      asA,
    );
    const taskA = await create(
      "/api/v1/tasks",
      { title: "Tarefa A", projectId: projectA },
      asA,
    );
    const projectB = await create(
      "/api/v1/projects",
      { title: "Projeto B" },
      asB,
    );
    const tasksB = [];
    for (const title of ["B1", "B2", "B3"])
      tasksB.push(
        await create("/api/v1/tasks", { title, projectId: projectB }, asB),
      );
    const numbersB = await Promise.all(
      tasksB.map((wire) => numberOfTask(wire)),
    );
    expect(numbersB).toEqual([1n, 2n, 3n]);
    const projectRowB = await prisma.project.findUniqueOrThrow({
      where: { id: await idIn("project", projectB) },
      select: { number: true },
    });
    // NOTE: organization B's own default projects (the people's Pessoal) come from its counter too.
    expect(projectRowB.number).toBeGreaterThanOrEqual(1n);
    // NOTE: S4b: the wire's id is the number, and the internal id behind it is another value.
    expect(tasksB).toEqual(["1", "2", "3"]);
    expect(await idIn("task", tasksB[0] as string)).not.toBe(1n);
    // NOTE: organization 1 numbers every row by its id (Codex r13 on #730).
    const rowA = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(taskA) },
      select: { number: true, orgId: true },
    });
    expect(rowA.orgId).toBe(1n);
    expect(rowA.number).toBe(BigInt(taskA));
    const one = await prisma.task.findMany({
      where: { number: 1n },
      select: { orgId: true },
      orderBy: { orgId: "asc" },
    });
    expect(one.map((row) => row.orgId)).toContain(B);
  });

  // NOTE: Codex r1 on #730: reading the tree runs `ensureInbox`, whose insert's trigger took a number
  // before the conflict was known, on every read.
  test("reading the tree spends no number once the person has their Pessoal", async () => {
    const { asB } = await world();
    await create("/api/v1/projects", { title: "Projeto B" }, asB);
    // NOTE: the first read creates the Pessoal, and that one does take a number.
    expect((await api("/api/v1/projects/tree", { headers: asB })).status).toBe(
      200,
    );
    const counter = async () =>
      (
        await prisma.organization.findUniqueOrThrow({
          where: { id: B },
          select: { nextProjectNumber: true },
        })
      ).nextProjectNumber;
    const before = await counter();
    for (let i = 0; i < 3; i++)
      expect(
        (await api("/api/v1/projects/tree", { headers: asB })).status,
      ).toBe(200);
    expect(await counter()).toBe(before);
  });

  // NOTE: Codex r8 on #730: a capture that creates the person's first Pessoal took the counter with
  // that insert and only then waited on its labels, so a label held by a delete held every create in
  // the organization behind it. The Pessoal is created after the capture's locks.
  test("a capture creating the first Pessoal and waiting on a locked label does not hold the counter", async () => {
    const { workflowId, asB } = await lockWorld();
    const label = await prisma.label.create({
      data: { orgId: B, title: "Travada" },
      select: { id: true },
    });
    expect(
      await whileOneWaits(
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM "labels" WHERE "id" = ${label.id} FOR UPDATE`,
        () =>
          json(
            "/api/v1/tasks",
            "POST",
            { title: "Captura", labelIds: [label.id.toString()] },
            asB,
          ).then((response) => expect(response.status).toBe(201)),
        () =>
          prisma.project
            .create({
              data: { orgId: B, title: "Ao lado", workflowId },
              select: { number: true },
            })
            .then((row) => row),
      ),
    ).toBe("created");
  });

  // NOTE: Codex r9 on #730: a capture that creates the first Pessoal locks the default workflow
  // before its status, the order the Pessoal's insert needs them in, so a status replacement holding
  // the workflow finds the status free.
  test("a capture creating the first Pessoal waits on a locked default workflow before it holds a status", async () => {
    const { workflowId, status, asB } = await lockWorld();
    expect(
      await whileOneWaits(
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM "task_workflows" WHERE "id" = ${workflowId} FOR UPDATE`,
        () =>
          json("/api/v1/tasks", "POST", { title: "Captura" }, asB).then(
            (response) => expect(response.status).toBe(201),
          ),
        () =>
          prisma.$transaction(
            (tx) =>
              tx.$queryRaw`SELECT 1 FROM "task_statuses" WHERE "id" = ${status} FOR UPDATE`,
          ),
      ),
    ).toBe("created");
  });

  // NOTE: Codex r9 on #730: the Pessoal a waiting capture looked for may be created meanwhile in
  // another workflow; the capture lands in it with a status of that workflow.
  test("a capture whose Pessoal was created in another workflow while it waited takes a status of that workflow", async () => {
    const { beto, asB } = await lockWorld();
    const other = await okJson<{ id: string }>(
      await json("/api/v1/workflows", "POST", { name: "Outro" }, asB),
      201,
    );
    const label = await prisma.label.create({
      data: { orgId: B, title: "Travada" },
      select: { id: true },
    });
    let created: Response | undefined;
    await whileOneWaits(
      (tx) =>
        tx.$queryRaw`SELECT 1 FROM "labels" WHERE "id" = ${label.id} FOR UPDATE`,
      async () => {
        created = await json(
          "/api/v1/tasks",
          "POST",
          { title: "Captura", labelIds: [label.id.toString()] },
          asB,
        );
      },
      () =>
        prisma.project
          .create({
            data: {
              orgId: B,
              kind: "PERSONAL",
              ownerId: beto.id,
              title: "Pessoal",
              isPrivate: true,
              workflowId: BigInt(other.id),
            },
          })
          .then((row) => row),
    );
    expect(created?.status).toBe(201);
    const task = await prisma.task.findFirstOrThrow({
      where: { orgId: B, title: "Captura" },
      select: { status: { select: { workflowId: true } } },
    });
    expect(task.status.workflowId).toBe(BigInt(other.id));
  });

  // NOTE: Codex r11 on #730: a restore whose project is gone lands in the person's Pessoal, and
  // creating it took the counter before the restore locked the statuses it remaps through, so a
  // status replacement holding one of them held every create in the organization behind it.
  test("a restore creating the first Pessoal waits on the statuses it remaps through before the counter", async () => {
    const { status, workflowId, asB, beto } = await lockWorld();
    const beside = await create("/api/v1/projects", { title: "Ao lado" }, asB);
    const besideId = await idIn("project", beside);
    const otherStatus = (
      await prisma.taskStatus.findFirstOrThrow({
        where: { workflowId, id: { not: status } },
        select: { id: true },
      })
    ).id;
    const other = await okJson<{ id: string }>(
      await json("/api/v1/workflows", "POST", { name: "Outro" }, asB),
      201,
    );
    const project = await create("/api/v1/projects", { title: "Some" }, asB);
    expect(
      (
        await json(
          `/api/v1/projects/${project}/workflow`,
          "PUT",
          { workflowId: other.id },
          asB,
        )
      ).status,
    ).toBe(200);
    const task = await create(
      "/api/v1/tasks",
      { title: "Na lixeira", projectId: project },
      asB,
    );
    expect(
      (await json(`/api/v1/tasks/${task}`, "DELETE", undefined, asB)).status,
    ).toBe(200);
    await prisma.project.update({
      where: { id: await idIn("project", project) },
      data: { archivedAt: new Date() },
    });
    expect(
      await whileOneWaits(
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM "task_statuses" WHERE "id" = ${status} FOR UPDATE`,
        () =>
          json(`/api/v1/tasks/${task}/restore`, "POST", {}, asB).then(
            (response) => expect(response.status).toBe(200),
          ),
        () =>
          prisma.task
            .create({
              data: {
                orgId: B,
                projectId: besideId,
                statusId: otherStatus,
                title: "Ao lado",
                createdById: beto.id,
                createdVia: "API_KEY",
                timezone: "America/Sao_Paulo",
              },
              select: { number: true },
            })
            .then((row) => row),
      ),
    ).toBe("created");
  });

  // NOTE: Codex r5 on #730: two first reads that both found no Pessoal both inserted one, and the
  // loser's insert held the counter until its transaction ended, which could close a cycle with a
  // task create holding the Pessoal's task-order lock. The second waits for the first and finds it.
  test("two first reads at once create one Pessoal and spend one number", async () => {
    const { beto } = await world();
    const counter = async () =>
      (
        await prisma.organization.findUniqueOrThrow({
          where: { id: B },
          select: { nextProjectNumber: true },
        })
      ).nextProjectNumber;
    const before = await counter();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ensured = () => {};
    const isEnsured = new Promise<void>((resolve) => {
      ensured = resolve;
    });
    const first = prisma.$transaction(
      async (tx) => {
        const inbox = await ensureInbox(beto.id, B, tx);
        ensured();
        await held;
        return inbox;
      },
      { timeout: 20_000 },
    );
    await isEnsured;
    const second = prisma.$transaction((tx) => ensureInbox(beto.id, B, tx), {
      timeout: 20_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    expect((await first)?.created).toBe(true);
    expect((await second)?.created).toBe(false);
    expect(await counter()).toBe(before + 1n);
  });

  // NOTE: the counter never repeats a number, so only a number written on purpose shows the index:
  // the database refuses it in its organization and takes it in another.
  test("a number is unique in its organization, and only there", async () => {
    const { asA, asB, beto } = await world();
    const projectWire = await create(
      "/api/v1/projects",
      { title: "Projeto B" },
      asB,
    );
    const projectB = await idIn("project", projectWire);
    const taskB = await create(
      "/api/v1/tasks",
      { title: "B1", projectId: projectWire },
      asB,
    );
    const taken = await numberOfTask(taskB);
    const status = (
      await prisma.taskStatus.findFirstOrThrow({
        where: { orgId: B, isDefault: true },
        select: { id: true },
      })
    ).id;
    const data = {
      orgId: B,
      projectId: projectB,
      statusId: status,
      title: "Repetida",
      createdById: beto.id,
      createdVia: "API_KEY" as const,
      timezone: "America/Sao_Paulo",
      number: taken,
    };
    const duplicate = await prisma.task
      .create({ data, select: { id: true } })
      .then(
        () => "written",
        (error: { code?: string }) => error.code,
      );
    expect(duplicate).toBe("P2002");
    const projectA = await create(
      "/api/v1/projects",
      { title: "Projeto A" },
      asA,
    );
    const taskA = await create(
      "/api/v1/tasks",
      { title: "A1", projectId: projectA },
      asA,
    );
    const rowA = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(taskA) },
      select: { projectId: true, statusId: true, createdById: true },
    });
    const free = await prisma.task.create({
      data: {
        orgId: 1n,
        ...rowA,
        title: "Mesmo número em A",
        createdVia: "WEB",
        timezone: "America/Sao_Paulo",
        number: taken === 1n ? 999_999n : taken,
      },
      select: { orgId: true },
    });
    expect(free.orgId).toBe(1n);
  });

  test("an activity and a notification name the task's number, and a purge records it after the row is gone", async () => {
    const { asB, beto } = await world();
    const project = await create(
      "/api/v1/projects",
      { title: "Projeto B" },
      asB,
    );
    await create("/api/v1/tasks", { title: "Antes", projectId: project }, asB);
    const task = await create(
      "/api/v1/tasks",
      {
        title: "Atribuída",
        projectId: project,
        assigneeIds: [beto.id.toString()],
      },
      asB,
    );
    const number = await numberOfTask(task);
    const taskId = await idIn("task", task);
    const projectId = await idIn("project", project);
    expect(taskId).not.toBe(number);
    await dispatch();
    const created = await prisma.activity.findFirstOrThrow({
      where: {
        entityType: "TASK",
        entityId: taskId,
        action: "task.created",
      },
      select: { entityNumber: true },
    });
    expect(created.entityNumber).toBe(number);
    const notification = await prisma.notification.findFirstOrThrow({
      where: { entityType: "TASK", entityId: taskId },
      select: { entityNumber: true },
    });
    expect(notification.entityNumber).toBe(number);
    const projectActivity = await prisma.activity.findFirstOrThrow({
      where: { entityType: "PROJECT", entityId: projectId },
      select: { entityNumber: true },
    });
    const projectRow = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { number: true },
    });
    expect(projectActivity.entityNumber).toBe(projectRow.number);

    expect(
      (await json(`/api/v1/tasks/${task}`, "DELETE", {}, asB)).status,
    ).toBe(200);
    expect(
      (await json(`/api/v1/tasks/${task}/purge`, "POST", {}, asB)).status,
    ).toBe(200);
    expect(await prisma.task.findUnique({ where: { id: taskId } })).toBeNull();
    const purged = await prisma.activity.findFirstOrThrow({
      where: {
        entityType: "TASK",
        entityId: taskId,
        action: "task.purged",
      },
      select: { entityNumber: true },
    });
    expect(purged.entityNumber).toBe(number);
    // NOTE: a purged number is never handed out again.
    const next = await create(
      "/api/v1/tasks",
      { title: "Depois", projectId: project },
      asB,
    );
    expect(await numberOfTask(next)).toBe(number + 1n);
  });

  // NOTE: straight in the database, each create in its own transaction, the way the counter is
  // taken: through the API the burst would spend the rate limiter's window for the files after it.
  // One create rolls back in the middle and leaves no gap.
  test("a hundred concurrent creates in one organization get a hundred numbers, none repeated and none skipped", async () => {
    const { asB, beto } = await world();
    const project = await idIn(
      "project",
      await create("/api/v1/projects", { title: "Projeto B" }, asB),
    );
    const status = (
      await prisma.taskStatus.findFirstOrThrow({
        where: { orgId: B, isDefault: true },
        select: { id: true },
      })
    ).id;
    const before = (
      await prisma.organization.findUniqueOrThrow({
        where: { id: B },
        select: { nextTaskNumber: true },
      })
    ).nextTaskNumber;
    const data = (title: string) => ({
      orgId: B,
      projectId: project,
      statusId: status,
      title,
      createdById: beto.id,
      createdVia: "API_KEY" as const,
      timezone: "America/Sao_Paulo",
    });
    const rolledBack = prisma
      .$transaction(async (tx) => {
        await tx.task.create({ data: data("Desfeita") });
        throw new Error("rollback");
      })
      .catch(() => null);
    const started = performance.now();
    const created = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        prisma.$transaction((tx) =>
          tx.task.create({
            data: data(`Concorrente ${i}`),
            select: { number: true },
          }),
        ),
      ),
    );
    const elapsed = performance.now() - started;
    await rolledBack;
    const numbers = created
      .map((row) => Number(row.number))
      .sort((x, y) => x - y);
    expect(numbers).toEqual(
      Array.from({ length: 100 }, (_, i) => Number(before) + i),
    );
    expect(
      await prisma.task.count({ where: { orgId: B, title: "Desfeita" } }),
    ).toBe(0);
    console.info(
      `100 concurrent creates in one organization: ${Math.round(elapsed)} ms`,
    );
  });

  // NOTE: Codex r2 on #730: the counter's row lock lasts until the creating transaction commits, so
  // a create that took it and then waited on a locked row it points to would hold every other
  // create in the organization behind that wait, and close a cycle with a status replacement that
  // locks the workflow and waits on a status a task create holds. Each create waits on the rows it
  // points to before the counter, so the other kind of create in the organization goes through.
  async function whileOneWaits(
    lock: (tx: typeof prisma) => Promise<unknown>,
    waiting: () => Promise<unknown>,
    other: () => Promise<unknown>,
  ) {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await lock(tx as typeof prisma);
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const blocked = waiting();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const passing = other();
    const outcome = await Promise.race([
      passing.then(() => "created"),
      new Promise((resolve) => setTimeout(() => resolve("waited"), 3_000)),
    ]);
    release();
    await holder;
    await blocked;
    await passing;
    return outcome;
  }

  async function lockWorld() {
    const { asB, beto } = await world();
    const project = await idIn(
      "project",
      await create("/api/v1/projects", { title: "Projeto B" }, asB),
    );
    const { id: status, workflowId } = await prisma.taskStatus.findFirstOrThrow(
      {
        where: { orgId: B, isDefault: true },
        select: { id: true, workflowId: true },
      },
    );
    // NOTE: a Prisma query starts when it is awaited or chained, so `.then` sends it at the call.
    const createProject = () =>
      prisma.project
        .create({
          data: { orgId: B, title: "Projeto", workflowId, ownerId: beto.id },
          select: { number: true },
        })
        .then((row) => row);
    const createTask = () =>
      prisma.task
        .create({
          data: {
            orgId: B,
            projectId: project,
            statusId: status,
            title: "Tarefa",
            createdById: beto.id,
            createdVia: "API_KEY",
            timezone: "America/Sao_Paulo",
          },
          select: { number: true },
        })
        .then((row) => row);
    return { status, workflowId, createProject, createTask, asB, beto };
  }

  test("a project create waiting on its locked workflow does not hold the organization's counter", async () => {
    const { workflowId, createProject, createTask } = await lockWorld();
    expect(
      await whileOneWaits(
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM "task_workflows" WHERE "id" = ${workflowId} FOR UPDATE`,
        createProject,
        createTask,
      ),
    ).toBe("created");
  });

  test("a task create waiting on its locked status does not hold the organization's counter", async () => {
    const { status, createProject, createTask } = await lockWorld();
    expect(
      await whileOneWaits(
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM "task_statuses" WHERE "id" = ${status} FOR UPDATE`,
        createTask,
        createProject,
      ),
    ).toBe("created");
  });
});
