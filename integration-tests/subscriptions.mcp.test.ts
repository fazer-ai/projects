import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError, withoutAvatars } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: Following a task or a project's thread over MCP, over the same services as
// `subscriptions.controller.ts`: what the tools answer is what REST answers for the same key.

interface Subscriber {
  user: { id: string; handle: string };
  reason: string;
  reasons: string[];
  createdAt: string;
}

interface SubscriptionWrite {
  before: Subscriber | null;
  after: Subscriber | null;
}

async function keysFor(handle: string) {
  const person = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
  });
  const cookie = await sessionCookieFor(person);
  const write = (
    await createKeyByCookie(cookie, { name: "mcp", scopes: ["read", "write"] })
  ).token;
  const readOnly = (
    await createKeyByCookie(cookie, { name: "mcp-ro", scopes: ["read"] })
  ).token;
  return { write, readOnly };
}

async function rest<T>(
  token: string,
  path: string,
  method = "GET",
): Promise<T> {
  const res = await api(path, { method, headers: withBearer(token) });
  expect(res.status).toBe(200);
  // NOTE: a tool answers no avatar (fazer-ai/projects#1239), and REST does.
  return withoutAvatars((await res.json()) as T);
}

async function newTask(token: string, title: string) {
  return (
    await toolData<{ task: { id: string } }>(token, "task_create", {
      title,
    })
  ).task.id;
}

async function newProject(token: string, title: string) {
  return (
    await toolData<{ created: { id: string } }>(token, "project_create", {
      title,
      access: "PRIVATE",
    })
  ).created.id;
}

const subscriptionActivities = (
  entityType: "TASK" | "PROJECT",
  entityId: string,
  action: string,
) =>
  prisma.activity.count({
    where: { entityType, entityId: BigInt(entityId), action },
  });

