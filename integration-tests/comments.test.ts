import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import {
  activitiesOf,
  type Comment,
  changesFor,
  commentList,
  deleteComment,
  patchComment,
  people,
  postProjectComment,
  postTaskComment,
  projectComments,
  reasonsByHandle,
  subscriberList,
  taskComments,
  unsubscribe,
} from "./helpers/collaboration";
import {
  createHuman,
  createKeyByCookie,
  json,
  withBearer,
} from "./helpers/principals";
import {
  adminKeyOf,
  agentWithKey,
  createProject,
  createTask,
  deleteTask,
  okJson,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

describeIntegration("comments through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("criterion 1: a mention resolves a known handle, leaves an unknown one as text, reaches the feed and subscribes the mentioned person", async () => {
    const { gabriel, lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });

    const created = await okJson<Comment>(
      await postTaskComment(asLucas, task.id, {
        body: "@gabriel olha isso, @ninguem",
      }),
      201,
    );
    expect(created.mentionedHandles).toEqual(["gabriel"]);
    expect(created.mentionUserIds).toEqual([gabriel.id.toString()]);
    expect(created.body).toBe("@gabriel olha isso, @ninguem");
    expect(created.entityType).toBe("TASK");
    expect(created.entityId).toBe(task.id);
    expect(created.author).toEqual({
      id: lucas.id.toString(),
      handle: "lucas",
      name: "Lucas",
      kind: "HUMAN",
      avatarUrl: null,
      ownerId: null,
      owner: null,
    });
    expect(created.authorVia).toBe("WEB");
    expect(created.editedAt).toBeNull();

    const row = await prisma.comment.findUniqueOrThrow({
      where: { id: BigInt(created.id) },
    });
    expect(row.mentionUserIds).toEqual([gabriel.id]);
    expect(row.authorId).toBe(lucas.id);

    await ageChanges();
    const feed = (await changesFor(asGabriel)).filter(
      (c) => c.action === "comment.created",
    );
    expect(feed).toHaveLength(1);
    expect(feed[0]?.entityType).toBe("TASK");
    expect(feed[0]?.entityId).toBe(task.id);
    expect(feed[0]?.actor?.handle).toBe("lucas");
    expect(feed[0]?.meta).toMatchObject({
      commentId: created.id,
      mentionedUserIds: [gabriel.id.toString()],
      excerpt: "@gabriel olha isso, @ninguem",
    });

    const subs = await subscriberList(asGabriel, task.id);
    const mentioned = subs.find((s) => s.user.handle === "gabriel");
    expect(mentioned?.reasons).toContain("MENTIONED");
    expect(mentioned?.reason).toBe("MENTIONED");
    expect(await reasonsByHandle(asGabriel, task.id)).toEqual({
      gabriel: ["AUTHOR", "MENTIONED"],
      lucas: ["COMMENTER"],
    });
  });

  test("criterion 2: a mention inside inline code or a fenced block does not count, case does not matter, and a duplicate counts once", async () => {
    const { gabriel, lucas, ana, asGabriel, asAdmin } = await people();
    const bot = await agentWithKey(asAdmin, "ops-bot");
    await prisma.user.update({
      where: { id: ana.id },
      data: { deactivatedAt: new Date() },
    });
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });

    const inline = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, {
        body: "veja `@lucas` e ``@gabriel``",
      }),
      201,
    );
    expect(inline.mentionedHandles).toEqual([]);
    expect(inline.mentionUserIds).toEqual([]);

    const fenced = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, {
        body: "```\n@lucas\n```\n~~~ts\n@gabriel\n~~~\nfora: nada",
      }),
      201,
    );
    expect(fenced.mentionedHandles).toEqual([]);

    const loud = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, {
        body: "@GABRIEL e @Lucas, de novo @lucas, @ops-bot, @ana, lucas@example.com",
      }),
      201,
    );
    expect(loud.mentionedHandles).toEqual(["gabriel", "lucas", "ops-bot"]);
    expect(loud.mentionUserIds).toEqual([
      gabriel.id.toString(),
      lucas.id.toString(),
      bot.id,
    ]);
  });

  test("criterion 3: someone else's PATCH is a 403, the author's stamps editedAt and recomputes mentions, and only a NEW mention subscribes", async () => {
    const { gabriel, lucas, ana, asGabriel, asLucas, asAna } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const comment = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "oi @lucas" }),
      201,
    );
    // NOTE: lucas opts out; an edit that keeps mentioning him must not put him back.
    expect((await unsubscribe(asLucas, task.id)).status).toBe(200);

    const foreign = await patchComment(asLucas, comment.id, { body: "hack" });
    expect(foreign.status).toBe(403);
    const untouched = await prisma.comment.findUniqueOrThrow({
      where: { id: BigInt(comment.id) },
    });
    expect(untouched.body).toBe("oi @lucas");
    expect(untouched.editedAt).toBeNull();

    const edited = await okJson<Comment>(
      await patchComment(asGabriel, comment.id, {
        body: "oi @lucas e @ana",
      }),
    );
    expect(edited.editedAt).not.toBeNull();
    expect(edited.body).toBe("oi @lucas e @ana");
    expect(edited.mentionedHandles).toEqual(["lucas", "ana"]);
    expect(edited.mentionUserIds).toEqual([
      lucas.id.toString(),
      ana.id.toString(),
    ]);
    const row = await prisma.comment.findUniqueOrThrow({
      where: { id: BigInt(comment.id) },
    });
    expect(row.mentionUserIds).toEqual([lucas.id, ana.id]);
    expect(row.editedAt).not.toBeNull();

    expect(await reasonsByHandle(asGabriel, task.id)).toEqual({
      gabriel: ["AUTHOR", "COMMENTER"],
      ana: ["MENTIONED"],
    });

    const updates = await activitiesOf("TASK", task.id, "comment.updated");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.actorId).toBe(gabriel.id);
    expect(updates[0]?.before).toEqual({
      body: "oi @lucas",
      mentionUserIds: [lucas.id.toString()],
    });
    expect(updates[0]?.after).toEqual({
      body: "oi @lucas e @ana",
      mentionUserIds: [lucas.id.toString(), ana.id.toString()],
    });
    expect(updates[0]?.meta).toMatchObject({
      commentId: comment.id,
      mentionedUserIds: [ana.id.toString()],
    });

    // NOTE: resubmitting the same body is not an edit.
    const same = await okJson<Comment>(
      await patchComment(asGabriel, comment.id, {
        body: "oi @lucas e @ana",
      }),
    );
    expect(same.editedAt).toBe(edited.editedAt);
    expect(await activitiesOf("TASK", task.id, "comment.updated")).toHaveLength(
      1,
    );
    // NOTE: ana sees the task (public project) but did not write the comment.
    expect((await patchComment(asAna, comment.id, { body: "x" })).status).toBe(
      403,
    );
    expect((await deleteComment(asAna, comment.id)).status).toBe(403);
  });

  test("criterion 3: DELETE takes the comment out of the list, a later PATCH or DELETE is a 404, and the row keeps deletedAt", async () => {
    const { gabriel, asGabriel, asAna } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const keep = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "fica" }),
      201,
    );
    const gone = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "sai" }),
      201,
    );

    const removed = await deleteComment(asGabriel, gone.id);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ success: true, notifications: [] });

    const list = await commentList(asGabriel, task.id);
    expect(list.data.map((c) => c.id)).toEqual([keep.id]);
    expect(list.total).toBe(1);
    expect((await patchComment(asGabriel, gone.id, { body: "x" })).status).toBe(
      404,
    );
    expect((await deleteComment(asGabriel, gone.id)).status).toBe(404);
    // NOTE: ana sees the task (public project) but never wrote `gone`: a deleted comment answers
    // 404 to her too, the same "comment not found" a probe gets for an id that never existed, not
    // the 403 "you did not write this" a non-author gets for a comment that is still there.
    const neverExisted = await patchComment(asAna, "999999999999999999", {
      body: "x",
    });
    const anaPatch = await patchComment(asAna, gone.id, { body: "x" });
    expect(anaPatch.status).toBe(404);
    expect((await anaPatch.json()).error).toEqual(
      (await neverExisted.json()).error,
    );
    expect((await deleteComment(asAna, gone.id)).status).toBe(404);
    const row = await prisma.comment.findUniqueOrThrow({
      where: { id: BigInt(gone.id) },
    });
    expect(row.deletedAt).not.toBeNull();
    expect(row.body).toBe("sai");

    const deletions = await activitiesOf("TASK", task.id, "comment.deleted");
    expect(deletions).toHaveLength(1);
    expect(deletions[0]?.actorId).toBe(gabriel.id);
    expect(deletions[0]?.meta).toMatchObject({ commentId: gone.id });
    expect((await readTask(asGabriel, task.id)).commentsCount).toBe(1);
  });

  test("an admin session moderates someone else's comment; the same admin's key without the admin scope cannot", async () => {
    const { gabriel, admin, asGabriel, asAdmin } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const first = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "original" }),
      201,
    );
    const second = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "outro" }),
      201,
    );
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin",
          scopes: ["read", "write"],
        })
      ).token,
    );

    expect((await patchComment(narrow, first.id, { body: "x" })).status).toBe(
      403,
    );
    expect((await deleteComment(narrow, first.id)).status).toBe(403);

    const moderated = await okJson<Comment>(
      await patchComment(asAdmin, first.id, { body: "[removido]" }),
    );
    // NOTE: the comment stays the author's; the activity names who changed it.
    expect(moderated.authorId).toBe(gabriel.id.toString());
    const [update] = await activitiesOf("TASK", task.id, "comment.updated");
    expect(update?.actorId).toBe(admin.id);
    expect((await deleteComment(asAdmin, second.id)).status).toBe(200);
    expect(
      (await commentList(asGabriel, task.id)).data.map((c) => c.id),
    ).toEqual([first.id]);
  });

  test("criterion 8: a task in a private project is a 404 for every comment route of an outsider, and its comment activities stay out of their feed", async () => {
    const { lucas, asGabriel, asLucas, asAdmin } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const task = await createTask(asGabriel, {
      title: "sigilo",
      projectId: secret.id,
    });
    const comment = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "segredo @lucas" }),
      201,
    );

    expect((await taskComments(asLucas, task.id)).status).toBe(404);
    expect(
      (await postTaskComment(asLucas, task.id, { body: "oi" })).status,
    ).toBe(404);
    expect(
      (await patchComment(asLucas, comment.id, { body: "x" })).status,
    ).toBe(404);
    expect((await deleteComment(asLucas, comment.id)).status).toBe(404);
    expect((await taskComments(asGabriel, "999999")).status).toBe(404);
    expect((await taskComments(asAdmin, task.id)).status).toBe(200);

    await ageChanges();
    const leaked = (await changesFor(asLucas)).filter(
      (c) =>
        c.action.startsWith("comment.") ||
        c.action.startsWith("subscription.") ||
        (c.entityType === "TASK" && c.entityId === task.id),
    );
    expect(leaked).toEqual([]);
    // NOTE: the mention is a fact of the text and is kept; it is the phase-2 dispatcher, reading
    // visibility at delivery time, that decides whether lucas hears about it.
    expect(comment.mentionUserIds).toEqual([lucas.id.toString()]);
  });

  test("criterion 8: project comments follow the same rules: list and post on a visible project, 404 on an invisible one", async () => {
    const { gabriel, lucas, asGabriel, asLucas, asAdmin } = await people();
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });

    const posted = await okJson<Comment>(
      await postProjectComment(asLucas, open.id, { body: "oi @gabriel" }),
      201,
    );
    expect(posted.entityType).toBe("PROJECT");
    expect(posted.entityId).toBe(open.id);
    expect(posted.mentionedHandles).toEqual(["gabriel"]);
    const list = await okJson<{ data: Comment[]; total: number }>(
      await projectComments(asGabriel, open.id),
    );
    expect(list.data.map((c) => c.id)).toEqual([posted.id]);

    expect((await projectComments(asLucas, secret.id)).status).toBe(404);
    expect(
      (await postProjectComment(asLucas, secret.id, { body: "x" })).status,
    ).toBe(404);
    const hidden = await okJson<Comment>(
      await postProjectComment(asGabriel, secret.id, { body: "interno" }),
      201,
    );
    expect((await patchComment(asLucas, hidden.id, { body: "x" })).status).toBe(
      404,
    );
    expect((await projectComments(asAdmin, secret.id)).status).toBe(200);

    const created = await activitiesOf("PROJECT", open.id, "comment.created");
    expect(created).toHaveLength(1);
    expect(created[0]?.meta).toMatchObject({
      mentionedUserIds: [gabriel.id.toString()],
    });
    // NOTE: the project thread has followers of its own, which is what the dispatcher reads.
    const followers = await prisma.entitySubscription.findMany({
      where: { entityType: "PROJECT", entityId: BigInt(open.id) },
      orderBy: { userId: "asc" },
    });
    expect(followers.map((f) => [f.userId, f.reasons])).toEqual([
      [gabriel.id, ["MENTIONED"]],
      [lucas.id, ["COMMENTER"]],
    ]);
    // NOTE: a task comment and a project comment on the same numeric id never mix.
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: open.id,
    });
    expect((await commentList(asGabriel, task.id)).total).toBe(0);
  });

  test("the list is in ascending order, paginated, without deleted comments, and a deleted task takes its comments with it", async () => {
    const { asGabriel, asAna } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const c = await okJson<Comment>(
        await postTaskComment(asGabriel, task.id, { body: `c${n}` }),
        201,
      );
      ids.push(c.id);
    }
    expect((await deleteComment(asGabriel, ids[1] as string)).status).toBe(200);

    const page = await commentList(asGabriel, task.id, "?limit=2&offset=1");
    expect(page).toMatchObject({ total: 3, limit: 2, offset: 1 });
    expect(page.data.map((c) => c.body)).toEqual(["c3", "c4"]);
    expect(
      (await commentList(asGabriel, task.id)).data.map((c) => c.body),
    ).toEqual(["c1", "c3", "c4"]);
    expect((await readTask(asGabriel, task.id)).commentsCount).toBe(3);
    expect((await taskComments(asGabriel, task.id, "?limit=1.5")).status).toBe(
      422,
    );

    expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
    expect((await taskComments(asGabriel, task.id)).status).toBe(404);
    expect(
      (await patchComment(asGabriel, ids[0] as string, { body: "x" })).status,
    ).toBe(404);
    // NOTE: ana never wrote ids[0] either; a task in the trash is invisible to her regardless, and
    // that has to answer the same 404 an author's own follow-up gets, not the 403 a non-author
    // reaches for a comment whose task privacy alone (ignoring deletion) does not hide.
    expect(
      (await patchComment(asAna, ids[0] as string, { body: "x" })).status,
    ).toBe(404);
  });

  test("the excerpt in the feed is the first 200 characters of the body, never half an emoji", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const body = `${"🙂".repeat(150)}${"x".repeat(100)}`;
    const comment = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body }),
      201,
    );
    expect(comment.body).toBe(body);
    const [created] = await activitiesOf("TASK", task.id, "comment.created");
    const excerpt = (created?.meta as { excerpt?: string } | undefined)
      ?.excerpt as string;
    expect(Array.from(excerpt)).toHaveLength(200);
    expect(excerpt).toBe(`${"🙂".repeat(150)}${"x".repeat(50)}`);
  });

  test("a blank body is a 422 and writes nothing; an agent comments with authorVia API_KEY", async () => {
    const { asGabriel, asAdmin } = await people();
    const bot = await agentWithKey(asAdmin, "ops-bot");
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    expect(
      (await postTaskComment(asGabriel, task.id, { body: "   \n " })).status,
    ).toBe(422);
    expect(
      (await postTaskComment(asGabriel, task.id, { body: "" })).status,
    ).toBe(422);
    expect(await prisma.comment.count()).toBe(0);

    const byBot = await okJson<Comment>(
      await postTaskComment(bot.headers, task.id, { body: "feito" }),
      201,
    );
    expect(byBot.authorVia).toBe("API_KEY");
    expect(byBot.author.kind).toBe("AGENT");
    const c = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "ok" }),
      201,
    );
    expect((await patchComment(asGabriel, c.id, { body: "  " })).status).toBe(
      422,
    );
  });

  test("the same Idempotency-Key posts one comment, and a replay is reauthorized for the credential asking now", async () => {
    const { asGabriel, asAdmin } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const headers = { ...asGabriel, "Idempotency-Key": "comment-1" };
    const first = await postTaskComment(headers, task.id, { body: "uma vez" });
    expect(first.status).toBe(201);
    const again = await postTaskComment(headers, task.id, { body: "uma vez" });
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await prisma.comment.count()).toBe(1);

    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });
    const own = await okJson<Comment>(
      await postTaskComment(asGabriel, hidden.id, { body: "do gabriel" }),
      201,
    );
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin",
          scopes: ["read", "write"],
        })
      ).token,
    );
    // NOTE: recorded by the admin's key that holds `admin`, replayed by a narrower key of the SAME
    // agent, so the ledger's `principalUserId` matches (a person's session and their agent are two
    // principals since fazer-ai/projects#80).
    const full = await adminKeyOf(asAdmin);
    const cases: Array<[string, string, unknown]> = [
      [`/api/v1/tasks/${hidden.id}/comments`, "POST", { body: "admin" }],
      [`/api/v1/comments/${own.id}`, "PATCH", { body: "moderado" }],
    ];
    for (const [index, [path, method, body]] of cases.entries()) {
      const key = `comment-replay-${index}`;
      const recorded = await json(path, method, body, {
        ...full,
        "Idempotency-Key": key,
      });
      expect(recorded.status).toBeLessThan(300);
      const replay = await json(path, method, body, {
        ...narrow,
        "Idempotency-Key": key,
      });
      expect(replay.status).toBe(404);
      expect(replay.headers.get("idempotent-replayed")).not.toBe("true");
    }
  });

  test("a replay by the comment's OWN author still reauthorizes privacy, when that author's narrower key no longer sees the entity", async () => {
    // NOTE: the two cases above replay to a credential that never authored the comment, so
    // `mayChange` alone already sends them down the deletion/visibility branch. Here the replaying
    // key belongs to the SAME principal that wrote the comment (the admin's agent, through its key
    // that holds `admin`, editing its own comment on a project only the admin scope can see), so
    // `mayChange` is true either way and the only thing standing between the cached body and a
    // narrower key of that same agent is the privacy check on the OTHER branch of
    // `authorizeComment`.
    const { asGabriel, asAdmin } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });
    const full = await adminKeyOf(asAdmin);
    const byAdmin = await okJson<Comment>(
      await postTaskComment(full, hidden.id, { body: "admin comenta" }),
      201,
    );
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin-2",
          scopes: ["read", "write"],
        })
      ).token,
    );

    const key = "own-comment-replay";
    const recorded = await patchComment(
      { ...full, "Idempotency-Key": key },
      byAdmin.id,
      { body: "editado pelo admin" },
    );
    expect(recorded.status).toBe(200);
    const replay = await patchComment(
      { ...narrow, "Idempotency-Key": key },
      byAdmin.id,
      { body: "editado pelo admin" },
    );
    expect(replay.status).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).not.toBe("true");
  });

  test("a comment's subscription activities write in ONE createMany call, never recordActivity per person", async () => {
    // NOTE: called on the SERVICE directly, over a real transaction whose `tx.activity` is wrapped
    // to record how it was invoked: the rows a loop of `recordActivity` produces are identical to a
    // `recordActivities` batch, so only the call SHAPE tells a regression apart from the fix (same
    // pattern as the `updateProject` test in integration-tests/projects.test.ts). A comment
    // mentioning several people grants COMMENTER (the author) and MENTIONED (each of them): a loop
    // would hold the first subscription.added row's commit hostage to the rest, long enough to
    // cross `CHANGES_VISIBILITY_DELAY_MS` on a comment mentioning a few hundred people (docs/api.md).
    const comments = await import(
      "@/api/features/tasks/comments/comments.service"
    );
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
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

    const calls: Array<{ method: string; rows: number }> = [];
    await prisma.$transaction(async (tx) => {
      const spiedActivity = new Proxy(tx.activity, {
        get(target, prop) {
          const fn = Reflect.get(target, prop);
          if (prop === "create") {
            return async (...args: unknown[]) => {
              calls.push({ method: "create", rows: 1 });
              // biome-ignore lint/suspicious/noExplicitAny: spying on the real Prisma delegate.
              return (fn as any).apply(target, args);
            };
          }
          if (prop === "createMany") {
            return async (...args: unknown[]) => {
              const data = (args[0] as { data: unknown[] }).data;
              calls.push({ method: "createMany", rows: data.length });
              // biome-ignore lint/suspicious/noExplicitAny: spying on the real Prisma delegate.
              return (fn as any).apply(target, args);
            };
          }
          return fn;
        },
      });
      const spiedTx = new Proxy(tx, {
        get(target, prop) {
          if (prop === "activity") return spiedActivity;
          return Reflect.get(target, prop);
        },
      });

      await comments.createComment(
        { type: "TASK", id: BigInt(task.id) },
        "oi @lucas e @ana",
        actor,
        spiedTx as never,
      );
    });

    // NOTE: gabriel (COMMENTER) + lucas and ana (MENTIONED) is 3 subscription.added rows, plus the
    // comment.created row itself: a `recordActivity` loop for the subscriptions would show up here
    // as extra `create` calls interleaved with the batch, which is exactly the regression this
    // pins.
    expect(calls).toEqual([
      { method: "create", rows: 1 },
      { method: "createMany", rows: 3 },
    ]);
  });

  test("the services' own visibility checks refuse a hidden task, project or comment, independent of the route's reauthorization", async () => {
    // NOTE: called on the SERVICES directly, bypassing the routes' `prepare`, which otherwise
    // refuses the same ids first and would hide a removed check here. The check inside the
    // transaction is the one that holds when a project turns private between the two.
    const comments = await import(
      "@/api/features/tasks/comments/comments.service"
    );
    const links = await import("@/api/features/tasks/links/links.service");
    const subscriptions = await import(
      "@/api/features/tasks/subscriptions/subscriptions.service"
    );
    const tasks = await import("@/api/features/tasks/tasks/tasks.service");
    const { gabriel, asGabriel, asLucas } = await people();
    const secret = await createProject(asLucas, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asLucas, {
      title: "dele",
      projectId: secret.id,
    });
    const theirs = await okJson<Comment>(
      await postTaskComment(asLucas, hidden.id, { body: "privado" }),
      201,
    );
    const onProject = await okJson<Comment>(
      await postProjectComment(asLucas, secret.id, { body: "privado" }),
      201,
    );
    const open = await createProject(asGabriel, { title: "Aberto" });
    const own = await createTask(asGabriel, {
      title: "minha",
      projectId: open.id,
    });
    // NOTE: lucas sees both ends of this link; gabriel sees only his own task.
    const hiddenLink = await okJson<{ id: string }>(
      await json(
        `/api/v1/tasks/${hidden.id}/links`,
        "POST",
        { toTaskId: own.id, kind: "BLOCKS" },
        asLucas,
      ),
      201,
    );
    // NOTE: a second task gabriel can see, linked to `own` with BOTH ends visible to him, plus a
    // third (`bystander`) that is neither end: this is what proves `deleteTaskLink`'s OWN
    // id-mismatch check on its own, independent both of the route's reauthorization above it and of
    // the "other end visible" check right after it (a link with a hidden end would 404 either way).
    const other = await createTask(asGabriel, {
      title: "outra",
      projectId: open.id,
    });
    const visibleLink = await okJson<{ id: string }>(
      await json(
        `/api/v1/tasks/${own.id}/links`,
        "POST",
        { toTaskId: other.id, kind: "BLOCKS" },
        asGabriel,
      ),
      201,
    );
    const bystander = await createTask(asGabriel, {
      title: "terceira",
      projectId: open.id,
    });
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
    const hiddenId = BigInt(hidden.id);
    const inTx = <T>(fn: (tx: never) => Promise<T>) =>
      prisma.$transaction((tx) => fn(tx as never));
    const refusals: Array<[string, () => Promise<unknown>, unknown]> = [
      [
        "comment on task",
        () =>
          inTx((tx) =>
            comments.createComment(
              { type: "TASK", id: hiddenId },
              "oi",
              actor,
              tx,
            ),
          ),
        tasks.TaskNotFoundError,
      ],
      [
        "comment on project",
        () =>
          inTx((tx) =>
            comments.createComment(
              { type: "PROJECT", id: BigInt(secret.id) },
              "oi",
              actor,
              tx,
            ),
          ),
        tasks.TaskNotFoundError,
      ],
      [
        "edit on hidden task",
        () =>
          inTx((tx) =>
            comments.updateComment(BigInt(theirs.id), "x", actor, tx),
          ),
        comments.CommentNotFoundError,
      ],
      [
        "delete on hidden project",
        () =>
          inTx((tx) => comments.deleteComment(BigInt(onProject.id), actor, tx)),
        comments.CommentNotFoundError,
      ],
      [
        "link to hidden",
        () =>
          inTx((tx) =>
            links.createTaskLink(
              BigInt(own.id),
              { toTaskId: hiddenId, kind: "BLOCKS" },
              actor,
              tx,
            ),
          ),
        tasks.TaskNotFoundError,
      ],
      [
        "unlink a hidden end",
        () =>
          inTx((tx) =>
            links.deleteTaskLink(
              BigInt(own.id),
              BigInt(hiddenLink.id),
              actor,
              tx,
            ),
          ),
        links.LinkNotFoundError,
      ],
      [
        "unlink from a task that is neither end",
        () =>
          inTx((tx) =>
            links.deleteTaskLink(
              BigInt(bystander.id),
              BigInt(visibleLink.id),
              actor,
              tx,
            ),
          ),
        links.LinkNotFoundError,
      ],
      [
        "subscribe to hidden",
        () => inTx((tx) => subscriptions.subscribeToTask(hiddenId, actor, tx)),
        tasks.TaskNotFoundError,
      ],
      [
        "unsubscribe from hidden",
        () =>
          inTx((tx) => subscriptions.unsubscribeFromTask(hiddenId, actor, tx)),
        tasks.TaskNotFoundError,
      ],
    ];
    for (const [name, call, expected] of refusals) {
      const error = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect([name, error instanceof (expected as typeof Error)]).toEqual([
        name,
        true,
      ]);
    }
    expect(await prisma.entityLink.count()).toBe(2);
    expect(
      await prisma.comment.count({ where: { authorId: gabriel.id } }),
    ).toBe(0);
  });

  test("a read-only key lists comments but cannot post", async () => {
    const { asGabriel } = await people();
    const reader = await createHuman({
      email: "reader@example.com",
      handle: "reader",
    });
    const { sessionCookieFor, withCookie } = await import(
      "./helpers/principals"
    );
    const readerCookie = withCookie(await sessionCookieFor(reader));
    const readOnly = withBearer(
      (
        await createKeyByCookie(readerCookie.Cookie as string, {
          name: "ro",
          scopes: ["read"],
        })
      ).token,
    );
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    expect((await taskComments(readOnly, task.id)).status).toBe(200);
    expect(
      (await postTaskComment(readOnly, task.id, { body: "x" })).status,
    ).toBe(403);
  });
});
