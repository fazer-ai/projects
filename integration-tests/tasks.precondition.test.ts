import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  deleteTask,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#432. A PATCH carrying `ifUpdatedAt` is written only when the task is still
// the one the caller saw; otherwise it is a 409 with the task as it is now, and nothing is written.
// MCP's task_update does the same, as `conflict`.

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
    name: "Lucas",
  });
  return {
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
  };
}

async function scene() {
  const who = await people();
  const project = await createProject(who.asGabriel, { title: "Time" });
  const task = await createTask(who.asGabriel, {
    title: "Contrato",
    projectId: project.id,
  });
  return { ...who, project, task };
}

describeIntegration("PATCH /tasks/:id with ifUpdatedAt", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a precondition that matches writes; a stale one is a 409 with current, and writes nothing", async () => {
    const { asGabriel, asLucas, task } = await scene();
    const seen = task.updatedAt;
    const moved = await okJson<Task>(
      await patchTask(asLucas, task.id, {
        title: "Contrato v2",
        ifUpdatedAt: seen,
      }),
    );
    expect(moved.title).toBe("Contrato v2");
    expect(moved.updatedAt).not.toBe(seen);

    const before = (await taskActivities(task.id)).length;
    const stale = await patchTask(asGabriel, task.id, {
      title: "Contrato final",
      ifUpdatedAt: seen,
    });
    expect(stale.status).toBe(409);
    const body = (await stale.json()) as { error: string; current: Task };
    expect(body.error).toBeString();
    expect(body.current.id).toBe(task.id);
    expect(body.current.title).toBe("Contrato v2");
    expect(body.current.updatedAt).toBe(moved.updatedAt);
    expect((await taskActivities(task.id)).length).toBe(before);
  });

  // NOTE: Codex r5 on #435. A write whose clock repeats the old millisecond (or steps back) still
  // moves `updated_at` forward, so a stale precondition never matches the version after it.
  test("a write stamped with the same or an earlier instant still advances updatedAt, and the stale patch is a 409", async () => {
    const { asGabriel, task } = await scene();
    const seen = task.updatedAt;
    const id = BigInt(task.id);
    await prisma.$executeRaw`UPDATE tasks SET title = 'mesmo ms', updated_at = ${new Date(seen)} WHERE id = ${id}`;
    const same = await prisma.task.findUniqueOrThrow({
      where: { id },
      select: { updatedAt: true },
    });
    expect(same.updatedAt.getTime()).toBe(new Date(seen).getTime() + 1);
    await prisma.$executeRaw`UPDATE tasks SET title = 'relógio atrás', updated_at = ${new Date(new Date(seen).getTime() - 60_000)} WHERE id = ${id}`;
    const back = await prisma.task.findUniqueOrThrow({
      where: { id },
      select: { updatedAt: true },
    });
    expect(back.updatedAt.getTime()).toBe(same.updatedAt.getTime() + 1);
    const stale = await patchTask(asGabriel, task.id, {
      title: "por cima",
      ifUpdatedAt: seen,
    });
    expect(stale.status).toBe(409);
  });

  test("a patch that would change nothing is still a 409 when stale, and a 200 when current", async () => {
    const { asGabriel, task } = await scene();
    const seen = task.updatedAt;
    const changed = await okJson<Task>(
      await patchTask(asGabriel, task.id, { priority: 3 }),
    );
    expect(
      (await patchTask(asGabriel, task.id, { priority: 3, ifUpdatedAt: seen }))
        .status,
    ).toBe(409);
    expect(
      (
        await patchTask(asGabriel, task.id, {
          priority: 3,
          ifUpdatedAt: changed.updatedAt,
        })
      ).status,
    ).toBe(200);
  });

  test("the instant is compared to the millisecond, in any offset", async () => {
    const { asGabriel, task } = await scene();
    const at = new Date(task.updatedAt);
    const offByOne = new Date(at.getTime() + 1).toISOString();
    expect(
      (
        await patchTask(asGabriel, task.id, {
          title: "x",
          ifUpdatedAt: offByOne,
        })
      ).status,
    ).toBe(409);
    const local = new Date(at.getTime() - 3 * 3600_000)
      .toISOString()
      .replace("Z", "-03:00");
    expect(
      (await patchTask(asGabriel, task.id, { title: "y", ifUpdatedAt: local }))
        .status,
    ).toBe(200);
  });

  test("a precondition that is not an instant is refused without writing; a task the caller cannot see or in the trash is a 404, not a 409", async () => {
    const { asGabriel, asLucas } = await scene();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "h",
      projectId: secret.id,
    });
    const bad = await patchTask(asGabriel, hidden.id, {
      title: "z",
      ifUpdatedAt: "ontem",
    });
    expect(bad.status).toBe(422);
    expect(
      (
        await prisma.task.findUniqueOrThrow({
          where: { id: BigInt(hidden.id) },
          select: { title: true },
        })
      ).title,
    ).toBe("h");

    const unseen = await patchTask(asLucas, hidden.id, {
      title: "z",
      ifUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    expect(unseen.status).toBe(404);
    expect(await unseen.json()).not.toHaveProperty("current");

    expect((await deleteTask(asGabriel, hidden.id)).status).toBe(200);
    expect(
      (
        await patchTask(asGabriel, hidden.id, {
          title: "z",
          ifUpdatedAt: "2000-01-01T00:00:00.000Z",
        })
      ).status,
    ).toBe(404);
  });

  // NOTE: Codex r1 on #435. `Date.parse` read these as instants: a bare date, a time with no offset
  // and an impossible day rolled into March. Each is a 422, over REST and MCP, and writes nothing.
  test("a bare date, a time without offset or an impossible day is not an instant, even when it would match", async () => {
    const { asGabriel, task } = await scene();
    const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const at = new Date(task.updatedAt);
    const day = task.updatedAt.slice(0, 10);
    const offsetless = at.toISOString().replace("Z", "");
    for (const value of [
      day,
      offsetless,
      `${at.getUTCFullYear()}-02-30T00:00:00Z`,
    ]) {
      const res = await patchTask(asGabriel, task.id, {
        title: "z",
        ifUpdatedAt: value,
      });
      expect([value, res.status]).toEqual([value, 422]);
      const tool = await callTool(token, "task_update", {
        taskId: task.id,
        title: "z",
        ifUpdatedAt: value,
      });
      expect([
        value,
        (tool.structuredContent as { code: string }).code,
      ]).toEqual([value, "unprocessable"]);
    }
    expect(
      (
        await prisma.task.findUniqueOrThrow({
          where: { id: BigInt(task.id) },
          select: { title: true },
        })
      ).title,
    ).toBe("Contrato");
  });

  test("two writes made on the same version: one lands, the other is a 409", async () => {
    const { asGabriel, asLucas, project } = await scene();
    for (let run = 0; run < 5; run++) {
      const task = await createTask(asGabriel, {
        title: `t${run}`,
        projectId: project.id,
      });
      const [a, b] = await Promise.all([
        patchTask(asGabriel, task.id, {
          title: "A",
          ifUpdatedAt: task.updatedAt,
        }),
        patchTask(asLucas, task.id, {
          title: "B",
          ifUpdatedAt: task.updatedAt,
        }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
    }
  });

  test("a retry with the same Idempotency-Key replays the success, not a 409", async () => {
    const { asGabriel, task } = await scene();
    const keyed = { ...asGabriel, "Idempotency-Key": "precondition-1" };
    const body = { title: "Uma vez", ifUpdatedAt: task.updatedAt };
    const first = await okJson<Task>(await patchTask(keyed, task.id, body));
    const replay = await patchTask(keyed, task.id, body);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(((await replay.json()) as Task).updatedAt).toBe(first.updatedAt);
  });

  test("task_update takes ifUpdatedAt and refuses a stale one as conflict, with current", async () => {
    const { asGabriel, task } = await scene();
    const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const fresh = await callTool(token, "task_update", {
      taskId: task.id,
      title: "pela MCP",
      ifUpdatedAt: task.updatedAt,
    });
    expect(fresh.isError).toBeFalsy();
    const stale = await callTool(token, "task_update", {
      taskId: task.id,
      title: "de novo",
      ifUpdatedAt: task.updatedAt,
    });
    expect(stale.isError).toBe(true);
    const refusal = stale.structuredContent as {
      code: string;
      current: Task;
    };
    expect(refusal.code).toBe("conflict");
    expect(refusal.current.title).toBe("pela MCP");
    const bad = await callTool(token, "task_update", {
      taskId: task.id,
      title: "x",
      ifUpdatedAt: "ontem",
    });
    expect((bad.structuredContent as { code: string }).code).toBe(
      "unprocessable",
    );
  });
});