describeIntegration("subscriptions over MCP", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("task_subscribers is GET /subscribers, and task_subscribe follows and unfollows as PUT and DELETE do", async () => {
    const { write: token } = await keysFor("ana");
    const taskId = await newTask(token, "Pagar DAS");
    const path = `/api/v1/tasks/${taskId}`;

    const listed = await toolData<{ data: Subscriber[] }>(
      token,
      "task_subscribers",
      { taskId: `#${taskId}` },
    );
    expect(listed).toEqual(await rest(token, `${path}/subscribers`));
    const [author] = listed.data;
    expect(author?.reasons).toEqual(["AUTHOR"]);

    const subscribed = await toolData<SubscriptionWrite>(
      token,
      "task_subscribe",
      { taskId },
    );
    expect(subscribed.before).toEqual(author ?? null);
    expect(subscribed.after?.reasons).toEqual(["AUTHOR", "MANUAL"]);
    expect(subscribed.after?.reason).toBe("MANUAL");
    expect(subscribed.after).toEqual(
      await rest(token, `${path}/subscription`, "PUT"),
    );
    expect(
      (await rest<{ data: Subscriber[] }>(token, `${path}/subscribers`)).data,
    ).toEqual([subscribed.after as Subscriber]);

    const again = await toolData<SubscriptionWrite>(token, "task_subscribe", {
      taskId,
    });
    expect(again).toEqual({
      before: subscribed.after,
      after: subscribed.after,
    });
    // NOTE: The AUTHOR one written by task_create, and MANUAL once: the second call records nothing.
    expect(
      await subscriptionActivities("TASK", taskId, "subscription.added"),
    ).toBe(2);

    const removed = await toolData<SubscriptionWrite>(token, "task_subscribe", {
      taskId,
      unsubscribe: true,
    });
    expect(removed).toEqual({ before: subscribed.after, after: null });
    expect(
      (await rest<{ data: Subscriber[] }>(token, `${path}/subscribers`)).data,
    ).toEqual([]);
    expect(
      await subscriptionActivities("TASK", taskId, "subscription.removed"),
    ).toBe(1);

    expect(
      await toolData<SubscriptionWrite>(token, "task_subscribe", {
        taskId,
        unsubscribe: true,
      }),
    ).toEqual({ before: null, after: null });
    expect(
      await subscriptionActivities("TASK", taskId, "subscription.removed"),
    ).toBe(1);
  });

  // NOTE: fazer-ai/projects#1564.
  test("project_subscribe with personHandle or personId adds and removes someone else, and refuses who cannot see the project", async () => {
    const { write: token } = await keysFor("ana");
    await keysFor("bia");
    const { id } = await prisma.user.findFirstOrThrow({
      where: { handle: "bia" },
      select: { id: true },
    });
    const personId = id.toString();
    const projectId = (
      await toolData<{ created: { id: string } }>(token, "project_create", {
        title: "Aberto",
        access: "PUBLIC",
      })
    ).created.id;
    const added = await toolData<SubscriptionWrite>(
      token,
      "project_subscribe",
      { projectId, personHandle: "@bia" },
    );
    expect(added.before).toBeNull();
    expect(added.after).toMatchObject({
      user: { id: personId, handle: "bia" },
      reasons: ["MANUAL"],
    });
    expect(
      await toolData<SubscriptionWrite>(token, "project_subscribe", {
        projectId,
        personId,
        unsubscribe: true,
      }),
    ).toEqual({ before: added.after, after: null });
    expect(
      (
        await toolError(token, "project_subscribe", {
          projectId,
          personId,
          personHandle: "bia",
        })
      ).code,
    ).toBe("invalid_arguments");
    const mine = await newProject(token, "Só meu");
    // NOTE: fazer-ai/projects#1584. The refusal names the project, on the way in and on the way out.
    for (const person of [
      { personHandle: "bia" },
      { personHandle: "ninguem" },
      { personId: "999999" },
      { personId: "99999999999999999999999" },
      { personHandle: "ninguem", unsubscribe: true },
    ])
      expect(
        await toolError(token, "project_subscribe", {
          projectId: mine,
          ...person,
        }),
      ).toMatchObject({
        code: "not_found",
        message: "This person was not found or cannot see the project",
      });
  });

  test("task_subscribe with personHandle or personId adds and removes someone else, and refuses who cannot see the task", async () => {
    const { write: token } = await keysFor("ana");
    await keysFor("bia");
    const { id } = await prisma.user.findFirstOrThrow({
      where: { handle: "bia" },
      select: { id: true },
    });
    const bia = { id: id.toString() };
    const project = (
      await toolData<{ created: { id: string } }>(token, "project_create", {
        title: "Aberto",
        access: "PUBLIC",
      })
    ).created.id;
    const taskId = (
      await toolData<{ task: { id: string } }>(token, "task_create", {
        title: "t",
        projectId: project,
      })
    ).task.id;
    const added = await toolData<SubscriptionWrite>(token, "task_subscribe", {
      taskId,
      personHandle: "@bia",
    });
    expect(added.before).toBeNull();
    expect(added.after).toMatchObject({
      user: { id: bia.id, handle: "bia" },
      reasons: ["MANUAL"],
    });
    expect(
      await toolData<SubscriptionWrite>(token, "task_subscribe", {
        taskId,
        personId: bia.id,
      }),
    ).toEqual({ before: added.after, after: added.after });
    const activity = await toolData<{
      data: { action: string; meta: { person?: { handle: string } } }[];
    }>(token, "task_activity", { taskId });
    expect(activity.data[0]).toMatchObject({
      action: "subscription.added",
      meta: { person: { handle: "bia" } },
    });
    expect(
      await toolData<SubscriptionWrite>(token, "task_subscribe", {
        taskId,
        personId: bia.id,
        unsubscribe: true,
      }),
    ).toEqual({ before: added.after, after: null });

    expect(
      (
        await toolError(token, "task_subscribe", {
          taskId,
          personId: bia.id,
          personHandle: "bia",
        })
      ).code,
    ).toBe("invalid_arguments");
    const mine = await newTask(token, "só minha");
    for (const person of [{ personHandle: "bia" }, { personHandle: "ninguem" }])
      expect(
        await toolError(token, "task_subscribe", { taskId: mine, ...person }),
      ).toMatchObject({
        code: "not_found",
        message: "This person was not found or cannot see the task",
      });
  });

  test("project_subscribers is GET /subscribers, and project_subscribe follows and leaves the thread as PUT and DELETE do", async () => {
    const { write: token } = await keysFor("ana");
    const projectId = await newProject(token, "Clientes");
    const path = `/api/v1/projects/${projectId}`;

    const empty = await toolData<{ data: Subscriber[] }>(
      token,
      "project_subscribers",
      { projectId: `#${projectId}` },
    );
    expect(empty).toEqual({ data: [] });
    expect(empty).toEqual(await rest(token, `${path}/subscribers`));

    const subscribed = await toolData<SubscriptionWrite>(
      token,
      "project_subscribe",
      { projectId },
    );
    expect(subscribed.before).toBeNull();
    expect(subscribed.after?.reasons).toEqual(["MANUAL"]);
    expect(subscribed.after).toEqual(
      await rest(token, `${path}/subscription`, "PUT"),
    );
    const listed = await toolData<{ data: Subscriber[] }>(
      token,
      "project_subscribers",
      { projectId },
    );
    expect(listed).toEqual(await rest(token, `${path}/subscribers`));
    expect(listed.data).toEqual([subscribed.after as Subscriber]);
    expect(
      await subscriptionActivities("PROJECT", projectId, "subscription.added"),
    ).toBe(1);

    const removed = await toolData<SubscriptionWrite>(
      token,
      "project_subscribe",
      { projectId, unsubscribe: true },
    );
    expect(removed).toEqual({ before: subscribed.after, after: null });
    expect(
      (await rest<{ data: Subscriber[] }>(token, `${path}/subscribers`)).data,
    ).toEqual([]);
    expect(
      await subscriptionActivities(
        "PROJECT",
        projectId,
        "subscription.removed",
      ),
    ).toBe(1);
  });

  test("a task or project the key cannot see is not_found on every tool, and nothing is written", async () => {
    const { write: owner } = await keysFor("ana");
    const taskId = await newTask(owner, "Pagar DAS");
    const projectId = await newProject(owner, "Clientes");
    const { write: stranger } = await keysFor("bruno");

    for (const [name, args] of [
      ["task_subscribers", { taskId }],
      ["task_subscribe", { taskId }],
      ["task_subscribe", { taskId, unsubscribe: true }],
      ["project_subscribers", { projectId }],
      ["project_subscribe", { projectId }],
      ["project_subscribe", { projectId, unsubscribe: true }],
      ["task_subscribers", { taskId: "999999999" }],
      ["project_subscribe", { projectId: "999999999" }],
    ] as const) {
      const error = await toolError(stranger, name, args);
      expect(`${name}: ${error.code}`).toBe(`${name}: not_found`);
    }
    expect(
      (
        await rest<{ data: Subscriber[] }>(
          owner,
          `/api/v1/tasks/${taskId}/subscribers`,
        )
      ).data.map((s) => s.reasons),
    ).toEqual([["AUTHOR"]]);
    expect(
      (
        await rest<{ data: Subscriber[] }>(
          owner,
          `/api/v1/projects/${projectId}/subscribers`,
        )
      ).data,
    ).toEqual([]);
  });

  test("a read-only key reads the subscribers and is forbidden both writes", async () => {
    const { write, readOnly } = await keysFor("ana");
    const taskId = await newTask(write, "Pagar DAS");
    const projectId = await newProject(write, "Clientes");

    expect(await toolData(readOnly, "task_subscribers", { taskId })).toEqual(
      await rest(write, `/api/v1/tasks/${taskId}/subscribers`),
    );
    expect(
      await toolData(readOnly, "project_subscribers", { projectId }),
    ).toEqual(await rest(write, `/api/v1/projects/${projectId}/subscribers`));

    for (const [name, args] of [
      ["task_subscribe", { taskId }],
      ["task_subscribe", { taskId, unsubscribe: true }],
      ["project_subscribe", { projectId }],
      ["project_subscribe", { projectId, unsubscribe: true }],
    ] as const) {
      const error = await toolError(readOnly, name, args);
      expect(`${name}: ${error.code}`).toBe(`${name}: forbidden`);
    }
    expect(
      (
        await rest<{ data: Subscriber[] }>(
          write,
          `/api/v1/tasks/${taskId}/subscribers`,
        )
      ).data.map((s) => s.reasons),
    ).toEqual([["AUTHOR"]]);
  });
});
