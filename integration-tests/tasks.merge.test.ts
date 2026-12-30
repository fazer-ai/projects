import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { retractCommentNotifications } from "@/api/features/notifications/comment-retraction";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import {
  type Comment,
  changesFor,
  commentList,
  holdTransaction,
  people,
  postLink,
  postTaskComment,
  reactTo,
  subscribe,
  unsubscribe,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createKeyByCookie,
  json,
  sessionCookieFor,
} from "./helpers/principals";
import { dispatch, requestReview } from "./helpers/reviews";
import {
  completeTask,
  createLabel,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  listStatuses,
  moveTask,
  okJson,
  patchTask,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  TASKS,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1241 (docs/collaboration.md "Merging tasks"). A duplicate task merged into
// another: what moves, what ends, what the merged task still answers, the refusals, the undo, and
// MCP and the export carrying the same.

type Merged = Task & {
  mergedInto: { id: string; title: string } | null;
  merged: boolean;
};

interface MergeAnswer {
  task: Merged;
  moved: {
    comments: { count: number; ids: string[] };
    attachments: { count: number };
    subtasks: { count: number; ids: string[] };
    linksRepointed: {
      count: number;
      items: Array<{ kind: string; taskId: string }>;
    };
    linksDropped: {
      count: number;
      items: Array<{ kind: string; taskId: string }>;
    };
    assigneesAdded: string[];
    labelsAdded: string[];
    subscribersAdded: number;
    fieldsFilled: string[];
    description: boolean;
  };
  ends: {
    review: { id: string } | null;
    recurrence: { rrule: string } | null;
    relativeReminders: number;
  };
}

type MergedComment = Comment & {
  parentId: string | null;
  mergedFrom: { id: string } | null;
};

const merge = (headers: Headers, id: string, body: Record<string, unknown>) =>
  json(`${TASKS}/${id}/merge`, "POST", body, headers);
const unmerge = (headers: Headers, id: string) =>
  json(`${TASKS}/${id}/unmerge`, "POST", {}, headers);

// NOTE: fazer-ai/projects#1314. Confirms the audience the dry run names, as a caller that showed its
// warning does: the tests that call it are about what a merge does, not about that confirmation.
async function audienceKeyOf(headers: Headers, id: string, intoId: string) {
  return (
    await okJson<{ audienceKey: string | null }>(
      await merge(headers, id, { intoId, dryRun: true }),
    )
  ).audienceKey;
}

async function mergeOk(headers: Headers, id: string, intoId: string) {
  const key = await audienceKeyOf(headers, id, intoId);
  return okJson<MergeAnswer>(
    await merge(headers, id, {
      intoId,
      ...(key === null ? {} : { confirmAudience: key }),
    }),
  );
}

async function refusal(res: Response, status: number) {
  const body = (await res.json()) as { error: string; code?: string };
  expect(`${res.status} ${body.code ?? ""}`).toBe(
    `${status} ${body.code ?? ""}`,
  );
  return body;
}

const dbId = async (number: string) =>
  (
    await prisma.task.findFirstOrThrow({
      where: { orgId: 1n, number: BigInt(number) },
      select: { id: true },
    })
  ).id;

async function linksOf(number: string) {
  const id = await dbId(number);
  return prisma.entityLink.findMany({
    where: { OR: [{ fromId: id }, { toId: id }] },
    orderBy: { id: "asc" },
  });
}

async function scene() {
  const who = await people();
  const project = await createProject(who.asGabriel, { title: "Time" });
  const task = (title: string, body: Record<string, unknown> = {}) =>
    createTask(who.asGabriel, { title, projectId: project.id, ...body });
  return { ...who, project, task };
}

async function rowCounts() {
  const out: Record<string, number> = {};
  for (const table of [
    "comments",
    "entity_links",
    "task_assignees",
    "task_labels",
    "entity_subscriptions",
    "reminders",
    "task_recurrences",
    "attachments",
    "activities",
  ]) {
    const [row] = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT count(*) AS n FROM "${table}"`,
    );
    out[table] = Number(row?.n ?? 0);
  }
  const tasks = await prisma.task.findMany({
    select: { id: true, mergedIntoId: true, description: true, priority: true },
    orderBy: { id: "asc" },
  });
  return { out, tasks };
}

describeIntegration("task merge (#1241)", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("the target keeps its title, status and filled fields, takes the empty ones from the source, and gets the source's description under a heading (bug: a merge overwriting the target or losing the source's text)", async () => {
    const s = await scene();
    const doing = (await listStatuses(s.asGabriel)).find(
      (x) => x.category === "IN_PROGRESS",
    );
    if (!doing) throw new Error("no IN_PROGRESS status");
    const source = await s.task("Login quebra no Safari", {
      description: "Passos:\n\n- [ ] abrir no Safari\n- [x] logar",
      priority: 3,
      dueAt: "2099-03-10",
    });
    const target = await s.task("Login falha no Safari", {
      description: "Relato original",
      statusId: doing.id,
    });

    const answer = await mergeOk(s.asGabriel, source.id, target.id);
    expect(answer.task).toMatchObject({
      id: target.id,
      title: "Login falha no Safari",
      statusId: doing.id,
      priority: 3,
      allDay: true,
      mergedInto: null,
      merged: false,
    });
    expect(answer.task.dueAt?.slice(0, 10)).toBe("2099-03-10");
    expect(answer.task.description).toBe(
      `Relato original\n\n## Merged from #${source.id}\n\nPassos:\n\n- [ ] abrir no Safari\n- [x] logar`,
    );
    expect(answer.task.descriptionText).toContain("abrir no Safari");
    expect(answer.moved.fieldsFilled).toEqual([
      "priority",
      "startAt",
      "dueAt",
      "allDay",
      "timezone",
    ]);

    // NOTE: a target with a value keeps it, and priority 0 counts as empty only on the target.
    const s2 = await s.task("Com prioridade", {
      priority: 1,
      dueAt: "2099-01-01",
    });
    const t2 = await s.task("Sem nada", { priority: 5, startAt: "2099-02-01" });
    const second = await mergeOk(s.asGabriel, s2.id, t2.id);
    expect(second.task.priority).toBe(5);
    expect(second.task.dueAt).toBeNull();
    expect(second.task.startAt?.slice(0, 10)).toBe("2099-02-01");
    expect(second.moved.fieldsFilled).toEqual([]);
    expect(second.task.description).toBeNull();

    // NOTE: the heading follows the caller's language.
    const s3 = await s.task("PT", { description: "texto" });
    const t3 = await s.task("Alvo PT");
    const pt = await okJson<MergeAnswer>(
      await merge({ ...s.asGabriel, "accept-language": "pt-BR" }, s3.id, {
        intoId: t3.id,
      }),
    );
    expect(pt.task.description).toBe(`## Mesclada de #${s3.id}\n\ntexto`);
  });

  // NOTE: fazer-ai/projects#1375. An agent's client names no language, so what it writes into the task
  // is in the one its owner uses the app in; a person's screen keeps naming its own.
  test("an agent writes the heading in its owner's language, with and without the number, and a person in the request's (bug: English in the tasks of a team that works in Portuguese)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const mergeByAgent = async (sourceId: string, intoId: string) => {
      const { audienceKey } = await toolData<{ audienceKey: string | null }>(
        token,
        "task_merge",
        { taskId: sourceId, intoId, dryRun: true },
      );
      await toolData(token, "task_merge", {
        taskId: sourceId,
        intoId,
        ...(audienceKey === null ? {} : { confirmAudience: audienceKey }),
      });
      return (await readTask(s.asGabriel, intoId)).description;
    };
    const pair = async () =>
      [
        await s.task("Fonte", { description: "texto" }),
        await s.task("Alvo"),
      ] as const;
    const localeSeen = async (headers: Headers) =>
      (
        await okJson<{ locale: string | null }>(
          await api("/api/v1/me", { headers }),
        )
      ).locale;
    const asAgent = { authorization: `Bearer ${token}` };

    // NOTE: with none saved, what the request says, as before.
    expect(await localeSeen(s.asGabriel)).toBeNull();
    expect(await localeSeen(asAgent)).toBeNull();
    const [unset, unsetInto] = await pair();
    expect(await mergeByAgent(unset.id, unsetInto.id)).toBe(
      `## Merged from #${unset.id}\n\ntexto`,
    );

    await okJson(
      await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { locale: "pt-BR" },
        s.asGabriel,
      ),
    );
    expect(await localeSeen(s.asGabriel)).toBe("pt-BR");
    expect(await localeSeen(asAgent)).toBe("pt-BR");
    expect(await localeSeen(s.asLucas)).toBeNull();
    const [numbered, numberedInto] = await pair();
    expect(await mergeByAgent(numbered.id, numberedInto.id)).toBe(
      `## Mesclada de #${numbered.id}\n\ntexto`,
    );
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(s.asGabriel, {
      title: "Privada",
      projectId: secret.id,
      description: "texto",
    });
    const open = await s.task("Pública");
    const heading = await mergeByAgent(hidden.id, open.id);
    expect(heading).toStartWith("## Mesclada de ");
    expect(heading).not.toContain(hidden.id);

    const [byPerson, byPersonInto] = await pair();
    const inEnglish = await mergeOk(
      { ...s.asGabriel, "accept-language": "en" },
      byPerson.id,
      byPersonInto.id,
    );
    expect(inEnglish.task.description).toBe(
      `## Merged from #${byPerson.id}\n\ntexto`,
    );

    await okJson(
      await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { locale: "en" },
        s.asGabriel,
      ),
    );
    const [english, englishInto] = await pair();
    const res = await merge(
      { ...asAgent, "accept-language": "pt-BR" },
      english.id,
      { intoId: englishInto.id },
    );
    expect((await okJson<MergeAnswer>(res)).task.description).toBe(
      `## Merged from #${english.id}\n\ntexto`,
    );
  });

  test("comments move in date order with their replies, each marked with the task it came from (bug: replies left behind, order lost, or no trace of where a comment was written)", async () => {
    const s = await scene();
    const source = await s.task("Fonte");
    const target = await s.task("Alvo");
    const early = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, target.id, { body: "no alvo antes" }),
      201,
    );
    const root = await okJson<{ id: string }>(
      await postTaskComment(s.asLucas, source.id, { body: "na fonte" }),
      201,
    );
    const reply = await okJson<{ id: string }>(
      await json(
        `/api/v1/comments/${root.id}/replies`,
        "POST",
        { body: "resposta" },
        s.asGabriel,
      ),
      201,
    );
    const late = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, target.id, { body: "no alvo depois" }),
      201,
    );
    // NOTE: the source's comment was written before the target's first one.
    await prisma.comment.update({
      where: { id: BigInt(root.id) },
      data: { createdAt: new Date("2020-01-01T00:00:00Z") },
    });
    await prisma.comment.update({
      where: { id: BigInt(reply.id) },
      data: { createdAt: new Date("2020-01-02T00:00:00Z") },
    });

    const answer = await mergeOk(s.asGabriel, source.id, target.id);
    expect(answer.moved.comments).toEqual({
      count: 2,
      ids: [root.id, reply.id],
    });

    const page = await commentList(s.asGabriel, target.id);
    const roots = page.data as unknown as Array<
      MergedComment & { replies: MergedComment[] }
    >;
    expect(roots.map((c) => c.id)).toEqual([root.id, early.id, late.id]);
    expect(roots[0]?.mergedFrom).toEqual({ id: source.id });
    expect(roots[0]?.entityId).toBe(target.id);
    expect(roots[0]?.replies.map((r) => [r.id, r.mergedFrom])).toEqual([
      [reply.id, { id: source.id }],
    ]);
    expect(roots[1]?.mergedFrom).toBeNull();
    expect((await readTask(s.asGabriel, target.id)).commentsCount).toBe(4);
  });

  test("assignees, labels and followers are a union without duplicates, and every follower of the source hears it once, the one who merged excepted (bug: duplicate rows, or a follower of both tasks never told)", async () => {
    const s = await scene();
    const label = await createLabel(s.asGabriel, { title: "bug" });
    const other = await createLabel(s.asGabriel, { title: "safari" });
    const source = await s.task("Fonte", {
      assigneeIds: [s.lucas.id.toString(), s.ana.id.toString()],
      labelIds: [label.id, other.id],
    });
    const target = await s.task("Alvo", {
      assigneeIds: [s.ana.id.toString()],
      labelIds: [label.id],
    });
    expect((await subscribe(s.asLucas, source.id)).status).toBeLessThan(300);
    await dispatch();
    const before = await prisma.notification.count({
      where: { kind: "merged" as never },
    });
    expect(before).toBe(0);

    const answer = await mergeOk(s.asGabriel, source.id, target.id);
    expect(answer.task.assignees.map((a) => a.handle).sort()).toEqual([
      "ana",
      "lucas",
    ]);
    expect(answer.task.labels.map((l) => l.title).sort()).toEqual([
      "bug",
      "safari",
    ]);
    expect(answer.moved.assigneesAdded).toEqual([s.lucas.id.toString()]);
    expect(answer.moved.labelsAdded).toEqual([other.id]);
    const targetId = await dbId(target.id);
    expect(
      await prisma.taskAssignee.count({ where: { taskId: targetId } }),
    ).toBe(2);
    const followers = await prisma.entitySubscription.findMany({
      where: { entityType: "TASK", entityId: targetId },
      select: { userId: true },
    });
    expect(new Set(followers.map((f) => f.userId)).size).toBe(followers.length);
    expect(followers.map((f) => f.userId)).toContain(s.lucas.id);

    await dispatch();
    await dispatch();
    const told = await prisma.notification.findMany({
      where: { kind: "merged" as never, channel: "WEB" },
      select: { userId: true, entityId: true, payload: true },
    });
    // NOTE: Ana followed both tasks (an assignee of each) and is told too, Gabriel merged and is not.
    expect(told.map((n) => n.userId).sort()).toEqual(
      [s.ana.id, s.lucas.id].sort(),
    );
    for (const n of told) {
      expect(n.entityId).toBe(targetId);
      expect(n.payload).toMatchObject({ mergedFrom: { id: source.id } });
    }
    const inbox = await okJson<{
      data: Array<{
        kind: string;
        entityId: string;
        mergedFrom: { id: string } | null;
      }>;
    }>(await api("/api/v1/notifications", { headers: s.asLucas }));
    expect(
      inbox.data
        .filter((n) => n.kind === "merged")
        .map((n) => [n.entityId, n.mergedFrom]),
    ).toEqual([[target.id, { id: source.id }]]);
  });

  test("links are re-pointed to the target, a link between the two and a duplicate are dropped (bug: a dangling link to the redirect, or the same link twice)", async () => {
    const s = await scene();
    const source = await s.task("Fonte");
    const target = await s.task("Alvo");
    const x = await s.task("X");
    const y = await s.task("Y");
    await okJson(
      await postLink(s.asGabriel, source.id, {
        toTaskId: target.id,
        kind: "RELATED",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, source.id, {
        toTaskId: x.id,
        kind: "BLOCKS",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, target.id, {
        toTaskId: x.id,
        kind: "BLOCKS",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, y.id, {
        toTaskId: source.id,
        kind: "RELATED",
      }),
      201,
    );

    const answer = await mergeOk(s.asGabriel, source.id, target.id);
    expect(answer.moved.linksRepointed.items).toEqual([
      { kind: "RELATED", taskId: y.id },
    ]);
    expect(
      answer.moved.linksDropped.items.sort((a, b) =>
        a.taskId.localeCompare(b.taskId),
      ),
    ).toEqual(
      [
        { kind: "RELATED", taskId: target.id },
        { kind: "BLOCKS", taskId: x.id },
      ].sort((a, b) => a.taskId.localeCompare(b.taskId)),
    );
    expect(await linksOf(source.id)).toEqual([]);
    const onTarget = await linksOf(target.id);
    expect(onTarget.map((l) => `${l.kind}`).sort()).toEqual([
      "BLOCKS",
      "RELATED",
    ]);
    const detail = await readTask(s.asGabriel, target.id);
    expect(detail.links.map((l) => [l.kind, l.task.id]).sort()).toEqual(
      [
        ["BLOCKS", x.id],
        ["RELATED", y.id],
      ].sort(),
    );
  });

  test("subtasks follow the source, the target's parent wins over the source's, and a target with none inherits it (bug: orphaned subtasks or a task with two parents)", async () => {
    const s = await scene();
    const p1 = await s.task("Pai da fonte");
    const p2 = await s.task("Pai do alvo");
    const source = await s.task("Fonte");
    const target = await s.task("Alvo");
    const child = await s.task("Filha");
    await okJson(
      await postLink(s.asGabriel, source.id, {
        toTaskId: p1.id,
        kind: "SUBTASK_OF",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, target.id, {
        toTaskId: p2.id,
        kind: "SUBTASK_OF",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, child.id, {
        toTaskId: source.id,
        kind: "SUBTASK_OF",
      }),
      201,
    );

    const answer = await mergeOk(s.asGabriel, source.id, target.id);
    expect(answer.moved.subtasks).toEqual({ count: 1, ids: [child.id] });
    const parents = (await linksOf(target.id)).filter(
      (l) => l.kind === "SUBTASK_OF",
    );
    const targetId = await dbId(target.id);
    expect(
      parents.filter((l) => l.fromId === targetId).map((l) => l.toId),
    ).toEqual([await dbId(p2.id)]);
    expect(
      parents.filter((l) => l.toId === targetId).map((l) => l.fromId),
    ).toEqual([await dbId(child.id)]);

    // NOTE: a target with no parent takes the source's.
    const p3 = await s.task("Pai 3");
    const s2 = await s.task("Fonte 2");
    const t2 = await s.task("Alvo 2");
    await okJson(
      await postLink(s.asGabriel, s2.id, {
        toTaskId: p3.id,
        kind: "SUBTASK_OF",
      }),
      201,
    );
    await mergeOk(s.asGabriel, s2.id, t2.id);
    const t2Id = await dbId(t2.id);
    expect(
      (await linksOf(t2.id))
        .filter((l) => l.kind === "SUBTASK_OF" && l.fromId === t2Id)
        .map((l) => l.toId),
    ).toEqual([await dbId(p3.id)]);
  });

  test("a merge that would make the target its own ancestor is refused with 409 cycle and writes nothing (bug: a cycle in the subtask tree)", async () => {
    const s = await scene();
    const source = await s.task("Fonte");
    const middle = await s.task("Meio");
    const target = await s.task("Alvo");
    // NOTE: target under middle under source: the target would become its own grandparent.
    await okJson(
      await postLink(s.asGabriel, middle.id, {
        toTaskId: source.id,
        kind: "SUBTASK_OF",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, target.id, {
        toTaskId: middle.id,
        kind: "SUBTASK_OF",
      }),
      201,
    );
    const before = await rowCounts();
    const body = await refusal(
      await merge(s.asGabriel, source.id, { intoId: target.id }),
      409,
    );
    expect(body.code).toBe("cycle");
    expect(await rowCounts()).toEqual(before);
    const preview = await okJson<{ refusal: string | null }>(
      await merge(s.asGabriel, source.id, { intoId: target.id, dryRun: true }),
    );
    expect(preview.refusal).toBe("cycle");

    // NOTE: the source's parent under the target, which the target would inherit: C's parent D sits
    // under B, so B taking D as its parent closes B, D, B.
    const b = await s.task("B");
    const c = await s.task("C");
    const d = await s.task("D");
    await okJson(
      await postLink(s.asGabriel, c.id, { toTaskId: d.id, kind: "SUBTASK_OF" }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, d.id, { toTaskId: b.id, kind: "SUBTASK_OF" }),
      201,
    );
    const cycle = await refusal(
      await merge(s.asGabriel, c.id, { intoId: b.id }),
      409,
    );
    expect(cycle.code).toBe("cycle");
  });

  test("the pending review is ended, the recurrence and the relative reminders are removed, an absolute reminder moves (bug: a review or a rule left alive on a redirect)", async () => {
    const s = await scene();
    const source = await s.task("Fonte", { dueAt: "2099-01-10" });
    const target = await s.task("Alvo");
    await okJson(
      await json(
        `${TASKS}/${source.id}/recurrence`,
        "PUT",
        { spec: "weekly" },
        s.asGabriel,
      ),
    );
    const relative = await okJson<{ id: string }>(
      await json(
        `${TASKS}/${source.id}/reminders`,
        "POST",
        { relativeTo: "DUE", relativeSeconds: -3600 },
        s.asGabriel,
      ),
      201,
    );
    const absolute = await okJson<{ id: string }>(
      await json(
        `${TASKS}/${source.id}/reminders`,
        "POST",
        { remindAt: "2099-01-05T12:00:00Z" },
        s.asGabriel,
      ),
      201,
    );
    // NOTE: the same person reminded at the same instant on both tasks is one reminder after the merge.
    await okJson(
      await json(
        `${TASKS}/${target.id}/reminders`,
        "POST",
        { remindAt: "2099-01-06T12:00:00Z" },
        s.asGabriel,
      ),
      201,
    );
    const twin = await okJson<{ id: string }>(
      await json(
        `${TASKS}/${source.id}/reminders`,
        "POST",
        { remindAt: "2099-01-06T12:00:00Z" },
        s.asGabriel,
      ),
      201,
    );
    await okJson(
      await requestReview(s.asGabriel, source.id, {
        approverId: s.lucas.id.toString(),
      }),
      201,
    );

    const preview = await okJson<{ ends: MergeAnswer["ends"] }>(
      await merge(s.asGabriel, source.id, { intoId: target.id, dryRun: true }),
    );
    expect(preview.ends.review).not.toBeNull();
    expect(preview.ends.recurrence?.rrule).toContain("FREQ=WEEKLY");
    expect(preview.ends.relativeReminders).toBe(1);

    const answer = await mergeOk(s.asGabriel, source.id, target.id);
    expect(answer.ends.relativeReminders).toBe(1);
    const sourceId = await dbId(source.id);
    expect(
      await prisma.taskRecurrence.count({ where: { taskId: sourceId } }),
    ).toBe(0);
    expect(
      await prisma.reminder.findUnique({ where: { id: BigInt(relative.id) } }),
    ).toBeNull();
    expect(
      (
        await prisma.reminder.findUniqueOrThrow({
          where: { id: BigInt(absolute.id) },
        })
      ).taskId,
    ).toBe(await dbId(target.id));
    expect(
      await prisma.reminder.findUnique({ where: { id: BigInt(twin.id) } }),
    ).toBeNull();
    expect(
      await prisma.reminder.count({ where: { taskId: await dbId(target.id) } }),
    ).toBe(2);
    const wait = await prisma.taskWait.findFirstOrThrow({
      where: { taskId: sourceId },
    });
    expect(wait.resolvedAt).not.toBeNull();
  });

  test("the merged task leaves every list and count but still answers by its address with mergedInto (bug: a duplicate still counted, or a dead link)", async () => {
    const s = await scene();
    const source = await s.task("Duplicada única");
    const target = await s.task("Original");
    await mergeOk(s.asGabriel, source.id, target.id);

    const read = (await readTask(s.asGabriel, source.id)) as Merged;
    expect(Object.keys(read).slice(0, 3)).toEqual([
      "id",
      "mergedInto",
      "merged",
    ]);
    expect(read.mergedInto).toEqual({ id: target.id, title: "Original" });
    expect(read.merged).toBe(true);
    expect(read.isOpen).toBe(false);

    const list = await okJson<{ data: Task[] }>(
      await api(`/api/v1/projects/${s.project.id}/tasks`, {
        headers: s.asGabriel,
      }),
    );
    expect(list.data.map((t) => t.id)).toEqual([target.id]);
    const search = await okJson<{ data: Task[] }>(
      await json(
        "/api/v1/tasks/search",
        "POST",
        { filter: { field: "text", op: "contains", value: "Duplicada" } },
        s.asGabriel,
      ),
    );
    expect(search.data).toEqual([]);
    const tree = await okJson<{
      data: Array<{ id: string; openCount: number }>;
    }>(await api("/api/v1/projects/tree", { headers: s.asGabriel }));
    expect(tree.data.find((p) => p.id === s.project.id)?.openCount).toBe(1);
  });

  test("every write to the merged task, and a merge into it, is refused with 409 merged (bug: a redirect that still takes changes)", async () => {
    const s = await scene();
    const source = await s.task("Fonte");
    const target = await s.task("Alvo");
    const other = await s.task("Outra");
    const elsewhere = await createProject(s.asGabriel, { title: "Outro" });
    await mergeOk(s.asGabriel, source.id, target.id);

    const send = (method: string, path: string, body?: unknown) =>
      api(`${TASKS}/${source.id}${path}`, {
        method,
        headers: { ...s.asGabriel, "Content-Type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    const attempts: Array<[string, Promise<Response>]> = [
      ["update", patchTask(s.asGabriel, source.id, { title: "x" })],
      ["complete", completeTask(s.asGabriel, source.id)],
      ["reopen", send("POST", "/reopen")],
      [
        "checkbox",
        send("POST", "/description/checkbox", {
          index: 0,
          checked: false,
          text: "x",
        }),
      ],
      ["recurrence", send("PUT", "/recurrence", { rrule: "FREQ=DAILY" })],
      [
        "reminder",
        send("POST", "/reminders", {
          remindAt: "2027-06-01T12:00:00.000Z",
        }),
      ],
      [
        "review",
        requestReview(s.asGabriel, source.id, {
          approverId: s.lucas.id.toString(),
        }),
      ],
      ["subscribe", subscribe(s.asGabriel, source.id)],
      ["comment", postTaskComment(s.asGabriel, source.id, { body: "oi" })],
      [
        "link",
        postLink(s.asGabriel, other.id, {
          toTaskId: source.id,
          kind: "RELATED",
        }),
      ],
      ["move", moveTask(s.asGabriel, source.id, elsewhere.id)],
      ["delete", deleteTask(s.asGabriel, source.id)],
      ["merge again", merge(s.asGabriel, source.id, { intoId: other.id })],
      ["merge into it", merge(s.asGabriel, other.id, { intoId: source.id })],
    ];
    // NOTE: fazer-ai/projects#1512. The rule by name on every route: a 409 without it is read as a
    // request still running, and sent again without end.
    const answers: string[] = [];
    for (const [name, attempt] of attempts) {
      const res = await attempt;
      const { code } = (await res.json()) as { code?: string };
      answers.push(`${name}: ${res.status} ${code}`);
    }
    expect(answers).toEqual(attempts.map(([name]) => `${name}: 409 merged`));
    const body = await refusal(
      await merge(s.asGabriel, other.id, { intoId: source.id }),
      409,
    );
    expect(body.code).toBe("merged");
    const write = (await (
      await patchTask(s.asGabriel, source.id, { title: "y" })
    ).json()) as { error: string };
    expect(write.error).toContain("merged into another");
  });

  test("a redirect is one hop: merging B into C sends what was merged into B to C, and a self merge is 422 (bug: a chain of redirects)", async () => {
    const s = await scene();
    const a = await s.task("A");
    const b = await s.task("B");
    const c = await s.task("C");
    const written = await okJson<{ id: string }>(
      await postTaskComment(s.asLucas, a.id, { body: "escrito em A" }),
      201,
    );
    await mergeOk(s.asGabriel, a.id, b.id);
    await mergeOk(s.asGabriel, b.id, c.id);
    // NOTE: a comment carried twice still names the task it was written on, not the last hop.
    const onC = (await commentList(s.asGabriel, c.id))
      .data as unknown as MergedComment[];
    expect(onC.find((row) => row.id === written.id)?.mergedFrom).toEqual({
      id: a.id,
    });
    expect(((await readTask(s.asGabriel, a.id)) as Merged).mergedInto?.id).toBe(
      c.id,
    );
    expect(((await readTask(s.asGabriel, b.id)) as Merged).mergedInto?.id).toBe(
      c.id,
    );
    expect((await merge(s.asGabriel, c.id, { intoId: c.id })).status).toBe(422);
  });

  test("a merge that shows the source to more people needs its project's owner or an admin, and the dry run says so (bug: a private task's comments leaked into a public one)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [s.lucas.id.toString()],
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const source = await createTask(s.asLucas, {
      title: "Fonte",
      projectId: secret.id,
    });
    const target = await createTask(s.asLucas, {
      title: "Alvo",
      projectId: open.id,
    });

    const preview = await okJson<{
      widensAudience: boolean;
      allowed: boolean;
      refusal: string | null;
    }>(await merge(s.asLucas, source.id, { intoId: target.id, dryRun: true }));
    expect(preview).toMatchObject({
      widensAudience: true,
      allowed: false,
      refusal: "privacy",
    });
    expect(
      (await merge(s.asLucas, source.id, { intoId: target.id })).status,
    ).toBe(403);

    const owner = await okJson<{ widensAudience: boolean; allowed: boolean }>(
      await merge(s.asGabriel, source.id, { intoId: target.id, dryRun: true }),
    );
    expect(owner).toMatchObject({ widensAudience: true, allowed: true });
    await mergeOk(s.asGabriel, source.id, target.id);

    // NOTE: the other way round shows the target's people nothing new.
    const back = await createTask(s.asLucas, {
      title: "Pública",
      projectId: open.id,
    });
    const into = await createTask(s.asLucas, {
      title: "Privada",
      projectId: secret.id,
    });
    const narrow = await okJson<{ widensAudience: boolean }>(
      await merge(s.asLucas, back.id, { intoId: into.id, dryRun: true }),
    );
    expect(narrow.widensAudience).toBe(false);
  });

  test("a merge that widens the audience is written only with the dry run's audienceKey, checked at the write and not at the preview, over REST and MCP (bug: a confirmation of an earlier preview covering an audience that grew since)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [s.lucas.id.toString()],
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const source = await createTask(s.asGabriel, {
      title: "Fonte",
      projectId: secret.id,
    });
    const target = await createTask(s.asGabriel, {
      title: "Alvo",
      projectId: secret.id,
    });

    // NOTE: reviewed while both share the private project: nothing to confirm.
    const before = await okJson<{
      widensAudience: boolean;
      audienceKey: string | null;
    }>(
      await merge(s.asGabriel, source.id, { intoId: target.id, dryRun: true }),
    );
    expect(before).toMatchObject({ widensAudience: false, audienceKey: null });
    // NOTE: then the target goes where everyone sees it.
    await okJson(await moveTask(s.asGabriel, target.id, open.id));

    const unconfirmed = await refusal(
      await merge(s.asGabriel, source.id, { intoId: target.id }),
      409,
    );
    expect(unconfirmed.code).toBe("audience_unconfirmed");
    expect(unconfirmed.error).not.toMatch(/audience_unconfirmed/);
    const viaMcp = await toolError(token, "task_merge", {
      taskId: source.id,
      intoId: target.id,
    });
    expect(viaMcp.code).toBe("conflict");
    expect(viaMcp.message).toMatch(/confirm/);
    expect(
      ((await readTask(s.asGabriel, source.id)) as Merged).mergedInto,
    ).toBeNull();

    const preview = await toolData<{ audienceKey: string | null }>(
      token,
      "task_merge",
      { taskId: source.id, intoId: target.id, dryRun: true },
    );
    expect(preview.audienceKey).toMatch(/^[0-9a-f]{32}$/);
    const viaTool = await toolData<{ task: { id: string } }>(
      token,
      "task_merge",
      {
        taskId: source.id,
        intoId: target.id,
        confirmAudience: preview.audienceKey,
      },
    );
    expect(viaTool.task.id).toBe(target.id);
    expect(
      ((await readTask(s.asGabriel, source.id)) as Merged).mergedInto?.id,
    ).toBe(target.id);

    // NOTE: a merge that shows nobody anything new needs no confirmation.
    const a = await createTask(s.asGabriel, { title: "A", projectId: open.id });
    const b = await createTask(s.asGabriel, { title: "B", projectId: open.id });
    await okJson(await merge(s.asGabriel, a.id, { intoId: b.id }));
    // NOTE: and over REST, with the key, the widening merge goes through.
    const c = await createTask(s.asGabriel, {
      title: "C",
      projectId: secret.id,
    });
    const key = await audienceKeyOf(s.asGabriel, c.id, b.id);
    expect(key).not.toBeNull();
    await okJson(
      await merge(s.asGabriel, c.id, {
        intoId: b.id,
        confirmAudience: key,
      }),
    );
  });

  test("a confirmation is for the readers it named: one more reader at the preview, then the whole organization, refuses the old key over REST and MCP (bug: confirmWidens true covering a target that went public after the preview)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [s.lucas.id.toString()],
    });
    const wider = await createProject(s.asGabriel, {
      title: "Com a Ana",
      isPrivate: true,
      memberIds: [s.lucas.id.toString(), s.ana.id.toString()],
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const source = await createTask(s.asGabriel, {
      title: "Fonte",
      projectId: secret.id,
    });
    const target = await createTask(s.asGabriel, {
      title: "Alvo",
      projectId: wider.id,
    });

    const seen = await okJson<{
      widensAudience: boolean;
      audienceKey: string | null;
    }>(
      await merge(s.asGabriel, source.id, { intoId: target.id, dryRun: true }),
    );
    expect(seen.widensAudience).toBe(true);
    expect(seen.audienceKey).not.toBeNull();
    // NOTE: confirmed for Ana alone, then the target goes where everyone sees it.
    await okJson(await moveTask(s.asGabriel, target.id, open.id));

    const stale = await refusal(
      await merge(s.asGabriel, source.id, {
        intoId: target.id,
        confirmAudience: seen.audienceKey,
      }),
      409,
    );
    expect(stale.code).toBe("audience_unconfirmed");
    expect(
      (
        await toolError(token, "task_merge", {
          taskId: source.id,
          intoId: target.id,
          confirmAudience: seen.audienceKey,
        })
      ).code,
    ).toBe("conflict");
    expect(
      ((await readTask(s.asGabriel, source.id)) as Merged).mergedInto,
    ).toBeNull();

    const now = await audienceKeyOf(s.asGabriel, source.id, target.id);
    expect(now).not.toBeNull();
    expect(now).not.toBe(seen.audienceKey);
    await okJson(
      await merge(s.asGabriel, source.id, {
        intoId: target.id,
        confirmAudience: now,
      }),
    );
  });

  test("a personal task merged into a private project only its owner is in widens the audience, because the admins read the target and not the source, so it needs the key (bug: a personal description shown to the admins with no confirmation)", async () => {
    const s = await scene();
    const own = await createProject(s.asLucas, {
      title: "Só do Lucas",
      isPrivate: true,
    });
    const personal = await createTask(s.asLucas, {
      title: "Pessoal",
      description: "texto pessoal",
    });
    const mine = await createTask(s.asLucas, {
      title: "No projeto",
      projectId: own.id,
    });

    const seen = await okJson<{
      widensAudience: boolean;
      audienceKey: string | null;
      allowed: boolean;
    }>(await merge(s.asLucas, personal.id, { intoId: mine.id, dryRun: true }));
    expect(seen).toMatchObject({ widensAudience: true, allowed: true });
    expect(seen.audienceKey).not.toBeNull();
    expect(
      (
        await refusal(
          await merge(s.asLucas, personal.id, { intoId: mine.id }),
          409,
        )
      ).code,
    ).toBe("audience_unconfirmed");
    expect(
      (await readTask(s.asAdmin, mine.id)).description ?? "",
    ).not.toContain("texto pessoal");

    await okJson(
      await merge(s.asLucas, personal.id, {
        intoId: mine.id,
        confirmAudience: seen.audienceKey,
      }),
    );
    expect((await readTask(s.asAdmin, mine.id)).description ?? "").toContain(
      "texto pessoal",
    );
  });

  test("a dry run writes nothing and lists what would move and end (bug: a preview that merges)", async () => {
    const s = await scene();
    const source = await s.task("Fonte", {
      assigneeIds: [s.lucas.id.toString()],
    });
    const target = await s.task("Alvo");
    const x = await s.task("X");
    await okJson(
      await postTaskComment(s.asGabriel, source.id, { body: "um" }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, source.id, {
        toTaskId: x.id,
        kind: "RELATED",
      }),
      201,
    );
    const before = await rowCounts();
    const preview = await okJson<{
      dryRun: boolean;
      moves: MergeAnswer["moved"];
      target: { id: string };
    }>(
      await merge(s.asGabriel, source.id, { intoId: target.id, dryRun: true }),
    );
    expect(preview.dryRun).toBe(true);
    expect(preview.target.id).toBe(target.id);
    expect(preview.moves.comments.count).toBe(1);
    expect(preview.moves.linksRepointed.items).toEqual([
      { kind: "RELATED", taskId: x.id },
    ]);
    expect(preview.moves.assigneesAdded).toEqual([s.lucas.id.toString()]);
    expect(await rowCounts()).toEqual(before);
  });

  test("the undo returns everything and keeps on the target what was written there since, and a second undo is 409 not_merged (bug: an undo that loses data or runs twice)", async () => {
    const s = await scene();
    const label = await createLabel(s.asGabriel, { title: "bug" });
    const source = await s.task("Fonte", {
      description: "detalhes",
      priority: 4,
      dueAt: "2099-05-01",
      assigneeIds: [s.lucas.id.toString()],
      labelIds: [label.id],
    });
    const target = await s.task("Alvo", { description: "do alvo" });
    const x = await s.task("X");
    const child = await s.task("Filha");
    await okJson(
      await postTaskComment(s.asGabriel, source.id, { body: "da fonte" }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, source.id, {
        toTaskId: x.id,
        kind: "BLOCKS",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, source.id, {
        toTaskId: target.id,
        kind: "RELATED",
      }),
      201,
    );
    await okJson(
      await postLink(s.asGabriel, child.id, {
        toTaskId: source.id,
        kind: "SUBTASK_OF",
      }),
      201,
    );
    await okJson(
      await json(
        `${TASKS}/${source.id}/recurrence`,
        "PUT",
        { spec: "weekly" },
        s.asGabriel,
      ),
    );
    const relative = await okJson<{ id: string }>(
      await json(
        `${TASKS}/${source.id}/reminders`,
        "POST",
        { relativeTo: "DUE", relativeSeconds: -3600 },
        s.asGabriel,
      ),
      201,
    );
    const sourceBefore = await readTask(s.asGabriel, source.id);
    const targetBefore = await readTask(s.asGabriel, target.id);
    const linksBefore = (await linksOf(source.id)).map((l) => [
      l.id,
      l.fromId,
      l.toId,
      l.kind,
    ]);

    await mergeOk(s.asGabriel, source.id, target.id);
    const later = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, target.id, { body: "escrito depois" }),
      201,
    );

    const { task: undone, kept } = await okJson<{
      task: Merged;
      kept: string[];
    }>(await unmerge(s.asGabriel, source.id));
    expect(kept).toEqual([]);
    expect(undone.mergedInto).toBeNull();
    expect(undone.merged).toBe(false);
    const sourceAfter = await readTask(s.asGabriel, source.id);
    const targetAfter = await readTask(s.asGabriel, target.id);
    const keep = (t: Task) => ({
      description: t.description,
      priority: t.priority,
      dueAt: t.dueAt,
      startAt: t.startAt,
      allDay: t.allDay,
      timezone: t.timezone,
      assignees: t.assignees.map((a) => a.id).sort(),
      labels: t.labels.map((l) => l.id).sort(),
      recurrence: t.recurrence?.rrule ?? null,
      links: t.links.map((l) => [l.kind, l.task.id]).sort(),
    });
    expect(keep(sourceAfter)).toEqual(keep(sourceBefore));
    expect(keep(targetAfter)).toEqual(keep(targetBefore));
    expect(
      (await linksOf(source.id)).map((l) => [l.id, l.fromId, l.toId, l.kind]),
    ).toEqual(linksBefore);
    expect(
      await prisma.reminder.findUnique({ where: { id: BigInt(relative.id) } }),
    ).not.toBeNull();
    expect(
      (await commentList(s.asGabriel, source.id)).data.map((c) => c.body),
    ).toEqual(["da fonte"]);
    expect(
      (
        (await commentList(s.asGabriel, source.id))
          .data[0] as unknown as MergedComment
      ).mergedFrom,
    ).toBeNull();
    expect(
      (await commentList(s.asGabriel, target.id)).data.map((c) => c.id),
    ).toEqual([later.id]);
    expect(
      await prisma.entitySubscription.count({
        where: {
          entityType: "TASK",
          entityId: await dbId(target.id),
          userId: s.lucas.id,
        },
      }),
    ).toBe(0);

    const second = await refusal(await unmerge(s.asGabriel, source.id), 409);
    expect(second.code).toBe("not_merged");
    // NOTE: the source is back in the lists.
    const list = await okJson<{ data: Task[] }>(
      await api(`/api/v1/projects/${s.project.id}/tasks`, {
        headers: s.asGabriel,
      }),
    );
    expect(list.data.map((t) => t.id)).toContain(source.id);
  });

  test("a private source's number is shown only to who sees it: the comments' mergedFrom, the Inbox notice and the description's heading (bug: a private task's number read in a public one)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [s.lucas.id.toString()],
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const source = await createTask(s.asLucas, {
      title: "Fonte",
      projectId: secret.id,
      description: "texto da fonte",
    });
    const target = await createTask(s.asLucas, {
      title: "Alvo",
      projectId: open.id,
    });
    const written = await okJson<{ id: string }>(
      await postTaskComment(s.asLucas, source.id, { body: "na fonte" }),
      201,
    );
    // NOTE: a comment on a task the reader cannot see is not found, read alone too.
    expect(
      (await api(`/api/v1/comments/${written.id}`, { headers: s.asAna }))
        .status,
    ).toBe(404);
    expect((await subscribe(s.asLucas, source.id)).status).toBeLessThan(300);
    await dispatch();
    await mergeOk(s.asGabriel, source.id, target.id);
    await dispatch();
    await dispatch();

    const marks = async (headers: Headers) =>
      ((await commentList(headers, target.id)).data as MergedComment[]).map(
        (c) => c.mergedFrom,
      );
    expect(await marks(s.asLucas)).toEqual([{ id: source.id }]);
    expect(await marks(s.asAna)).toEqual([null]);

    const description = (await readTask(s.asAna, target.id)).description ?? "";
    expect(description).toContain("texto da fonte");
    expect(description).not.toContain(`#${source.id}`);
    expect(description).toContain("Merged from another task");

    const inbox = async () =>
      (
        await okJson<{
          data: Array<{ kind: string; mergedFrom: { id: string } | null }>;
        }>(await api("/api/v1/notifications", { headers: s.asLucas }))
      ).data
        .filter((n) => n.kind === "merged")
        .map((n) => n.mergedFrom);
    expect(await inbox()).toEqual([{ id: source.id }]);
    // NOTE: Lucas leaves the private project: the notice stays, the number goes.
    await okJson(
      await json(
        `/api/v1/projects/${secret.id}`,
        "PATCH",
        { memberIds: [] },
        s.asGabriel,
      ),
    );
    expect(await inbox()).toEqual([null]);
    expect(await marks(s.asLucas)).toEqual([null]);
  });

  // NOTE: fazer-ai/projects#1317. Readers by `privacyWhere`: an admin reads every standard project and
  // no one else's personal one, and a description carries the headings of the merges made into it.
  test("the heading names the source only when every reader of the target sees it, admins included, and an earlier merge's heading the source carries loses its number too (bugs: a personal task's number read by an admin in its owner's private project, a private task's number copied into a public one)", async () => {
    const s = await scene();
    const own = await createProject(s.asLucas, {
      title: "Só do Lucas",
      isPrivate: true,
    });
    const personal = await createTask(s.asLucas, {
      title: "Pessoal",
      description: "texto pessoal",
    });
    const kind = await prisma.task.findUniqueOrThrow({
      where: { id: await dbId(personal.id) },
      select: { project: { select: { kind: true } } },
    });
    expect(kind.project.kind).toBe("PERSONAL");
    const mine = await createTask(s.asLucas, {
      title: "No projeto",
      projectId: own.id,
    });
    await mergeOk(s.asLucas, personal.id, mine.id);
    const seenByAdmin = (await readTask(s.asAdmin, mine.id)).description ?? "";
    expect(seenByAdmin).toContain("texto pessoal");
    expect(seenByAdmin).not.toContain(`#${personal.id}`);
    expect(seenByAdmin).toContain("Merged from another task");

    // NOTE: merged inside one private project, the heading names the task. Carried on into a public
    // one, it does not, and neither does the one before it.
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const first = await createTask(s.asGabriel, {
      title: "Primeira",
      projectId: secret.id,
      description: "da primeira",
    });
    const second = await createTask(s.asGabriel, {
      title: "Segunda",
      projectId: secret.id,
      description: "da segunda",
    });
    await mergeOk(s.asGabriel, first.id, second.id);
    expect((await readTask(s.asGabriel, second.id)).description).toContain(
      `## Merged from #${first.id}`,
    );
    const open = await s.task("Pública", { description: "da pública" });
    await mergeOk(s.asGabriel, second.id, open.id);
    const seenByAna = (await readTask(s.asAna, open.id)).description ?? "";
    expect(seenByAna).toBe(
      "da pública\n\n## Merged from another task\n\nda segunda\n\n## Merged from another task\n\nda primeira",
    );
    // NOTE: the undo gives the public task its description back.
    await okJson(await unmerge(s.asGabriel, second.id));
    expect((await readTask(s.asAna, open.id)).description).toBe("da pública");
  });

  test("a reply or an edit naming the task the writer saw is refused with 409 comment_moved once a merge or its undo moved the thread, over REST and MCP, and one without it still goes (bug: a private reply posted on the public task it moved to)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const source = await s.task("Fonte");
    const target = await s.task("Alvo");
    const root = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, source.id, { body: "na fonte" }),
      201,
    );
    await mergeOk(s.asGabriel, source.id, target.id);

    const reply = (headers: Headers, body: Record<string, unknown>) =>
      json(`/api/v1/comments/${root.id}/replies`, "POST", body, headers);
    const edit = (body: Record<string, unknown>) =>
      json(`/api/v1/comments/${root.id}`, "PATCH", body, s.asGabriel);
    const moved = async (res: Response) => {
      const body = (await res.json()) as { code?: string; taskId?: string };
      return `${res.status} ${body.code ?? ""} ${body.taskId ?? ""}`;
    };
    expect(
      await moved(
        await reply(s.asGabriel, { body: "resposta", taskId: source.id }),
      ),
    ).toBe(`409 comment_moved ${target.id}`);
    expect(
      await moved(await edit({ body: "editado", taskId: source.id })),
    ).toBe(`409 comment_moved ${target.id}`);
    expect(
      await prisma.comment.count({ where: { parentId: BigInt(root.id) } }),
    ).toBe(0);
    expect(
      (
        await prisma.comment.findUniqueOrThrow({
          where: { id: BigInt(root.id) },
        })
      ).body,
    ).toBe("na fonte");
    expect(
      (
        await toolError(token, "task_comment", {
          taskId: source.id,
          body: "pelo agente",
          replyToCommentId: root.id,
        })
      ).code,
    ).toBe("conflict");
    expect(
      (
        await toolError(token, "comment_update", {
          commentId: root.id,
          body: "pelo agente",
          taskId: source.id,
        })
      ).code,
    ).toBe("conflict");

    // NOTE: where the conversation is now, for the screen that held a draft of it.
    const found = await okJson<{ entityType: string; entityId: string }>(
      await api(`/api/v1/comments/${root.id}`, { headers: s.asGabriel }),
    );
    expect([found.entityType, found.entityId]).toEqual(["TASK", target.id]);
    expect(
      (await api("/api/v1/comments/999999", { headers: s.asGabriel })).status,
    ).toBe(404);

    // NOTE: named with the task it is on, or not named at all, the write goes.
    await okJson(
      await reply(s.asGabriel, { body: "no alvo", taskId: target.id }),
      201,
    );
    await okJson(await reply(s.asGabriel, { body: "sem tarefa" }), 201);

    // NOTE: the undo carries the thread back: the target is the stale one now.
    await okJson(await unmerge(s.asGabriel, source.id));
    expect(await moved(await edit({ body: "depois", taskId: target.id }))).toBe(
      `409 comment_moved ${source.id}`,
    );
    await okJson(await edit({ body: "depois", taskId: source.id }));
  });

  // NOTE: fazer-ai/projects#1317. The query v1.38.0 finds the undo's manifest with, as it shipped: the
  // source's newest `task.merged` carrying one.
  const manifestAsTheReleaseBeforeReadsIt = async (sourceId: bigint) => {
    const rows = await prisma.$queryRaw<Array<{ manifest: unknown }>>`
      SELECT "meta" -> 'mergeManifest' AS "manifest" FROM "activities"
      WHERE "entity_type" = 'TASK' AND "entity_id" = ${sourceId} AND "action" = 'task.merged'
        AND "meta" ? 'mergeManifest'
      ORDER BY "id" DESC
      LIMIT 1
    `;
    return rows[0]?.manifest ?? null;
  };

  test("the undo's manifest lives in task_merges alone: no activity row of the source keeps it, a merge removes the copies of the source's earlier merges, and the release before finds none (bugs: the private target's description stored in the source's history, and v1.38.0 undoing an older merge of the same pair after a rollback)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read"],
      })
    ).token;
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const source = await s.task("Pública", { description: "da pública" });
    const target = await createTask(s.asGabriel, {
      title: "Privada",
      projectId: secret.id,
      description: "texto confidencial do alvo",
    });
    const sourceId = await dbId(source.id);
    const stored = async () =>
      JSON.stringify(
        await prisma.activity.findMany({
          where: { entityType: "TASK", entityId: sourceId },
          select: { action: true, before: true, after: true, meta: true },
        }),
      );

    await mergeOk(s.asGabriel, source.id, target.id);
    expect(await stored()).toContain("task.merged");
    expect(await stored()).not.toContain("mergeManifest");
    expect(await stored()).not.toContain("texto confidencial do alvo");
    expect(await manifestAsTheReleaseBeforeReadsIt(sourceId)).toBeNull();
    await okJson(await unmerge(s.asGabriel, source.id));

    // NOTE: merged again by the release before during the swap (its manifest in the activity), and
    // undone here from there.
    await mergeOk(s.asGabriel, source.id, target.id);
    await asTheReleaseBefore(source.id);
    expect(await manifestAsTheReleaseBeforeReadsIt(sourceId)).not.toBeNull();
    await okJson(await unmerge(s.asGabriel, source.id));
    expect((await readTask(s.asGabriel, target.id)).description).toBe(
      "texto confidencial do alvo",
    );

    // NOTE: merged once more, here: the copy that merge left is gone, so the release before, after a
    // rollback, refuses the undo instead of running it with that merge's rows.
    await okJson(
      await patchTask(s.asGabriel, target.id, {
        description: "texto confidencial do alvo, revisto",
      }),
    );
    await mergeOk(s.asGabriel, source.id, target.id);
    expect(await manifestAsTheReleaseBeforeReadsIt(sourceId)).toBeNull();
    expect(await stored()).not.toContain("mergeManifest");
    expect(await stored()).not.toContain("texto confidencial do alvo");
    const merges = await prisma.taskMerge.findMany({
      where: { sourceId },
      orderBy: { id: "asc" },
      select: { targetId: true, manifest: true },
    });
    expect(JSON.stringify(merges.at(-1)?.manifest)).toContain(
      "texto confidencial do alvo, revisto",
    );

    await ageChanges();
    const history = await (
      await api(`${TASKS}/${source.id}/activity`, { headers: s.asGabriel })
    ).text();
    const feed = JSON.stringify(await changesFor(s.asGabriel));
    const mcp = JSON.stringify(
      await toolData(token, "task_activity", { taskId: source.id }),
    );
    for (const answer of [history, feed, mcp]) {
      expect(answer).toContain("task.merged");
      expect(answer).not.toContain("mergeManifest");
    }
    await okJson(await unmerge(s.asGabriel, source.id));
    expect((await readTask(s.asGabriel, target.id)).description).toBe(
      "texto confidencial do alvo, revisto",
    );
  });

  // NOTE: fazer-ai/projects#1317. v1.38.0 kept a merge's manifest in the source's `task.merged` activity,
  // and keeps writing it there while a rolling update runs both releases.
  const asTheReleaseBefore = async (sourceNumber: string) => {
    const sourceId = await dbId(sourceNumber);
    const merges = await prisma.taskMerge.findMany({ where: { sourceId } });
    const manifest = merges.at(-1)?.manifest;
    expect(manifest).toBeDefined();
    await prisma.taskMerge.deleteMany({ where: { sourceId } });
    const activity = await prisma.activity.findFirst({
      where: { entityType: "TASK", entityId: sourceId, action: "task.merged" },
      orderBy: { id: "desc" },
    });
    await prisma.activity.update({
      where: { id: activity?.id as bigint },
      data: {
        meta: {
          ...(activity?.meta as Record<string, unknown>),
          mergeManifest: manifest as never,
        },
      },
    });
    return { sourceId, manifest };
  };

  test("a merge the release before recorded (its manifest in the activity): no history or feed answer shows the manifest, and its undo still runs (bug: not_merged)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const source = await s.task("Antiga", { description: "da antiga" });
    const target = await s.task("Alvo", { description: "do alvo" });
    const root = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, source.id, { body: "na antiga" }),
      201,
    );
    await mergeOk(s.asGabriel, source.id, target.id);
    await asTheReleaseBefore(source.id);
    // NOTE: an agent answering the thread on the task it saw is told where it went, not not_found.
    expect(
      (
        await toolError(token, "task_comment", {
          taskId: source.id,
          body: "pelo agente",
          replyToCommentId: root.id,
        })
      ).code,
    ).toBe("conflict");
    await ageChanges();
    const history = await (
      await api(`${TASKS}/${source.id}/activity`, { headers: s.asGabriel })
    ).text();
    expect(history).toContain("task.merged");
    expect(history).not.toContain("mergeManifest");
    const feed = JSON.stringify(await changesFor(s.asGabriel));
    expect(feed).toContain("task.merged");
    expect(feed).not.toContain("mergeManifest");
    await okJson(await unmerge(s.asGabriel, source.id));
    expect((await readTask(s.asGabriel, target.id)).description).toBe(
      "do alvo",
    );
  });

  test("the migration copies a merge the release before recorded into task_merges, in order, and a merge it makes during the swap after a newer one is the one undone", async () => {
    const s = await scene();
    const source = await s.task("Antiga", { description: "da antiga" });
    const target = await s.task("Alvo", { description: "do alvo" });
    await mergeOk(s.asGabriel, source.id, target.id);
    const { sourceId, manifest } = await asTheReleaseBefore(source.id);
    const sql = await Bun.file(
      new URL(
        "../prisma/migrations/20261220130000_task_merges_backfill/migration.sql",
        import.meta.url,
      ).pathname,
    ).text();
    await prisma.$executeRawUnsafe(sql);
    const copied = await prisma.taskMerge.findMany({
      where: { sourceId },
      select: { targetId: true, manifest: true },
    });
    expect(copied).toEqual([
      { targetId: await dbId(target.id), manifest: manifest as never },
    ]);
    await okJson(await unmerge(s.asGabriel, source.id));
    expect((await readTask(s.asGabriel, target.id)).description).toBe(
      "do alvo",
    );

    // NOTE: merged again by this release, undone, then by the release before during the swap: the
    // undo returns that last merge, not the one this release recorded.
    const other = await s.task("Outro", { description: "do outro" });
    await mergeOk(s.asGabriel, source.id, other.id);
    await okJson(await unmerge(s.asGabriel, source.id));
    await mergeOk(s.asGabriel, source.id, target.id);
    const lastByThisRelease = await prisma.taskMerge.findMany({
      where: { sourceId },
      orderBy: { id: "asc" },
    });
    await asTheReleaseBefore(source.id);
    await prisma.taskMerge.createMany({
      data: lastByThisRelease.slice(0, -1).map(({ id: _, ...row }) => ({
        ...row,
        manifest: row.manifest as never,
      })),
    });
    await okJson(await unmerge(s.asGabriel, source.id));
    expect((await readTask(s.asGabriel, target.id)).description).toBe(
      "do alvo",
    );
    expect(
      ((await readTask(s.asGabriel, source.id)) as Merged).mergedInto,
    ).toBe(null);
  });

  test("a comment write replayed by its key names the source it came from only while the reader can still open it, over REST and MCP (bug: the recorded mergedFrom of a source made private since)", async () => {
    const s = await scene();
    const origin = await createProject(s.asGabriel, { title: "Origem" });
    const source = await createTask(s.asGabriel, {
      title: "Fonte",
      projectId: origin.id,
    });
    const target = await s.task("Alvo");
    const comment = await okJson<{ id: string }>(
      await postTaskComment(s.asAna, source.id, { body: "da Ana" }),
      201,
    );
    await mergeOk(s.asGabriel, source.id, target.id);
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.ana), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const edit = () =>
      json(
        `/api/v1/comments/${comment.id}`,
        "PATCH",
        { body: "editado" },
        { ...s.asAna, "idempotency-key": "edicao-da-ana" },
      );
    const react = () =>
      toolData<{ after: { mergedFrom: { id: string } | null } }>(
        token,
        "comment_react",
        { commentId: comment.id, emoji: "👍", idempotencyKey: "reacao-da-ana" },
      );
    const editedFrom = async () =>
      (await okJson<{ mergedFrom: { id: string } | null }>(await edit()))
        .mergedFrom;
    expect(await editedFrom()).toEqual({ id: source.id });
    expect((await react()).after.mergedFrom).toEqual({ id: source.id });

    await okJson(
      await json(
        `/api/v1/projects/${origin.id}`,
        "PATCH",
        { isPrivate: true },
        s.asGabriel,
      ),
    );
    const replayed = await edit();
    expect(replayed.headers.get("idempotent-replayed")).toBe("true");
    expect(
      (await okJson<{ mergedFrom: unknown }>(replayed)).mergedFrom,
    ).toBeNull();
    expect((await react()).after.mergedFrom).toBeNull();
  });

  test("the undo is refused while the target is merged into another task (bug: an undo that sends things back into a redirect)", async () => {
    const s = await scene();
    const a = await s.task("A");
    const b = await s.task("B");
    const c = await s.task("C");
    await mergeOk(s.asGabriel, a.id, b.id);
    await mergeOk(s.asGabriel, b.id, c.id);
    const body = await refusal(await unmerge(s.asGabriel, a.id), 409);
    expect(body.code).toBe("target_merged");
    await okJson(await unmerge(s.asGabriel, b.id));
    // NOTE: once B is back, A's redirect points at B again and its own undo goes through.
    expect(((await readTask(s.asGabriel, a.id)) as Merged).mergedInto?.id).toBe(
      b.id,
    );
    await okJson(await unmerge(s.asGabriel, a.id));
  });

  test("task_merge, task_unmerge and task_get over MCP answer as REST does (bug: an agent that cannot see the redirect)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const source = await s.task("Fonte");
    const target = await s.task("Alvo");
    await okJson(
      await postTaskComment(s.asGabriel, source.id, { body: "um" }),
      201,
    );

    const preview = await toolData<{
      dryRun: boolean;
      moves: { comments: { count: number } };
    }>(token, "task_merge", {
      taskId: source.id,
      intoId: target.id,
      dryRun: true,
    });
    expect(preview.dryRun).toBe(true);
    expect(preview.moves.comments.count).toBe(1);
    expect(
      await prisma.task.count({ where: { mergedIntoId: { not: null } } }),
    ).toBe(0);

    const merged = await toolData<{
      task: { id: string };
      moved: { comments: { count: number } };
    }>(token, "task_merge", { taskId: source.id, intoId: target.id });
    expect(merged.task.id).toBe(target.id);
    expect(merged.moved.comments.count).toBe(1);

    const got = await toolData<{
      id: string;
      mergedInto: { id: string; title: string } | null;
    }>(token, "task_get", { taskId: source.id });
    expect(got.mergedInto).toEqual({ id: target.id, title: "Alvo" });
    expect(
      (await toolError(token, "task_update", { taskId: source.id, title: "x" }))
        .code,
    ).toBe("conflict");

    const undone = await toolData<{ task: { id: string } }>(
      token,
      "task_unmerge",
      {
        taskId: source.id,
      },
    );
    expect(undone.task.id).toBe(source.id);
    expect(
      (await toolError(token, "task_unmerge", { taskId: source.id })).code,
    ).toBe("conflict");
  });

  test("an undo naming the target it was shown is refused with 409 undo_stale once the task's last merge went elsewhere, over REST and MCP (bug: an old notice undoing a later merge into another task)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const a = await s.task("A");
    const b = await s.task("B");
    const c = await s.task("C");
    await mergeOk(s.asGabriel, a.id, b.id);
    await okJson(await unmerge(s.asGabriel, a.id));
    await mergeOk(s.asGabriel, a.id, c.id);

    const stale = await json(
      `${TASKS}/${a.id}/unmerge`,
      "POST",
      { intoId: b.id },
      s.asGabriel,
    );
    expect((await refusal(stale, 409)).code).toBe("undo_stale");
    expect(
      (
        await toolError(token, "task_unmerge", {
          taskId: a.id,
          intoId: b.id,
        })
      ).code,
    ).toBe("conflict");
    expect(((await readTask(s.asGabriel, a.id)) as Merged).mergedInto?.id).toBe(
      c.id,
    );
    await okJson(
      await json(
        `${TASKS}/${a.id}/unmerge`,
        "POST",
        { intoId: c.id },
        s.asGabriel,
      ),
    );
    expect(((await readTask(s.asGabriel, a.id)) as Merged).merged).toBe(false);
  });

  test("the undo reads the manifest of the task's last merge and is refused when it is gone, over REST and MCP, never an older merge's (bug: an undo answering success with a merge already undone, leaving a later comment on the other task)", async () => {
    const s = await scene();
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const elsewhere = await createProject(s.asGabriel, { title: "Outro" });
    const a = await s.task("A");
    const b = await createTask(s.asGabriel, {
      title: "B",
      projectId: elsewhere.id,
    });
    const c = await s.task("C");
    await mergeOk(s.asGabriel, a.id, c.id);
    await okJson(await unmerge(s.asGabriel, a.id));
    const later = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, a.id, { body: "depois" }),
      201,
    );
    await mergeOk(s.asGabriel, a.id, b.id);
    await mergeOk(s.asGabriel, b.id, c.id);
    expect(
      (
        await json(
          `/api/v1/projects/${elsewhere.id}`,
          "DELETE",
          undefined,
          s.asGabriel,
        )
      ).status,
    ).toBe(200);
    expect(
      (await json(`${TASKS}/${b.id}/purge`, "POST", {}, s.asGabriel)).status,
    ).toBe(200);
    const before = await rowCounts();

    expect((await refusal(await unmerge(s.asGabriel, a.id), 409)).code).toBe(
      "undo_conflict",
    );
    expect(
      (await toolError(token, "task_unmerge", { taskId: a.id })).code,
    ).toBe("conflict");
    expect(await rowCounts()).toEqual(before);
    expect(((await readTask(s.asGabriel, a.id)) as Merged).mergedInto?.id).toBe(
      c.id,
    );
    const where = await prisma.comment.findUniqueOrThrow({
      where: { id: BigInt(later.id) },
      select: { entityId: true },
    });
    expect(where.entityId).toBe(await dbId(c.id));
  });

  test("a date the merge filled alone is kept by the undo once the task turned to whole days on the same instant, and an undo that takes the last date leaves the task as one with no dates (bugs: a deliberate whole-day edit erased, a dateless task left all-day)", async () => {
    const s = await scene();
    const target = await s.task("Alvo", {
      dueAt: "2099-02-03T12:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const source = await s.task("Fonte", {
      startAt: "2099-02-01T12:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    expect(
      (await mergeOk(s.asGabriel, source.id, target.id)).moved.fieldsFilled,
    ).toEqual(["startAt"]);
    // NOTE: a whole day is stored as noon in the task's zone, so the instants stay the same.
    expect(
      (
        await patchTask(s.asGabriel, target.id, {
          startAt: "2099-02-01",
          dueAt: "2099-02-03",
        })
      ).status,
    ).toBe(200);
    const whole = await readTask(s.asGabriel, target.id);
    expect([whole.startAt, whole.dueAt, whole.allDay]).toEqual([
      "2099-02-01T12:00:00-03:00",
      "2099-02-03T12:00:00-03:00",
      true,
    ]);
    const undone = await okJson<{ task: Merged; kept: string[] }>(
      await unmerge(s.asGabriel, source.id),
    );
    expect(undone.kept).toEqual(["dates"]);
    const after = await readTask(s.asGabriel, target.id);
    expect([after.startAt, after.dueAt, after.allDay]).toEqual([
      "2099-02-01T12:00:00-03:00",
      "2099-02-03T12:00:00-03:00",
      true,
    ]);

    // NOTE: the same over MCP, whose undo is the same service.
    const token = (
      await createKeyByCookie(await sessionCookieFor(s.gabriel), {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
    const days = await s.task("Dias", {
      dueAt: "2099-03-03T12:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const from = await s.task("De", {
      startAt: "2099-03-01T12:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    await mergeOk(s.asGabriel, from.id, days.id);
    expect(
      (
        await patchTask(s.asGabriel, days.id, {
          startAt: "2099-03-01",
          dueAt: "2099-03-03",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await toolData<{ kept: string[] }>(token, "task_unmerge", {
          taskId: from.id,
        })
      ).kept,
    ).toEqual(["dates"]);
    expect((await readTask(s.asGabriel, days.id)).startAt).toBe(
      "2099-03-01T12:00:00-03:00",
    );

    // NOTE: the target's own date cleared since, the undo takes the one the merge wrote, the last.
    const only = await s.task("Só vencimento", { dueAt: "2099-05-03" });
    const start = await s.task("Só início", { startAt: "2099-05-01" });
    expect(
      (await mergeOk(s.asGabriel, start.id, only.id)).moved.fieldsFilled,
    ).toEqual(["startAt"]);
    expect(
      (await patchTask(s.asGabriel, only.id, { dueAt: null })).status,
    ).toBe(200);
    expect((await readTask(s.asGabriel, only.id)).allDay).toBe(true);
    const cleared = await okJson<{ task: Merged; kept: string[] }>(
      await unmerge(s.asGabriel, start.id),
    );
    expect(cleared.kept).toEqual([]);
    const empty = await readTask(s.asGabriel, only.id);
    expect([empty.startAt, empty.dueAt, empty.allDay]).toEqual([
      null,
      null,
      false,
    ]);
  });

  test("a whole-day date the merge filled alone is kept by the undo once the target moved to another zone with the same noon instant (bug: a deliberate change of zone erased)", async () => {
    const s = await scene();
    const target = await s.task("Alvo", {
      dueAt: "2099-02-03",
      timezone: "America/Sao_Paulo",
    });
    const source = await s.task("Fonte", {
      startAt: "2099-02-01",
      timezone: "America/Sao_Paulo",
    });
    expect(
      (await mergeOk(s.asGabriel, source.id, target.id)).moved.fieldsFilled,
    ).toEqual(["startAt"]);
    // NOTE: Bahia and São Paulo are both -03:00 in 2099, so noon of each day is the same instant and
    // only the zone tells the edit apart.
    expect(
      (await patchTask(s.asGabriel, target.id, { timezone: "America/Bahia" }))
        .status,
    ).toBe(200);
    const moved = await readTask(s.asGabriel, target.id);
    expect([moved.startAt, moved.dueAt, moved.allDay, moved.timezone]).toEqual([
      "2099-02-01T12:00:00-03:00",
      "2099-02-03T12:00:00-03:00",
      true,
      "America/Bahia",
    ]);
    const undone = await okJson<{ task: Merged; kept: string[] }>(
      await unmerge(s.asGabriel, source.id),
    );
    expect(undone.kept).toEqual(["dates"]);
    const after = await readTask(s.asGabriel, target.id);
    expect([after.startAt, after.dueAt, after.allDay, after.timezone]).toEqual([
      "2099-02-01T12:00:00-03:00",
      "2099-02-03T12:00:00-03:00",
      true,
      "America/Bahia",
    ]);
  });

  test("the undo keeps what someone changed on the target since, field by field, and names it in kept (bug: an undo overwriting later edits, or a second merge's text)", async () => {
    const s = await scene();
    const source = await s.task("Fonte", {
      description: "da fonte",
      priority: 4,
      dueAt: "2099-05-01",
    });
    const later = await s.task("Depois", { description: "da segunda" });
    const target = await s.task("Alvo", { description: "do alvo" });
    await mergeOk(s.asGabriel, source.id, target.id);
    await mergeOk(s.asGabriel, later.id, target.id);
    const withBoth = (await readTask(s.asGabriel, target.id)).description;
    expect(
      (await patchTask(s.asGabriel, target.id, { priority: 2 })).status,
    ).toBe(200);

    const { kept } = await okJson<{ task: Merged; kept: string[] }>(
      await unmerge(s.asGabriel, source.id),
    );
    expect(kept.sort()).toEqual(["description", "priority"]);
    const now = await readTask(s.asGabriel, target.id);
    expect(now.priority).toBe(2);
    // NOTE: the second merge's section is still there, and so is the first's, inside the text.
    expect(now.description).toBe(withBoth);
    // NOTE: the dates nobody touched go back.
    expect(now.dueAt).toBeNull();
  });

  test("a target with one date takes the other alone when it keeps the order and the same kind of day, and the undo takes it back (bug: a start or due date the target lacked left empty)", async () => {
    const s = await scene();
    const target = await s.task("Alvo", {
      dueAt: "2099-02-03T09:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const source = await s.task("Fonte", {
      startAt: "2099-02-01T09:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const answer = await mergeOk(s.asGabriel, source.id, target.id);
    expect(answer.moved.fieldsFilled).toEqual(["startAt"]);
    expect([answer.task.startAt, answer.task.dueAt]).toEqual([
      "2099-02-01T09:00:00-03:00",
      "2099-02-03T09:00:00-03:00",
    ]);
    const { kept } = await okJson<{ task: Merged; kept: string[] }>(
      await unmerge(s.asGabriel, source.id),
    );
    expect(kept).toEqual([]);
    const back = await readTask(s.asGabriel, target.id);
    expect([back.startAt, back.dueAt]).toEqual([
      null,
      "2099-02-03T09:00:00-03:00",
    ]);

    // NOTE: a due date the source has is taken by a target with only a start, and kept by the undo
    // once someone changed it.
    const starts = await s.task("Só início", {
      startAt: "2099-04-01T09:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const due = await s.task("Com vencimento", {
      dueAt: "2099-04-05T18:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const filled = await mergeOk(s.asGabriel, due.id, starts.id);
    expect(filled.moved.fieldsFilled).toEqual(["dueAt"]);
    expect(filled.task.dueAt).toBe("2099-04-05T18:00:00-03:00");
    expect(
      (
        await patchTask(s.asGabriel, starts.id, {
          dueAt: "2099-04-06T18:00:00-03:00",
        })
      ).status,
    ).toBe(200);
    const undone = await okJson<{ task: Merged; kept: string[] }>(
      await unmerge(s.asGabriel, due.id),
    );
    expect(undone.kept).toEqual(["dates"]);
    expect((await readTask(s.asGabriel, starts.id)).dueAt).toBe(
      "2099-04-06T18:00:00-03:00",
    );

    // NOTE: a start after the target's due date, or a whole day against a time, is not taken.
    const early = await s.task("Vence cedo", {
      dueAt: "2099-06-01T09:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const late = await s.task("Começa tarde", {
      startAt: "2099-06-02T09:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    expect(
      (await mergeOk(s.asGabriel, late.id, early.id)).moved.fieldsFilled,
    ).toEqual([]);
    const timed = await s.task("Com hora", {
      dueAt: "2099-07-03T09:00:00-03:00",
      timezone: "America/Sao_Paulo",
    });
    const day = await s.task("Dia inteiro", { startAt: "2099-07-01" });
    const mixed = await mergeOk(s.asGabriel, day.id, timed.id);
    expect(mixed.moved.fieldsFilled).toEqual([]);
    expect(mixed.task.startAt).toBeNull();
  });

  test("the undo keeps an assignee, label or follower that was removed and added again since (bug: an undo deleting a later, deliberate change)", async () => {
    const s = await scene();
    const label = await createLabel(s.asGabriel, { title: "safari" });
    const source = await s.task("Fonte", {
      assigneeIds: [s.lucas.id.toString()],
      labelIds: [label.id],
    });
    expect((await subscribe(s.asAna, source.id)).status).toBeLessThan(300);
    const target = await s.task("Alvo");
    await mergeOk(s.asGabriel, source.id, target.id);
    const targetId = await dbId(target.id);
    expect(
      await prisma.entitySubscription.count({
        where: { entityType: "TASK", entityId: targetId, userId: s.ana.id },
      }),
    ).toBe(1);
    for (const body of [
      { assigneeIds: [], labelIds: [] },
      { assigneeIds: [s.lucas.id.toString()], labelIds: [label.id] },
    ]) {
      expect((await patchTask(s.asGabriel, target.id, body)).status).toBe(200);
    }
    expect((await unsubscribe(s.asAna, target.id)).status).toBeLessThan(300);
    expect((await subscribe(s.asAna, target.id)).status).toBeLessThan(300);

    const { kept } = await okJson<{ task: Merged; kept: string[] }>(
      await unmerge(s.asGabriel, source.id),
    );
    expect(kept.sort()).toEqual(["assignees", "labels", "subscribers"]);
    const now = await readTask(s.asGabriel, target.id);
    expect(now.assignees.map((a) => a.handle)).toEqual(["lucas"]);
    expect(now.labels.map((l) => l.title)).toEqual(["safari"]);
    expect(
      await prisma.entitySubscription.count({
        where: { entityType: "TASK", entityId: targetId, userId: s.ana.id },
      }),
    ).toBe(1);
  });

  test("the undo is refused with 409 undo_conflict, writing nothing, when a linked task was merged since or a link the merge wrote is gone (bug: a link restored to a redirect, or left dangling)", async () => {
    const s = await scene();
    const a = await s.task("A");
    const x = await s.task("X");
    const c = await s.task("C");
    const d = await s.task("D");
    await okJson(
      await postLink(s.asGabriel, a.id, { toTaskId: x.id, kind: "RELATED" }),
      201,
    );
    await mergeOk(s.asGabriel, a.id, c.id);
    await mergeOk(s.asGabriel, x.id, d.id);
    const before = await rowCounts();
    const body = await refusal(await unmerge(s.asGabriel, a.id), 409);
    expect(body.code).toBe("undo_conflict");
    expect(await rowCounts()).toEqual(before);

    const e = await s.task("E");
    const y = await s.task("Y");
    const f = await s.task("F");
    await okJson(
      await postLink(s.asGabriel, e.id, { toTaskId: y.id, kind: "BLOCKS" }),
      201,
    );
    await mergeOk(s.asGabriel, e.id, f.id);
    const [onF] = await linksOf(f.id);
    if (!onF) throw new Error("the merge wrote no link");
    expect(
      (
        await api(`${TASKS}/${f.id}/links/${onF.id}`, {
          method: "DELETE",
          headers: s.asGabriel,
        })
      ).status,
    ).toBeLessThan(300);
    const second = await refusal(await unmerge(s.asGabriel, e.id), 409);
    expect(second.code).toBe("undo_conflict");
    expect(((await readTask(s.asGabriel, e.id)) as Merged).merged).toBe(true);
  });

  test("an undo that carries what was written on the target to more people needs the target project's owner or an admin (bug: a private reply leaked back into a public task)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [s.lucas.id.toString()],
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const source = await createTask(s.asLucas, {
      title: "Pública",
      projectId: open.id,
    });
    const target = await createTask(s.asLucas, {
      title: "Privada",
      projectId: secret.id,
    });
    const root = await okJson<{ id: string }>(
      await postTaskComment(s.asLucas, source.id, { body: "na pública" }),
      201,
    );
    await mergeOk(s.asLucas, source.id, target.id);
    await okJson(
      await json(
        `/api/v1/comments/${root.id}/replies`,
        "POST",
        { body: "resposta privada" },
        s.asGabriel,
      ),
      201,
    );
    expect((await unmerge(s.asLucas, source.id)).status).toBe(403);
    expect(((await readTask(s.asLucas, source.id)) as Merged).merged).toBe(
      true,
    );
    await okJson(await unmerge(s.asGabriel, source.id));

    // NOTE: with nothing written on the target since, the undo shows nobody anything new.
    const again = await createTask(s.asLucas, {
      title: "Outra pública",
      projectId: open.id,
    });
    const into = await createTask(s.asLucas, {
      title: "Outra privada",
      projectId: secret.id,
    });
    await okJson(
      await postTaskComment(s.asLucas, again.id, { body: "só isso" }),
      201,
    );
    await mergeOk(s.asLucas, again.id, into.id);
    await okJson(await unmerge(s.asLucas, again.id));
  });

  test("an undo is held to the same rule when what changed on the target since is a reaction, a file or a moved reminder or agent session (bug: a private reaction or recipient read on the public task)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [s.lucas.id.toString()],
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const cases: Array<
      [
        string,
        (ids: {
          source: string;
          target: string;
          root: string;
          reminder: string;
          session: bigint;
        }) => Promise<unknown>,
      ]
    > = [
      [
        "reaction",
        async ({ root }) => okJson(await reactTo(s.asGabriel, root, "👍")),
      ],
      [
        "file",
        async ({ root, target }) =>
          prisma.attachment.create({
            data: {
              orgId: 1n,
              taskId: await dbId(target),
              commentId: BigInt(root),
              uploadedVia: "WEB",
              storageKey: `merge-${root}`,
              fileName: "privado.txt",
              contentType: "text/plain",
              size: 1,
              status: "READY",
              completedAt: new Date(),
            },
          }),
      ],
      [
        "recipient",
        async ({ target, reminder }) =>
          okJson(
            await json(
              `${TASKS}/${target}/reminders/${reminder}`,
              "PATCH",
              { userId: s.gabriel.id.toString() },
              s.asLucas,
            ),
          ),
      ],
      [
        "time",
        async ({ target, reminder }) =>
          okJson(
            await json(
              `${TASKS}/${target}/reminders/${reminder}`,
              "PATCH",
              { remindAt: "2099-03-01T12:00:00Z" },
              s.asLucas,
            ),
          ),
      ],
      [
        "session",
        ({ session }) =>
          prisma.agentSession.update({
            where: { id: session },
            data: { lastSeenAt: new Date(Date.now() + 60_000) },
          }),
      ],
    ];
    for (const [name, change] of cases) {
      const source = await createTask(s.asLucas, {
        title: `Pública ${name}`,
        projectId: open.id,
      });
      const target = await createTask(s.asLucas, {
        title: `Privada ${name}`,
        projectId: secret.id,
      });
      const root = await okJson<{ id: string }>(
        await postTaskComment(s.asLucas, source.id, { body: "na pública" }),
        201,
      );
      const reminder = await okJson<{ id: string }>(
        await json(
          `${TASKS}/${source.id}/reminders`,
          "POST",
          { remindAt: "2099-02-01T12:00:00Z" },
          s.asLucas,
        ),
        201,
      );
      const session = await prisma.agentSession.create({
        data: {
          orgId: 1n,
          ownerId: s.lucas.id,
          agentId: s.lucas.id,
          taskId: await dbId(source.id),
          client: "claude-code",
          sessionId: `merge-${name}`,
        },
      });
      await mergeOk(s.asLucas, source.id, target.id);
      await change({
        source: source.id,
        target: target.id,
        root: root.id,
        reminder: reminder.id,
        session: session.id,
      });
      expect(`${name} ${(await unmerge(s.asLucas, source.id)).status}`).toBe(
        `${name} 403`,
      );
      await okJson(await unmerge(s.asGabriel, source.id));
    }
  });

  test("an edit of a moved comment committed while the undo runs is seen by its audience check (bug: a private edit carried to the public task between the check and the move)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [s.lucas.id.toString()],
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const source = await createTask(s.asLucas, {
      title: "Pública",
      projectId: open.id,
    });
    const target = await createTask(s.asLucas, {
      title: "Privada",
      projectId: secret.id,
    });
    const root = await okJson<{ id: string }>(
      await postTaskComment(s.asLucas, source.id, { body: "na pública" }),
      201,
    );
    await mergeOk(s.asLucas, source.id, target.id);
    const holder = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "comments" WHERE "id" = ${BigInt(root.id)} FOR UPDATE`;
      await tx.comment.update({
        where: { id: BigInt(root.id) },
        data: { body: "texto privado", editedAt: new Date() },
      });
    });
    await holder.held;
    const undo = unmerge(s.asLucas, source.id);
    await waitForLockWaiters(1);
    holder.release();
    await holder.done;
    expect((await undo).status).toBe(403);
    const comment = await prisma.comment.findUniqueOrThrow({
      where: { id: BigInt(root.id) },
      select: { entityId: true },
    });
    expect(comment.entityId).toBe(await dbId(target.id));
  });

  test("a merge replayed by a narrower credential, over REST and MCP and for the preview, keeps the counts and lists only the partner tasks it sees (bug: a private partner's number read through the ledger)", async () => {
    const s = await scene();
    const hidden = await createProject(s.asLucas, {
      title: "Só do Lucas",
      isPrivate: true,
    });
    const cookie = await sessionCookieFor(s.admin);
    const wide = (
      await createKeyByCookie(cookie, {
        name: "wide",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      })
    ).token;
    const narrow = (
      await createKeyByCookie(cookie, {
        name: "narrow",
        scopes: ["read", "write"],
      })
    ).token;
    const asWide = { Authorization: `Bearer ${wide}` };
    const asNarrow = { Authorization: `Bearer ${narrow}` };
    for (const via of ["rest", "mcp", "preview"]) {
      const source = await s.task(`Fonte ${via}`);
      const target = await s.task(`Alvo ${via}`);
      const child = await createTask(s.asLucas, {
        title: `Filha ${via}`,
        projectId: hidden.id,
      });
      const other = await createTask(s.asLucas, {
        title: `Outra ${via}`,
        projectId: hidden.id,
      });
      await okJson(
        await postLink(s.asLucas, child.id, {
          toTaskId: source.id,
          kind: "SUBTASK_OF",
        }),
        201,
      );
      await okJson(
        await postLink(s.asLucas, source.id, {
          toTaskId: other.id,
          kind: "BLOCKS",
        }),
        201,
      );
      type Summary = {
        subtasks: { count: number; ids: string[] };
        linksRepointed: { count: number; items: Array<{ taskId: string }> };
      };
      const shown = (moved: Summary) => ({
        subtasks: [moved.subtasks.count, moved.subtasks.ids],
        links: [
          moved.linksRepointed.count,
          moved.linksRepointed.items.map((item) => item.taskId),
        ],
      });
      let first: Summary;
      let again: Summary;
      if (via === "rest") {
        const call = (headers: Headers) =>
          json(
            `${TASKS}/${source.id}/merge`,
            "POST",
            { intoId: target.id },
            { ...headers, "Idempotency-Key": `merge-${via}` },
          );
        first = (await okJson<MergeAnswer>(await call(asWide))).moved;
        again = (await okJson<MergeAnswer>(await call(asNarrow))).moved;
      } else {
        const args = {
          taskId: source.id,
          intoId: target.id,
          idempotencyKey: `merge-${via}`,
          ...(via === "preview" ? { dryRun: true } : {}),
        };
        const key = via === "preview" ? "moves" : "moved";
        first = (
          await toolData<Record<string, Summary>>(wide, "task_merge", args)
        )[key] as Summary;
        again = (
          await toolData<Record<string, Summary>>(narrow, "task_merge", args)
        )[key] as Summary;
      }
      expect(shown(first)).toEqual({
        subtasks: [1, [child.id]],
        links: [2, [child.id, other.id]],
      });
      expect(shown(again)).toEqual({ subtasks: [1, []], links: [2, []] });
    }
  });

  test("an edit of a moved comment refreshes only the notifications about the task it is on now (bug: a follower of the public task reading the private edit)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const source = await s.task("Pública");
    const target = await createTask(s.asGabriel, {
      title: "Privada",
      projectId: secret.id,
    });
    expect((await subscribe(s.asAna, source.id)).status).toBeLessThan(300);
    const written = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, source.id, { body: "texto aberto" }),
      201,
    );
    await dispatch();
    const ofAna = () =>
      prisma.notification.findMany({
        where: { userId: s.ana.id, kind: "comment" },
        select: { channel: true, payload: true },
      });
    expect(
      (await ofAna()).map((n) => (n.payload as { excerpt: string }).excerpt),
    ).toContain("texto aberto");

    await mergeOk(s.asGabriel, source.id, target.id);
    await okJson(
      await json(
        `/api/v1/comments/${written.id}`,
        "PATCH",
        { body: "texto secreto" },
        s.asGabriel,
      ),
    );
    await dispatch();
    await dispatch();
    const excerpts = (await ofAna()).map(
      (n) => (n.payload as { excerpt: string }).excerpt,
    );
    expect(excerpts.length).toBeGreaterThan(0);
    expect(excerpts.some((text) => text.includes("secreto"))).toBe(false);
  });

  test("a linked task's news leaves out a comment an undo carried to another task (bug: a reply's private edit read through a public link)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const source = await createTask(s.asGabriel, {
      title: "Privada",
      projectId: secret.id,
    });
    const target = await s.task("Pública");
    const reader = await s.task("Leitora");
    const root = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, source.id, { body: "raiz" }),
      201,
    );
    await mergeOk(s.asGabriel, source.id, target.id);
    await okJson(
      await postLink(s.asGabriel, reader.id, {
        toTaskId: target.id,
        kind: "RELATED",
      }),
      201,
    );
    await patchTask(s.asAna, reader.id, { priority: 1 });
    const reply = await okJson<{ id: string }>(
      await json(
        `/api/v1/comments/${root.id}/replies`,
        "POST",
        { body: "resposta" },
        s.asGabriel,
      ),
      201,
    );
    await okJson(await unmerge(s.asGabriel, source.id));
    await okJson(
      await json(
        `/api/v1/comments/${reply.id}`,
        "PATCH",
        { body: "resposta secreta" },
        s.asGabriel,
      ),
    );
    const read = (await readTask(s.asAna, reader.id)) as unknown as {
      links: Array<{
        task: { id: string; news?: { comments: Array<{ body: string }> } };
      }>;
    };
    const bodies =
      read.links
        .find((link) => link.task.id === target.id)
        ?.task.news?.comments.map((c) => c.body) ?? [];
    expect(bodies.some((body) => body.includes("resposta"))).toBe(false);
  });

  test("a batch reorder refuses a merged task with 409 (bug: a redirect completed through the board)", async () => {
    const s = await scene();
    const source = await s.task("Fonte");
    const target = await s.task("Alvo");
    const other = await s.task("Outra");
    await mergeOk(s.asGabriel, source.id, target.id);
    const done = (await listStatuses(s.asGabriel)).find(
      (x) => x.category === "DONE",
    );
    if (!done) throw new Error("no DONE status");
    const res = await json(
      `${TASKS}/reorder`,
      "POST",
      { ids: [source.id, other.id], statusId: done.id },
      s.asGabriel,
    );
    expect(res.status).toBe(409);
    const row = await prisma.task.findUniqueOrThrow({
      where: { id: await dbId(source.id) },
      select: { doneAt: true },
    });
    expect(row.doneAt).toBeNull();
  });

  test("a redirect sent on by a later merge names the task it pointed at by its number (bug: an internal id on the wire)", async () => {
    const s = await scene();
    // NOTE: organization 1's numbers are its ids (assign_task_number): these three are numbered apart
    // from their ids, as in any other organization, so an id answered as a number shows.
    const tasks = [await s.task("A"), await s.task("B"), await s.task("C")];
    const numbers: string[] = [];
    for (const task of tasks) {
      const [row] = await prisma.$queryRaw<Array<{ number: bigint }>>`
        UPDATE "tasks" SET "number" = "number" + 700 WHERE "org_id" = 1 AND "number" = ${BigInt(task.id)}
        RETURNING "number"`;
      numbers.push(String(row?.number));
    }
    const [na, nb, nc] = numbers as [string, string, string];
    expect((await dbId(nb)).toString()).not.toBe(nb);
    await mergeOk(s.asGabriel, na, nb);
    await mergeOk(s.asGabriel, nb, nc);
    const page = await okJson<{
      data: Array<{ action: string; meta: Record<string, unknown> | null }>;
    }>(await api(`${TASKS}/${na}/activity`, { headers: s.asGabriel }));
    const sent = page.data.find(
      (row) => row.action === "task.merged" && row.meta?.retargetedFrom,
    );
    expect(sent?.meta?.retargetedFrom).toBe(nb);
  });

  test("a task's history and /changes name a task a merge points at only to a reader who sees it (bug: a private task's number read through a public task's activity)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const open = await createProject(s.asGabriel, { title: "Aberto" });
    const inOpen = (title: string) =>
      createTask(s.asGabriel, { title, projectId: open.id });
    const inSecret = (title: string) =>
      createTask(s.asGabriel, { title, projectId: secret.id });
    const a = await inOpen("A pública");
    const b = await inSecret("B privada");
    const c = await inOpen("C pública");
    const p = await inSecret("P privada");
    const q = await inOpen("Q pública");
    await mergeOk(s.asGabriel, a.id, b.id);
    await mergeOk(s.asGabriel, b.id, c.id);
    await mergeOk(s.asGabriel, p.id, q.id);

    type Row = {
      action: string;
      entityId: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
      meta: Record<string, unknown> | null;
    };
    const named = (rows: Row[]) =>
      rows
        .filter(
          (row) =>
            (row.entityId === a.id || row.entityId === q.id) &&
            row.action.startsWith("task.merged"),
        )
        .map((row) => ({
          on: row.entityId,
          action: row.action,
          before: row.before?.mergedIntoId,
          after: row.after?.mergedIntoId,
          intoId: row.meta?.intoId,
          sourceId: row.meta?.sourceId,
          sourceNumber: row.meta?.sourceNumber,
          retargetedFrom: row.meta?.retargetedFrom,
        }))
        .sort((x, y) =>
          `${x.on} ${x.action} ${x.intoId === undefined}`.localeCompare(
            `${y.on} ${y.action} ${y.intoId === undefined}`,
          ),
        );
    const history = async (headers: Headers) => [
      ...(
        await okJson<{ data: Row[] }>(
          await api(`${TASKS}/${a.id}/activity`, { headers }),
        )
      ).data.map((row) => ({ ...row, entityId: a.id })),
      ...(
        await okJson<{ data: Row[] }>(
          await api(`${TASKS}/${q.id}/activity`, { headers }),
        )
      ).data.map((row) => ({ ...row, entityId: q.id })),
    ];
    const expected = (hidden: boolean) =>
      [
        {
          on: a.id,
          action: "task.merged",
          before: hidden ? null : b.id,
          after: c.id,
          intoId: undefined,
          sourceId: undefined,
          sourceNumber: undefined,
          retargetedFrom: hidden ? null : b.id,
        },
        {
          on: a.id,
          action: "task.merged",
          before: null,
          after: hidden ? null : b.id,
          intoId: hidden ? null : b.id,
          sourceId: undefined,
          sourceNumber: undefined,
          retargetedFrom: undefined,
        },
        {
          on: q.id,
          action: "task.merged_here",
          before: undefined,
          after: undefined,
          intoId: undefined,
          sourceId: hidden ? null : p.id,
          sourceNumber: hidden ? null : p.id,
          retargetedFrom: undefined,
        },
      ].sort((x, y) =>
        `${x.on} ${x.action} ${x.intoId === undefined}`.localeCompare(
          `${y.on} ${y.action} ${y.intoId === undefined}`,
        ),
      );
    expect(named(await history(s.asGabriel))).toEqual(expected(false));
    expect(named(await history(s.asAna))).toEqual(expected(true));
    await ageChanges();
    expect(named(await changesFor(s.asAna))).toEqual(expected(true));
  });

  test("an edit dispatched late refreshes the excerpt with the comment as it is now, never with the edit's own text (bug: a private edit read once the comment came back)", async () => {
    const s = await scene();
    const secret = await createProject(s.asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const source = await s.task("Pública");
    const target = await createTask(s.asGabriel, {
      title: "Privada",
      projectId: secret.id,
    });
    expect((await subscribe(s.asAna, source.id)).status).toBeLessThan(300);
    const written = await okJson<{ id: string }>(
      await postTaskComment(s.asGabriel, source.id, { body: "texto aberto" }),
      201,
    );
    await dispatch();
    await mergeOk(s.asGabriel, source.id, target.id);
    const edit = (body: string) =>
      json(`/api/v1/comments/${written.id}`, "PATCH", { body }, s.asGabriel);
    await okJson(await edit("texto secreto"));
    await okJson(await unmerge(s.asGabriel, source.id));
    await okJson(await edit("texto redigido"));

    // NOTE: the private edit's activity, read by a pass that ends before the later one (a dispatch
    // segment ending between them).
    const [privateEdit] = await prisma.activity.findMany({
      where: {
        action: "comment.updated",
        meta: { path: ["commentId"], equals: written.id },
      },
      orderBy: { id: "asc" },
    });
    if (!privateEdit) throw new Error("no comment.updated activity");
    await prisma.$transaction((tx) =>
      retractCommentNotifications(tx as never, [privateEdit]),
    );
    const excerpts = (
      await prisma.notification.findMany({
        where: { userId: s.ana.id, kind: "comment" },
        select: { payload: true },
      })
    ).map((n) => (n.payload as { excerpt: string }).excerpt);
    expect(excerpts.length).toBeGreaterThan(0);
    expect(excerpts.some((text) => text.includes("secreto"))).toBe(false);
    expect(excerpts).toContain("texto redigido");
  });
});
