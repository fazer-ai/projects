import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import {
  activitiesOf,
  changesFor,
  deleteLink,
  holdTransaction,
  type Link,
  linkList,
  people,
  postLink,
  taskLinks,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { createKeyByCookie, json, withBearer } from "./helpers/principals";
import {
  completeTask,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  moveTask,
  okJson,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

async function linkRows() {
  return prisma.entityLink.findMany({ orderBy: { id: "asc" } });
}

async function tasks<const T extends readonly string[]>(
  headers: Headers,
  projectId: string,
  titles: T,
): Promise<{ [K in keyof T]: { id: string; title: string } }> {
  const out: Array<{ id: string; title: string }> = [];
  for (const title of titles) {
    out.push(await createTask(headers, { title, projectId }));
  }
  return out as { [K in keyof T]: { id: string; title: string } };
}

describeIntegration("task links through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("criterion 4: A BLOCKS B is one row, B reads it as BLOCKED_BY, and the inverse spelling from B answers 200 with the same row", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b] = await tasks(asGabriel, project.id, ["A", "B"]);

    const created = await okJson<Link>(
      await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "BLOCKS" }),
      201,
    );
    expect(created).toMatchObject({
      kind: "BLOCKS",
      direction: "out",
      task: { id: b.id, title: "B", projectId: project.id, doneAt: null },
    });

    const fromB = await linkList(asGabriel, b.id);
    expect(fromB).toHaveLength(1);
    expect(fromB[0]).toMatchObject({
      id: created.id,
      kind: "BLOCKED_BY",
      direction: "in",
      task: { id: a.id, title: "A" },
    });
    expect(await linkList(asGabriel, a.id)).toEqual([created]);

    const again = await postLink(asGabriel, b.id, {
      toTaskId: a.id,
      kind: "BLOCKED_BY",
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(fromB[0]);
    const repeat = await postLink(asGabriel, a.id, {
      toTaskId: b.id,
      kind: "BLOCKS",
    });
    expect(repeat.status).toBe(200);

    const rows = await linkRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fromType: "TASK",
      fromId: BigInt(a.id),
      toType: "TASK",
      toId: BigInt(b.id),
      kind: "BLOCKS",
      createdById: gabriel.id,
    });

    const [activity, ...rest] = await activitiesOf(
      "LINK",
      created.id,
      "link.created",
    );
    expect(rest).toEqual([]);
    expect(activity?.meta).toEqual({
      fromType: "TASK",
      fromId: a.id,
      toType: "TASK",
      toId: b.id,
      kind: "BLOCKS",
    });

    const detail = await readTask(asGabriel, b.id);
    expect(detail.links).toEqual(fromB);
    expect(detail.linksCount).toBe(1);
  });

  test("criterion 5: RELATED from A to B and then from B to A is one row stored from the smaller id, and both sides read RELATED", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b] = await tasks(asGabriel, project.id, ["A", "B"]);

    const first = await postLink(asGabriel, b.id, {
      toTaskId: a.id,
      kind: "RELATED",
    });
    expect(first.status).toBe(201);
    const second = await postLink(asGabriel, a.id, {
      toTaskId: b.id,
      kind: "RELATED",
    });
    expect(second.status).toBe(200);

    const rows = await linkRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fromId: BigInt(a.id),
      toId: BigInt(b.id),
      kind: "RELATED",
    });
    expect(
      (await linkList(asGabriel, a.id)).map((l) => [l.kind, l.task.id]),
    ).toEqual([["RELATED", b.id]]);
    expect(
      (await linkList(asGabriel, b.id)).map((l) => [l.kind, l.task.id]),
    ).toEqual([["RELATED", a.id]]);
  });

  test("every inverse spelling is stored as its canonical kind with the sides swapped, and reads back under the right name from each side", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const pairs: Array<[string, string]> = [
      ["PARENT_OF", "SUBTASK_OF"],
      ["BLOCKED_BY", "BLOCKS"],
      ["FOLLOWS", "PRECEDES"],
      ["DUPLICATED_BY", "DUPLICATE_OF"],
      ["COPIED_TO", "COPIED_FROM"],
      ["REFERENCED_BY", "REFERENCES"],
    ];
    for (const [inverse, canonical] of pairs) {
      const [x, y] = await tasks(asGabriel, project.id, ["x", "y"]);
      const link = await okJson<Link>(
        await postLink(asGabriel, x.id, { toTaskId: y.id, kind: inverse }),
        201,
      );
      expect([inverse, link.kind, link.direction]).toEqual([
        inverse,
        inverse,
        "in",
      ]);
      const row = await prisma.entityLink.findUniqueOrThrow({
        where: { id: BigInt(link.id) },
      });
      expect([inverse, row.kind, row.fromId, row.toId]).toEqual([
        inverse,
        canonical,
        BigInt(y.id),
        BigInt(x.id),
      ]);
      const fromY = await linkList(asGabriel, y.id);
      expect([inverse, fromY[0]?.kind, fromY[0]?.direction]).toEqual([
        inverse,
        canonical,
        "out",
      ]);
    }
    expect(await linkRows()).toHaveLength(pairs.length);
  });

  test("criterion 6: a link to itself and a SUBTASK_OF that closes a cycle, direct or deep, are 422s that write nothing", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b, c] = await tasks(asGabriel, project.id, ["A", "B", "C"]);

    for (const kind of ["BLOCKS", "RELATED", "SUBTASK_OF", "PARENT_OF"]) {
      const self = await postLink(asGabriel, a.id, { toTaskId: a.id, kind });
      expect([kind, self.status]).toEqual([kind, 422]);
    }

    expect(
      (await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "SUBTASK_OF" }))
        .status,
    ).toBe(201);
    expect(
      (await postLink(asGabriel, b.id, { toTaskId: a.id, kind: "SUBTASK_OF" }))
        .status,
    ).toBe(422);
    // NOTE: the same cycle in the inverse spelling.
    expect(
      (await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "PARENT_OF" }))
        .status,
    ).toBe(422);
    expect(await linkRows()).toHaveLength(1);

    // NOTE: now C SUBTASK_OF B and B SUBTASK_OF A, so A SUBTASK_OF C closes a cycle three deep.
    await prisma.entityLink.deleteMany();
    expect(
      (await postLink(asGabriel, c.id, { toTaskId: b.id, kind: "SUBTASK_OF" }))
        .status,
    ).toBe(201);
    expect(
      (await postLink(asGabriel, b.id, { toTaskId: a.id, kind: "SUBTASK_OF" }))
        .status,
    ).toBe(201);
    const deep = await postLink(asGabriel, a.id, {
      toTaskId: c.id,
      kind: "SUBTASK_OF",
    });
    expect(deep.status).toBe(422);
    expect(await linkRows()).toHaveLength(2);
    // NOTE: other kinds are free to point back: only the subtask tree must stay acyclic.
    expect(
      (await postLink(asGabriel, a.id, { toTaskId: c.id, kind: "BLOCKS" }))
        .status,
    ).toBe(201);
    expect(
      (await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "RELATED" }))
        .status,
    ).toBe(201);
  });

  test("two concurrent SUBTASK_OF writes that would close a cycle are serialized: one lands, the other is a 422", async () => {
    const { TASK_LINK_TREE_LOCK_KEY } = await import(
      "@/api/features/tasks/links/links.service"
    );
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b] = await tasks(asGabriel, project.id, ["A", "B"]);
    const holder = holdTransaction(
      (tx) =>
        tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`,
    );
    await holder.held;
    const first = postLink(asGabriel, a.id, {
      toTaskId: b.id,
      kind: "SUBTASK_OF",
    });
    const second = postLink(asGabriel, b.id, {
      toTaskId: a.id,
      kind: "SUBTASK_OF",
    });
    await waitForLockWaiters(2);
    holder.release();
    await holder.done;
    const statuses = [(await first).status, (await second).status].sort();
    expect(statuses).toEqual([201, 422]);
    expect(await linkRows()).toHaveLength(1);
  });

  test("a request that meets the same pair being written concurrently answers 200 with that row instead of a second one or a 500", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b] = await tasks(asGabriel, project.id, ["A", "B"]);
    let heldId = 0n;
    const holder = holdTransaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ id: bigint }>>`
        INSERT INTO "entity_links" ("org_id", "from_type", "from_id", "to_type", "to_id", "kind", "created_by_id")
        VALUES (1, 'TASK', ${BigInt(a.id)}, 'TASK', ${BigInt(b.id)}, 'BLOCKS', ${gabriel.id})
        RETURNING "id"
      `;
      heldId = row?.id ?? 0n;
    });
    await holder.held;
    const racing = postLink(asGabriel, b.id, {
      toTaskId: a.id,
      kind: "BLOCKED_BY",
    });
    await waitForLockWaiters(1);
    holder.release();
    await holder.done;
    const res = await racing;
    expect(res.status).toBe(200);
    expect(((await res.json()) as Link).id).toBe(heldId.toString());
    expect(await linkRows()).toHaveLength(1);
  });

  test("a duplicate create that finds the pair already there locks it, so a concurrent DELETE waits instead of racing the read", async () => {
    const links = await import("@/api/features/tasks/links/links.service");
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b] = await tasks(asGabriel, project.id, ["A", "B"]);
    const existing = await okJson<Link>(
      await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "BLOCKS" }),
      201,
    );
    const actor = {
      viewer: {
        userId: gabriel.id,
        visibleAs: gabriel.id,
        isAdmin: false,
        orgId: 1n,
      },
      via: "WEB" as const,
      kind: "HUMAN" as const,
      timezone: "America/Sao_Paulo",
    };
    // NOTE: `work` runs the REAL duplicate-create to completion (its own insert no-ops, since the
    // pair is already there) before `held` resolves, but the transaction stays open, uncommitted,
    // until `release()`: whatever row lock `createTaskLink` took to read the existing row back is
    // still held while the racing DELETE fires below. Without that lock, the DELETE races ahead
    // instead of queuing, and `waitForLockWaiters` below times out.
    const holder = holdTransaction((tx) =>
      links.createTaskLink(
        BigInt(a.id),
        { toTaskId: BigInt(b.id), kind: "BLOCKS" },
        actor,
        tx as never,
      ),
    );
    await holder.held;
    const racing = deleteLink(asGabriel, a.id, existing.id);
    await waitForLockWaiters(1);
    holder.release();
    await holder.done;
    const res = await racing;
    expect(res.status).toBe(200);
    expect(await linkRows()).toHaveLength(0);
  });

  test("a hidden task on the other side never shows: not in the list, not in the count, not in the feed, and not deletable", async () => {
    const { asGabriel, asLucas } = await people();
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const visible = await createTask(asGabriel, {
      title: "pública",
      projectId: open.id,
    });
    const other = await createTask(asGabriel, {
      title: "outra pública",
      projectId: open.id,
    });
    const hidden = await createTask(asGabriel, {
      title: "título secreto",
      projectId: secret.id,
    });
    const hiddenLink = await okJson<Link>(
      await postLink(asGabriel, hidden.id, {
        toTaskId: visible.id,
        kind: "BLOCKS",
      }),
      201,
    );
    const shownLink = await okJson<Link>(
      await postLink(asGabriel, visible.id, {
        toTaskId: other.id,
        kind: "RELATED",
      }),
      201,
    );

    const seen = await linkList(asLucas, visible.id);
    expect(seen.map((l) => [l.id, l.task.id])).toEqual([
      [shownLink.id, other.id],
    ]);
    const detail = await readTask(asLucas, visible.id);
    expect(detail.linksCount).toBe(1);
    expect(detail.links).toEqual(seen);
    expect(JSON.stringify(detail)).not.toContain("título secreto");
    expect((await deleteLink(asLucas, visible.id, hiddenLink.id)).status).toBe(
      404,
    );
    // NOTE: linking to a task the caller cannot see is a 404, in either position.
    expect(
      (
        await postLink(asLucas, visible.id, {
          toTaskId: hidden.id,
          kind: "BLOCKS",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await postLink(asLucas, hidden.id, {
          toTaskId: visible.id,
          kind: "BLOCKS",
        })
      ).status,
    ).toBe(404);
    expect((await taskLinks(asLucas, hidden.id)).status).toBe(404);
    expect((await linkList(asGabriel, visible.id)).length).toBe(2);

    await ageChanges();
    const feed = await changesFor(asLucas);
    expect(
      feed.filter((c) => c.action.startsWith("link.")).map((c) => c.entityId),
    ).toEqual([shownLink.id]);
    expect(
      feed.filter((c) => c.entityType === "TASK" && c.entityId === hidden.id),
    ).toEqual([]);
    // NOTE: the owner of both sides sees both links in the feed.
    expect(
      (await changesFor(asGabriel))
        .filter((c) => c.action === "link.created")
        .map((c) => c.entityId),
    ).toEqual([hiddenLink.id, shownLink.id]);
  });

  test("a deleted task disappears from its partners' links, and a done task carries its doneAt", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b, c] = await tasks(asGabriel, project.id, ["A", "B", "C"]);
    await okJson(
      await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "PRECEDES" }),
      201,
    );
    const toC = await okJson<Link>(
      await postLink(asGabriel, a.id, { toTaskId: c.id, kind: "REFERENCES" }),
      201,
    );
    expect((await completeTask(asGabriel, c.id)).status).toBe(200);
    expect((await deleteTask(asGabriel, b.id)).status).toBe(200);

    const links = await linkList(asGabriel, a.id);
    expect(links.map((l) => l.id)).toEqual([toC.id]);
    expect(links[0]?.task.doneAt).not.toBeNull();
    expect((await readTask(asGabriel, a.id)).linksCount).toBe(1);
    expect((await taskLinks(asGabriel, b.id)).status).toBe(404);
  });

  test("either side can remove a link; a link that is not the task's is a 404; the removal is recorded with both sides", async () => {
    const { gabriel, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b, c] = await tasks(asGabriel, project.id, ["A", "B", "C"]);
    const ab = await okJson<Link>(
      await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "DUPLICATE_OF" }),
      201,
    );
    const bc = await okJson<Link>(
      await postLink(asLucas, b.id, { toTaskId: c.id, kind: "BLOCKS" }),
      201,
    );

    expect((await deleteLink(asGabriel, c.id, ab.id)).status).toBe(404);
    expect((await deleteLink(asGabriel, a.id, "999999")).status).toBe(404);
    const removed = await deleteLink(asLucas, b.id, ab.id);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ success: true });
    expect((await deleteLink(asGabriel, a.id, ab.id)).status).toBe(404);
    // NOTE: the other side of a canonical row removes it too.
    expect((await deleteLink(asGabriel, c.id, bc.id)).status).toBe(200);
    expect(await linkRows()).toEqual([]);

    const [deleted] = await activitiesOf("LINK", ab.id, "link.deleted");
    expect(deleted?.meta).toEqual({
      fromType: "TASK",
      fromId: a.id,
      toType: "TASK",
      toId: b.id,
      kind: "DUPLICATE_OF",
    });
    expect(deleted?.actorId).not.toBe(gabriel.id);
  });

  test("an unknown kind is refused by the schema, the same Idempotency-Key creates one link, and a replay is reauthorized", async () => {
    const { asGabriel, asAdmin } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a, b] = await tasks(asGabriel, project.id, ["A", "B"]);
    expect(
      (await postLink(asGabriel, a.id, { toTaskId: b.id, kind: "ENEMY_OF" }))
        .status,
    ).toBe(422);
    // NOTE: an id out of range is a 404, whether out of range by VALUE (past the signed bigint
    // ceiling) or by DIGIT COUNT (`ID_PATTERN`'s shape ceiling is 40 digits, see `shared/ids.ts`),
    // never a shape-validation 422: both are equally impossible ids.
    expect(
      (
        await postLink(asGabriel, a.id, {
          toTaskId: "99999999999999999999",
          kind: "BLOCKS",
        })
      ).status,
    ).toBe(404);
    expect(
      (await postLink(asGabriel, a.id, { toTaskId: "999999", kind: "BLOCKS" }))
        .status,
    ).toBe(404);

    const headers = { ...asGabriel, "Idempotency-Key": "link-1" };
    const body = { toTaskId: b.id, kind: "BLOCKS" };
    expect((await postLink(headers, a.id, body)).status).toBe(201);
    const replay = await postLink(headers, a.id, body);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await linkRows()).toHaveLength(1);

    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin",
          scopes: ["read", "write"],
        })
      ).token,
    );
    const path = `/api/v1/tasks/${a.id}/links`;
    const linkBody = { toTaskId: hidden.id, kind: "RELATED" };
    const recorded = await json(path, "POST", linkBody, {
      ...asAdmin,
      "Idempotency-Key": "link-replay",
    });
    expect(recorded.status).toBe(201);
    const narrowReplay = await json(path, "POST", linkBody, {
      ...narrow,
      "Idempotency-Key": "link-replay",
    });
    expect(narrowReplay.status).toBe(404);
    expect(narrowReplay.headers.get("idempotent-replayed")).not.toBe("true");
  });

  test("a DELETE replay is reauthorized against the link's OTHER end too, not just the path's task", async () => {
    const { asGabriel, asAdmin } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a] = await tasks(asGabriel, project.id, ["A"]);
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });
    const link = await okJson<Link>(
      await postLink(asAdmin, a.id, { toTaskId: hidden.id, kind: "RELATED" }),
      201,
    );

    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin-delete",
          scopes: ["read", "write"],
        })
      ).token,
    );

    const deleted = await deleteLink(
      { ...asAdmin, "Idempotency-Key": "link-delete-replay" },
      a.id,
      link.id,
    );
    expect(deleted.status).toBe(200);
    expect(await linkRows()).toHaveLength(0);

    const replay = await deleteLink(
      { ...narrow, "Idempotency-Key": "link-delete-replay" },
      a.id,
      link.id,
    );
    // NOTE: The narrower key never had admin scope, so it could never see the private `hidden`
    // task: replaying the deletion must not hand back the cached 200, which would confirm a link
    // to a task this credential cannot see ever existed.
    expect(replay.status).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).not.toBe("true");
  });

  test("a POST replay is reauthorized against the OTHER task it embeds too, not just the path's", async () => {
    const { asGabriel, asAdmin } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const [a] = await tasks(asGabriel, project.id, ["A"]);
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });

    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin-create",
          scopes: ["read", "write"],
        })
      ).token,
    );

    const created = await okJson<Link>(
      await postLink(
        { ...asAdmin, "Idempotency-Key": "link-create-replay" },
        a.id,
        { toTaskId: hidden.id, kind: "RELATED" },
      ),
      201,
    );
    expect(created.task.id).toBe(hidden.id);

    const replay = await postLink(
      { ...narrow, "Idempotency-Key": "link-create-replay" },
      a.id,
      { toTaskId: hidden.id, kind: "RELATED" },
    );
    // NOTE: The narrower key never had admin scope, so it could never see the private `hidden`
    // task: replaying the creation must not hand back the cached 201, whose `task` field would
    // confirm that task's title, id and project exist to a credential that cannot open it.
    expect(replay.status).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).not.toBe("true");
  });

  test("a POST replay refreshes the embedded task's own fields too, not only its visibility", async () => {
    // NOTE: `authorizeTasks` in the route's `prepare` only refuses a replay whose either side the
    // caller can no longer see AT ALL; it says nothing about a side that is STILL visible but has
    // changed since the original call. Without a `reauthorize` callback rebuilding the embedded
    // `task` from the current viewer, a replay would answer with whatever project the credential
    // that ran the original request saw, moved or not.
    const { asAdmin } = await people();
    const project = await createProject(asAdmin, { title: "P" });
    const [a] = await tasks(asAdmin, project.id, ["A"]);
    const before = await createProject(asAdmin, { title: "Antes" });
    const linked = await createTask(asAdmin, {
      title: "vinculada",
      projectId: before.id,
    });
    const after = await createProject(asAdmin, { title: "Depois" });

    const key = "link-create-replay-embedded-fields";
    const created = await okJson<Link>(
      await postLink({ ...asAdmin, "Idempotency-Key": key }, a.id, {
        toTaskId: linked.id,
        kind: "RELATED",
      }),
      201,
    );
    expect(created.task.projectId).toBe(before.id);

    await okJson(await moveTask(asAdmin, linked.id, after.id));

    const replayResponse = await postLink(
      { ...asAdmin, "Idempotency-Key": key },
      a.id,
      { toTaskId: linked.id, kind: "RELATED" },
    );
    expect(replayResponse.headers.get("idempotent-replayed")).toBe("true");
    const replay = await okJson<Link>(replayResponse, 201);
    expect(replay.task.projectId).toBe(after.id);
  });
});
