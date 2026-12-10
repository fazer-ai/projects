import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { SUBSCRIPTION_LOCK_KEY } from "@/api/features/tasks/subscriptions/subscriptions.store";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  activitiesOf,
  type Comment,
  holdTransaction,
  people,
  postTaskComment,
  reasonsByHandle,
  type Subscriber,
  subscribe,
  subscriberList,
  subscribers,
  unsubscribe,
  waitForLockWaiters,
} from "./helpers/collaboration";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  agentWithKey,
  createProject,
  createTask,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

describeIntegration("task subscriptions through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("criterion 7: the creator is AUTHOR and COMMENTER, the assignee is ASSIGNEE, an unsubscribe removes every reason and a new assignment subscribes again", async () => {
    const { gabriel, lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      assigneeIds: [lucas.id.toString()],
    });
    await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "começando" }),
      201,
    );

    const list = await subscriberList(asGabriel, task.id);
    expect(
      list.map((s) => [s.user.handle, s.reasons, s.reason]).sort(),
    ).toEqual([
      ["gabriel", ["AUTHOR", "COMMENTER"], "COMMENTER"],
      ["lucas", ["ASSIGNEE"], "ASSIGNEE"],
    ]);
    expect(list.find((s) => s.user.handle === "lucas")?.user).toEqual({
      id: lucas.id.toString(),
      handle: "lucas",
      name: "Lucas",
      kind: "HUMAN",
    });

    const removed = await unsubscribe(asLucas, task.id);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ success: true });
    expect(await reasonsByHandle(asGabriel, task.id)).toEqual({
      gabriel: ["AUTHOR", "COMMENTER"],
    });
    // NOTE: unsubscribing again is a no-op, and so is a patch that leaves lucas where he was.
    expect((await unsubscribe(asLucas, task.id)).status).toBe(200);
    await okJson(
      await patchTask(asGabriel, task.id, {
        addAssigneeIds: [lucas.id.toString()],
        title: "renomeada",
      }),
    );
    expect(Object.keys(await reasonsByHandle(asGabriel, task.id))).toEqual([
      "gabriel",
    ]);

    await okJson(
      await patchTask(asGabriel, task.id, {
        removeAssigneeIds: [lucas.id.toString()],
      }),
    );
    await okJson(
      await patchTask(asGabriel, task.id, {
        addAssigneeIds: [lucas.id.toString()],
      }),
    );
    expect(await reasonsByHandle(asGabriel, task.id)).toEqual({
      gabriel: ["AUTHOR", "COMMENTER"],
      lucas: ["ASSIGNEE"],
    });

    const added = await activitiesOf("TASK", task.id, "subscription.added");
    expect(
      added.map((a) => [
        (a.meta as { userId: string }).userId,
        (a.meta as { reason: string }).reason,
      ]),
    ).toEqual([
      [gabriel.id.toString(), "AUTHOR"],
      [lucas.id.toString(), "ASSIGNEE"],
      [gabriel.id.toString(), "COMMENTER"],
      [lucas.id.toString(), "ASSIGNEE"],
    ]);
    const gone = await activitiesOf("TASK", task.id, "subscription.removed");
    expect(gone).toHaveLength(1);
    expect(gone[0]?.actorId).toBe(lucas.id);
    expect(gone[0]?.meta).toMatchObject({ userId: lucas.id.toString() });
    expect(gone[0]?.before).toEqual({ reasons: ["ASSIGNEE"] });
  });

  test("PUT subscribes the caller as MANUAL and is idempotent; DELETE is idempotent", async () => {
    const { ana, asGabriel, asAna } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });

    const first = await okJson<Subscriber>(await subscribe(asAna, task.id));
    expect(first).toMatchObject({
      user: { id: ana.id.toString(), handle: "ana" },
      reason: "MANUAL",
      reasons: ["MANUAL"],
    });
    const second = await okJson<Subscriber>(await subscribe(asAna, task.id));
    expect(second).toEqual(first);
    expect(
      await activitiesOf("TASK", task.id, "subscription.added").then((rows) =>
        rows.filter(
          (r) => (r.meta as { userId: string }).userId === ana.id.toString(),
        ),
      ),
    ).toHaveLength(1);

    // NOTE: the author opting in explicitly keeps AUTHOR and records the choice.
    const author = await okJson<Subscriber>(
      await subscribe(asGabriel, task.id),
    );
    expect(author.reasons).toEqual(["AUTHOR", "MANUAL"]);

    expect((await unsubscribe(asAna, task.id)).status).toBe(200);
    expect((await unsubscribe(asAna, task.id)).status).toBe(200);
    expect(
      await activitiesOf("TASK", task.id, "subscription.removed"),
    ).toHaveLength(1);
    expect(Object.keys(await reasonsByHandle(asGabriel, task.id))).toEqual([
      "gabriel",
    ]);
  });

  test("a mention in the description subscribes on create, and a PATCH subscribes only the people it newly mentions", async () => {
    const { asGabriel, asLucas, asAdmin } = await people();
    const bot = await agentWithKey(asAdmin, "ops-bot");
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(bot.headers, {
      title: "t",
      projectId: project.id,
      description: "para @lucas",
    });
    expect(await reasonsByHandle(asGabriel, task.id)).toEqual({
      "ops-bot": ["AUTHOR"],
      lucas: ["MENTIONED"],
    });
    expect((await unsubscribe(asLucas, task.id)).status).toBe(200);

    await okJson(
      await patchTask(asGabriel, task.id, {
        description: "para @lucas e @ana",
      }),
    );
    expect(await reasonsByHandle(asGabriel, task.id)).toEqual({
      "ops-bot": ["AUTHOR"],
      ana: ["MENTIONED"],
    });
  });

  test("an invisible task is a 404 on every subscription route; a read-only key lists subscribers and cannot subscribe", async () => {
    const { asGabriel, asLucas } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "sigilo",
      projectId: secret.id,
    });
    expect((await subscribers(asLucas, hidden.id)).status).toBe(404);
    expect((await subscribe(asLucas, hidden.id)).status).toBe(404);
    expect((await unsubscribe(asLucas, hidden.id)).status).toBe(404);
    expect((await subscribers(asGabriel, "999999")).status).toBe(404);
    expect(await prisma.entitySubscription.count()).toBe(1);

    const reader = await createHuman({
      email: "reader@example.com",
      handle: "reader",
    });
    const readOnly = withBearer(
      (
        await createKeyByCookie(
          withCookie(await sessionCookieFor(reader)).Cookie as string,
          { name: "ro", scopes: ["read"] },
        )
      ).token,
    );
    const open = await createProject(asGabriel, { title: "Aberto" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: open.id,
    });
    expect((await subscribers(readOnly, task.id)).status).toBe(200);
    expect((await subscribe(readOnly, task.id)).status).toBe(403);
  });

  test("a deactivated subscriber is left out of the list", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    await okJson(await subscribe(asLucas, task.id));
    await prisma.user.update({
      where: { id: lucas.id },
      data: { deactivatedAt: new Date() },
    });
    expect(Object.keys(await reasonsByHandle(asGabriel, task.id))).toEqual([
      "gabriel",
    ]);
  });

  test("a comment's COMMENTER and MENTIONED subscriptions serialize on one lock instead of racing each other's rows in opposite order", async () => {
    // NOTE: A comment grants COMMENTER (its author) and MENTIONED (its mentions) as two separate
    // statements; a comment from A mentioning B, concurrent with one from B mentioning A, would
    // otherwise lock those two rows in the opposite order across the two writers and deadlock (no
    // row to lock FOR UPDATE ahead of a first-ever subscription, and even an existing pair can
    // deadlock across two unordered multi-row upserts). Proven here by holding the SAME advisory
    // lock `addSubscriptions` now takes and observing the comment's own write block on it, rather
    // than by racing two real comments and hoping to hit the exact interleaving that deadlocks.
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });

    const holder = holdTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUBSCRIPTION_LOCK_KEY}::bigint)`;
    });
    await holder.held;
    const posting = postTaskComment(asGabriel, task.id, { body: "oi" });
    await waitForLockWaiters(1);
    holder.release();
    const [response] = await Promise.all([posting, holder.done]);
    expect(response.status).toBe(201);
    expect(Object.keys(await reasonsByHandle(asGabriel, task.id))).toEqual([
      "gabriel",
    ]);
  });
});
