import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  activitiesOf,
  type Comment,
  people,
  postProjectComment,
  projectReasonsByHandle,
  projectSubscribers,
  type Subscriber,
  subscribeToProject,
  unsubscribeFromProject,
} from "./helpers/collaboration";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  adminKeyOf,
  createProject,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#26. The caller's own subscription to a project, and who follows it: the
// same rules as a task's (`subscriptions.test.ts`), on the list a project's comment thread is
// announced to.
describeIntegration("project subscriptions through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("criterion 1: commenting subscribes, DELETE takes the person out of the list, and a later comment subscribes them again as COMMENTER", async () => {
    const { asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    await okJson<Comment>(
      await postProjectComment(asLucas, project.id, {
        body: "entrando na thread, @ana",
      }),
      201,
    );
    expect(await projectReasonsByHandle(asGabriel, project.id)).toEqual({
      lucas: ["COMMENTER"],
      ana: ["MENTIONED"],
    });

    const removed = await unsubscribeFromProject(asLucas, project.id);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ success: true });
    expect(await projectReasonsByHandle(asGabriel, project.id)).toEqual({
      ana: ["MENTIONED"],
    });

    await okJson<Comment>(
      await postProjectComment(asLucas, project.id, { body: "de volta" }),
      201,
    );
    expect(await projectReasonsByHandle(asGabriel, project.id)).toEqual({
      ana: ["MENTIONED"],
      lucas: ["COMMENTER"],
    });
  });

  test("criterion 2: PUT twice records one activity; DELETE with no subscription answers 200 and records nothing", async () => {
    const { ana, asGabriel, asAna } = await people();
    const project = await createProject(asGabriel, { title: "P" });

    const none = await unsubscribeFromProject(asAna, project.id);
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ success: true });
    expect(
      await activitiesOf("PROJECT", project.id, "subscription.removed"),
    ).toHaveLength(0);

    const first = await okJson<Subscriber>(
      await subscribeToProject(asAna, project.id),
    );
    expect(first).toMatchObject({
      user: { id: ana.id.toString(), handle: "ana" },
      reason: "MANUAL",
      reasons: ["MANUAL"],
    });
    const second = await okJson<Subscriber>(
      await subscribeToProject(asAna, project.id),
    );
    expect(second).toEqual(first);
    const added = await activitiesOf(
      "PROJECT",
      project.id,
      "subscription.added",
    );
    expect(added).toHaveLength(1);
    expect(added[0]?.meta).toEqual({
      userId: ana.id.toString(),
      reason: "MANUAL",
    });
    expect(added[0]?.actorId).toBe(ana.id);

    expect((await unsubscribeFromProject(asAna, project.id)).status).toBe(200);
    expect((await unsubscribeFromProject(asAna, project.id)).status).toBe(200);
    const removed = await activitiesOf(
      "PROJECT",
      project.id,
      "subscription.removed",
    );
    expect(removed).toHaveLength(1);
    expect(removed[0]?.before).toEqual({ reasons: ["MANUAL"] });
    expect(await projectReasonsByHandle(asGabriel, project.id)).toEqual({});
  });

  test("criterion 3: a private project the caller cannot see is a 404 on all three routes; a read-only key lists and cannot subscribe", async () => {
    const { asGabriel, asLucas } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    expect((await projectSubscribers(asLucas, secret.id)).status).toBe(404);
    expect((await subscribeToProject(asLucas, secret.id)).status).toBe(404);
    expect((await unsubscribeFromProject(asLucas, secret.id)).status).toBe(404);
    expect((await projectSubscribers(asGabriel, "999999")).status).toBe(404);
    expect(await prisma.entitySubscription.count()).toBe(0);
    expect(
      await prisma.activity.count({
        where: { action: { startsWith: "subscription." } },
      }),
    ).toBe(0);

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
    expect((await projectSubscribers(readOnly, open.id)).status).toBe(200);
    expect((await subscribeToProject(readOnly, open.id)).status).toBe(403);
    expect((await unsubscribeFromProject(readOnly, open.id)).status).toBe(403);
  });

  test("a project in the trash is a 404 on all three routes, for its owner too: the write checks the project inside its own transaction", async () => {
    const { asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Descartável" });
    await okJson<Comment>(
      await postProjectComment(asLucas, project.id, { body: "oi" }),
      201,
    );
    const deleted = await api(`/api/v1/projects/${project.id}`, {
      method: "DELETE",
      headers: asGabriel,
    });
    expect(deleted.status).toBe(200);
    for (const headers of [asGabriel, asLucas]) {
      expect((await projectSubscribers(headers, project.id)).status).toBe(404);
      expect((await subscribeToProject(headers, project.id)).status).toBe(404);
      expect((await unsubscribeFromProject(headers, project.id)).status).toBe(
        404,
      );
    }
    expect(
      await prisma.entitySubscription.count({
        where: { entityType: "PROJECT", entityId: BigInt(project.id) },
      }),
    ).toBe(1);
  });

  test("the same Idempotency-Key subscribes once, and a replay is reauthorized for the credential asking now", async () => {
    const { asGabriel, asAdmin } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const headers = { ...asGabriel, "Idempotency-Key": "subscribe-1" };
    const first = await subscribeToProject(headers, project.id);
    expect(first.status).toBe(200);
    const again = await subscribeToProject(headers, project.id);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");

    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin",
          scopes: ["read", "write"],
        })
      ).token,
    );
    // NOTE: recorded by the admin's key that holds `admin`, replayed by a narrower key of the SAME
    // agent, so the ledger's `principalUserId` matches.
    const full = await adminKeyOf(asAdmin);
    for (const [index, method] of ["PUT", "DELETE"].entries()) {
      const key = `project-subscription-replay-${index}`;
      const path = `/api/v1/projects/${secret.id}/subscription`;
      const recorded = await json(path, method, undefined, {
        ...full,
        "Idempotency-Key": key,
      });
      expect(recorded.status).toBe(200);
      const replay = await json(path, method, undefined, {
        ...narrow,
        "Idempotency-Key": key,
      });
      expect(replay.status).toBe(404);
      expect(replay.headers.get("idempotent-replayed")).not.toBe("true");
    }
  });
});
