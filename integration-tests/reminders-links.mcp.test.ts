import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: Listing and removing a task's reminders and removing a link over MCP, over the same services
// as `reminders.controller.ts` and `links.controller.ts`: what the tools answer is what REST reads.

async function keyFor(handle: string) {
  const person = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
  });
  const cookie = await sessionCookieFor(person);
  return (
    await createKeyByCookie(cookie, { name: "mcp", scopes: ["read", "write"] })
  ).token;
}

async function rest<T>(token: string, path: string): Promise<T> {
  const res = await api(path, { headers: withBearer(token) });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

async function newTask(token: string, title: string) {
  return (
    await toolData<{ created: { id: string } }>(token, "task_create", {
      title,
      due: "2099-01-10",
    })
  ).created.id;
}

describeIntegration("reminders and links over MCP", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("task_reminders_list is GET /reminders, and task_reminder_remove takes one out and cancels its job", async () => {
    const token = await keyFor("ana");
    const taskId = await newTask(token, "Pagar DAS");
    const { created } = await toolData<{ created: { id: string } }>(
      token,
      "task_reminder_add",
      { taskId, relativeTo: "DUE", relativeSeconds: -3600 },
    );
    await toolData(token, "task_reminder_add", {
      taskId,
      remindAt: "2099-01-01T09:00:00-03:00",
    });

    const listed = await toolData<{ data: { id: string }[] }>(
      token,
      "task_reminders_list",
      { taskId: `#${taskId}` },
    );
    expect(listed).toEqual(
      await rest(token, `/api/v1/tasks/${taskId}/reminders`),
    );
    expect(listed.data.map((r) => r.id)[0]).toBe(created.id);
    const pendingJobs = () =>
      prisma.job.count({
        where: {
          dedupeKey: { startsWith: `reminder:${created.id}:` },
          status: { in: ["PENDING", "CLAIMED"] },
        },
      });
    expect(await pendingJobs()).toBe(1);

    const removed = await toolData<{ before: unknown; after: null }>(
      token,
      "task_reminder_remove",
      { taskId, reminderId: created.id, idempotencyKey: "tira-lembrete" },
    );
    const [first, second] = listed.data;
    expect(removed).toEqual({ before: first, after: null });
    // NOTE: a retry after the removal replays the recorded result, though the reminder is gone.
    expect(
      await toolData(token, "task_reminder_remove", {
        taskId,
        reminderId: created.id,
        idempotencyKey: "tira-lembrete",
      }),
    ).toEqual(removed);
    const after = await rest<{ data: { id: string }[] }>(
      token,
      `/api/v1/tasks/${taskId}/reminders`,
    );
    expect(after.data.map((r) => r.id)).toEqual([second?.id as string]);
    expect(await pendingJobs()).toBe(0);
    expect(
      await prisma.activity.count({
        where: { entityId: BigInt(taskId), action: "reminder.removed" },
      }),
    ).toBe(1);

    expect(
      (
        await toolError(token, "task_reminder_remove", {
          taskId,
          reminderId: created.id,
        })
      ).code,
    ).toBe("not_found");
  });

  test("task_unlink removes a link from either side, and a stranger cannot see or remove it", async () => {
    const token = await keyFor("ana");
    const one = await newTask(token, "Ligar para o cliente");
    const two = await newTask(token, "Mandar proposta");
    const { after: link } = await toolData<{
      after: { id: string; kind: string };
    }>(token, "task_link", { taskId: two, kind: "BLOCKED_BY", toTaskId: one });

    const stranger = await keyFor("bruno");
    expect(
      (
        await toolError(stranger, "task_unlink", {
          taskId: one,
          linkId: link.id,
        })
      ).code,
    ).toBe("not_found");
    const third = await newTask(token, "Outra");
    expect(
      (
        await toolError(token, "task_unlink", {
          taskId: third,
          linkId: link.id,
        })
      ).code,
    ).toBe("not_found");

    const fromOne = (
      await rest<{ data: { id: string }[] }>(
        token,
        `/api/v1/tasks/${one}/links`,
      )
    ).data[0];
    const removed = await toolData<{ before: unknown; after: null }>(
      token,
      "task_unlink",
      { taskId: `#${one}`, linkId: link.id, idempotencyKey: "tira-link" },
    );
    expect(removed).toEqual({ before: fromOne, after: null });
    expect(
      await toolData(token, "task_unlink", {
        taskId: `#${one}`,
        linkId: link.id,
        idempotencyKey: "tira-link",
      }),
    ).toEqual(removed);
    for (const id of [one, two]) {
      expect(
        (await rest<{ data: unknown[] }>(token, `/api/v1/tasks/${id}/links`))
          .data,
      ).toEqual([]);
    }
    expect(
      (await toolError(token, "task_unlink", { taskId: two, linkId: link.id }))
        .code,
    ).toBe("not_found");
  });

  // NOTE: Codex r1 on #588. A replay hands back the recorded `before`, which names the other task:
  // a key that can no longer see that task gets not_found, as from the REST DELETE.
  test("a replay of task_unlink is refused once the other task is no longer visible", async () => {
    const ana = await keyFor("ana");
    const bruno = await keyFor("bruno");
    const anaId = (await toolData<{ user: { ownerId: string } }>(ana, "whoami"))
      .user.ownerId;
    const { created: project } = await toolData<{ created: { id: string } }>(
      bruno,
      "project_create",
      { title: "Privado do Bruno", access: "PRIVATE", memberIds: [anaId] },
    );
    const { created: hidden } = await toolData<{ created: { id: string } }>(
      bruno,
      "task_create",
      { title: "Contrato sigiloso", projectId: project.id },
    );
    const mine = await newTask(ana, "Minha tarefa");
    const { after: link } = await toolData<{ after: { id: string } }>(
      ana,
      "task_link",
      { taskId: mine, kind: "RELATED", toTaskId: hidden.id },
    );
    const args = {
      taskId: mine,
      linkId: link.id,
      idempotencyKey: "tira-sigilo",
    };
    await toolData(ana, "task_unlink", args);

    await toolData(bruno, "project_update", {
      projectId: project.id,
      removeMemberIds: [anaId],
    });
    expect((await toolError(ana, "task_unlink", args)).code).toBe("not_found");
  });
});
