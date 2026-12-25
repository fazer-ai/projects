import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  claimBatch,
  jobHandlerFor,
} from "@/api/features/core/jobs/jobs.service";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { registerAppJobs } from "@/api/jobs";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { restoreClock, setClock } from "./helpers/clock";
import { people } from "./helpers/collaboration";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import { createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#738. A reminder is changed in place: it keeps its id, its job moves with
// it in the same transaction, and the change is recorded with what it was and what it became.

cleanJobsBetweenTests();

beforeAll(() => {
  registerAppJobs();
});

// NOTE: the fixtures are dated; the API reads its own clock for "in the future" and `nextFireAt`.
beforeEach(() => setClock(new Date("2026-11-17T12:00:00Z")));
afterEach(() => restoreClock());

type ReminderView = {
  id: string;
  kind: "ABSOLUTE" | "RELATIVE";
  remindAt: string | null;
  relativeTo: "DUE" | "START" | null;
  relativeSeconds: number | null;
  nextFireAt: string | null;
  notFiringBecause: string | null;
  user: { id: string };
};

const jobs = () =>
  prisma.job.findMany({
    where: { kind: "reminder_fire" },
    orderBy: { id: "asc" },
    select: { dedupeKey: true, status: true, runAt: true },
  });

async function tick(now: Date) {
  for (let i = 0; i < 10; i++) {
    const summary = await runTickOnce({ now, ttlMs: 60_000 });
    if (summary.claimed === 0 && summary.reaped === 0) return;
  }
}

async function setUp() {
  const who = await people();
  const task = await createTask(who.asLucas, {
    title: "Entregar o relatório",
    dueAt: "2026-12-01T10:00:00-03:00",
    startAt: "2026-11-28T10:00:00-03:00",
  });
  const path = `/api/v1/tasks/${task.id}/reminders`;
  const reminder = await okJson<ReminderView>(
    await json(
      path,
      "POST",
      { relativeTo: "DUE", relativeSeconds: -3600 },
      who.asLucas,
    ),
    201,
  );
  return { ...who, task, path, reminder };
}

const patch = (
  path: string,
  id: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
) => json(`${path}/${id}`, "PATCH", body, headers);

describeIntegration("changing a reminder", () => {
  test("moving it keeps its id, moves its job and never fires at the old moment", async () => {
    const { lucas, path, reminder, asLucas } = await setUp();
    const [before] = await jobs();
    expect(before?.runAt.toISOString()).toBe("2026-12-01T12:00:00.000Z");
    const changed = await okJson<ReminderView>(
      await patch(path, reminder.id, { relativeSeconds: -86_400 }, asLucas),
    );
    expect(changed.id).toBe(reminder.id);
    expect(changed.relativeTo).toBe("DUE");
    expect(changed.nextFireAt).toBe("2026-11-30T13:00:00.000Z");
    // NOTE: the anchor (the due date) did not move, so the job's key is the same one, re-planned at
    // the new moment; nothing is left pending at the old one.
    const after = await jobs();
    expect(
      after
        .filter((j) => j.status === "PENDING")
        .map((j) => j.runAt.toISOString()),
    ).toEqual(["2026-11-30T13:00:00.000Z"]);
    await tick(new Date("2026-12-01T12:00:00Z"));
    const notes = await prisma.notification.findMany({
      where: { userId: lucas.id, kind: "reminder" },
    });
    expect(notes).toHaveLength(1);
  });

  test("switching shape replaces the other shape's fields, and the anchor can change alone", async () => {
    const { path, reminder, asLucas } = await setUp();
    const absolute = await okJson<ReminderView>(
      await patch(
        path,
        reminder.id,
        { remindAt: "2026-11-29T08:30:00-03:00" },
        asLucas,
      ),
    );
    expect(absolute).toMatchObject({
      id: reminder.id,
      kind: "ABSOLUTE",
      remindAt: "2026-11-29T11:30:00.000Z",
      relativeTo: null,
      relativeSeconds: null,
      nextFireAt: "2026-11-29T11:30:00.000Z",
    });
    expect(
      (await jobs())
        .filter((j) => j.status === "PENDING")
        .map((j) => j.runAt.toISOString()),
    ).toEqual(["2026-11-29T11:30:00.000Z"]);
    // NOTE: back to relative, half the shape is not enough when it was absolute.
    const half = await patch(
      path,
      reminder.id,
      { relativeTo: "START" },
      asLucas,
    );
    expect(half.status).toBe(422);
    expect(((await half.json()) as { code: string }).code).toBe(
      "reminder_shape",
    );
    const relative = await okJson<ReminderView>(
      await patch(
        path,
        reminder.id,
        { relativeTo: "START", relativeSeconds: 0 },
        asLucas,
      ),
    );
    expect(relative).toMatchObject({
      kind: "RELATIVE",
      remindAt: null,
      relativeTo: "START",
      relativeSeconds: 0,
      nextFireAt: "2026-11-28T13:00:00.000Z",
    });
    const anchorOnly = await okJson<ReminderView>(
      await patch(path, reminder.id, { relativeTo: "DUE" }, asLucas),
    );
    expect(anchorOnly.relativeSeconds).toBe(0);
    expect(anchorOnly.nextFireAt).toBe("2026-12-01T13:00:00.000Z");
  });

  test("an occurrence that already fired does not fire again when moved back to it", async () => {
    const { lucas, path, reminder, asLucas } = await setUp();
    await tick(new Date("2026-12-01T12:00:00Z"));
    expect(
      await prisma.notification.count({
        where: { userId: lucas.id, kind: "reminder" },
      }),
    ).toBe(1);
    // NOTE: the due date's occurrence was reminded. Moving the offset, and back, keeps that key DONE.
    await okJson(
      await patch(path, reminder.id, { relativeSeconds: -7200 }, asLucas),
    );
    await okJson(
      await patch(path, reminder.id, { relativeSeconds: -3600 }, asLucas),
    );
    const keyed = (await jobs()).filter((j) => j.status === "PENDING");
    expect(keyed).toHaveLength(0);
    await tick(new Date("2026-12-01T13:00:00Z"));
    expect(
      await prisma.notification.count({
        where: { userId: lucas.id, kind: "reminder" },
      }),
    ).toBe(1);
  });

  test("records reminder.updated with before and after, and a body that changes nothing writes nothing", async () => {
    const { lucas, task, path, reminder, asLucas } = await setUp();
    await okJson(
      await patch(path, reminder.id, { relativeSeconds: -900 }, asLucas),
    );
    const rows = await prisma.activity.findMany({
      where: { action: "reminder.updated" },
      select: { before: true, after: true, meta: true, actorId: true },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: lucas.id,
      before: { kind: "RELATIVE", relativeTo: "DUE", relativeSeconds: -3600 },
      after: { kind: "RELATIVE", relativeTo: "DUE", relativeSeconds: -900 },
      meta: { reminderId: reminder.id },
    });
    for (const body of [
      {},
      { relativeSeconds: -900 },
      { userId: lucas.id.toString() },
    ]) {
      const same = await okJson<ReminderView>(
        await patch(path, reminder.id, body, asLucas),
      );
      expect(same.relativeSeconds).toBe(-900);
    }
    expect(
      await prisma.activity.count({ where: { action: "reminder.updated" } }),
    ).toBe(1);
    const feed = await okJson<{ data: Array<{ action: string }> }>(
      await api(`/api/v1/tasks/${task.id}/activity`, { headers: asLucas }),
    );
    expect(feed.data.map((a) => a.action)).toContain("reminder.updated");
  });

  test("who is reminded changes, and is checked like the add's", async () => {
    const { gabriel, ana, path, reminder, asLucas, asGabriel } = await setUp();
    // NOTE: Lucas's task is in his project, which Ana cannot see.
    const refused = await patch(
      path,
      reminder.id,
      { userId: ana.id.toString() },
      asLucas,
    );
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { code: string }).code).toBe(
      "reminder_recipient",
    );
    expect(
      (await patch(path, reminder.id, { relativeSeconds: -60 }, asGabriel))
        .status,
    ).toBe(404);
    void gabriel;
  });

  test("an absolute reminder in the past refuses only a move, not a change of person", async () => {
    const { path, reminder, asLucas } = await setUp();
    const past = await patch(
      path,
      reminder.id,
      { remindAt: "2020-01-01T09:00:00-03:00" },
      asLucas,
    );
    expect(past.status).toBe(422);
    expect(((await past.json()) as { code: string }).code).toBe(
      "reminder_in_past",
    );
    const offset = await patch(
      path,
      reminder.id,
      { relativeSeconds: 400 * 86_400 },
      asLucas,
    );
    expect(((await offset.json()) as { code: string }).code).toBe(
      "reminder_offset",
    );
    const wrong = await patch(
      path,
      "999999",
      { relativeSeconds: -60 },
      asLucas,
    );
    expect(wrong.status).toBe(404);
  });

  test("the same Idempotency-Key replays the first answer and writes once", async () => {
    const { path, reminder, asLucas } = await setUp();
    const headers = { ...asLucas, "Idempotency-Key": "lembrete-738-1" };
    const first = await okJson<ReminderView>(
      await patch(path, reminder.id, { relativeSeconds: -1800 }, headers),
    );
    const again = await okJson<ReminderView>(
      await patch(path, reminder.id, { relativeSeconds: -1800 }, headers),
    );
    expect(again).toEqual(first);
    expect(
      await prisma.activity.count({ where: { action: "reminder.updated" } }),
    ).toBe(1);
  });

  test("task_reminder_update answers before and after, and refuses a rule with its code", async () => {
    const { task, reminder, asLucas } = await setUp();
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const result = await toolData<{
      before: ReminderView;
      after: ReminderView;
    }>(key.token, "task_reminder_update", {
      taskId: `#${task.id}`,
      reminderId: reminder.id,
      relativeSeconds: -86_400,
    });
    expect(result.before.relativeSeconds).toBe(-3600);
    expect(result.after).toMatchObject({
      id: reminder.id,
      relativeSeconds: -86_400,
      nextFireAt: "2026-11-30T13:00:00.000Z",
    });
    const refused = await toolError(key.token, "task_reminder_update", {
      taskId: `#${task.id}`,
      reminderId: reminder.id,
      remindAt: "2020-01-01T09:00:00-03:00",
    });
    expect(refused.message).toContain("remindAt");
    const missing = await toolError(key.token, "task_reminder_update", {
      taskId: `#${task.id}`,
      reminderId: "999999",
      relativeSeconds: -60,
    });
    expect(missing.code).toBe("not_found");
  });
  test("every reminder write tells the task's audience once, after its commit, so an open panel follows it", async () => {
    const { task, path, reminder, asLucas } = await setUp();
    const events: Array<{ type: string; taskId: string; action: string }> = [];
    setPublisher((_topic, data) => {
      events.push(JSON.parse(data));
    });
    try {
      await okJson(
        await patch(path, reminder.id, { relativeSeconds: -60 }, asLucas),
      );
      const added = await okJson<ReminderView>(
        await json(
          path,
          "POST",
          { relativeTo: "DUE", relativeSeconds: 0 },
          asLucas,
        ),
        201,
      );
      await okJson(
        await api(`${path}/${added.id}`, {
          method: "DELETE",
          headers: asLucas,
        }),
      );
      // NOTE: a body that changes nothing tells nobody.
      await okJson(await patch(path, reminder.id, {}, asLucas));
    } finally {
      setPublisher(() => undefined);
    }
    const about = events.filter(
      (e) => e.type === "tasks.changed" && e.taskId === task.id,
    );
    expect(about.map((e) => e.action)).toEqual([
      "updated",
      "updated",
      "updated",
    ]);
  });
  test("a run claimed before the reminder moved later does not remind at the old moment", async () => {
    const { lucas, path, reminder, asLucas } = await setUp();
    const old = new Date("2026-12-01T12:00:00Z");
    // NOTE: a process claims the job at the old moment and only gets to run it after the move.
    const [claimed] = await claimBatch(1, { now: old });
    expect(claimed?.kind).toBe("reminder_fire");
    await okJson(
      await patch(path, reminder.id, { relativeSeconds: 0 }, asLucas),
    );
    const handler = jobHandlerFor("reminder_fire");
    if (!claimed || !handler) throw new Error("no claimed reminder job");
    await inOrganization(1n, () => handler(claimed, { now: old }));
    const count = () =>
      prisma.notification.count({
        where: { userId: lucas.id, kind: "reminder" },
      });
    expect(await count()).toBe(0);
    await tick(new Date("2026-12-01T13:00:00Z"));
    expect(await count()).toBe(1);
  });
  test("a reminder moved later within an occurrence it already reminded about says it will not fire", async () => {
    const { path, reminder, asLucas } = await setUp();
    await tick(new Date("2026-12-01T12:00:00Z"));
    const moved = await okJson<ReminderView>(
      await patch(path, reminder.id, { relativeSeconds: 0 }, asLucas),
    );
    expect(moved.nextFireAt).toBeNull();
    const listed = await okJson<{ data: ReminderView[] }>(
      await api(path, { headers: asLucas }),
    );
    expect(listed.data[0]?.nextFireAt).toBeNull();
    // NOTE: #828. The new moment is still ahead, so "past" would contradict it.
    expect(listed.data[0]?.notFiringBecause).toBe("already_fired");
    setClock(new Date("2026-12-01T13:00:00Z"));
    const later = await okJson<{ data: ReminderView[] }>(
      await api(path, { headers: asLucas }),
    );
    expect(later.data[0]?.notFiringBecause).toBe("past");
  });
  test("the list says why each reminder will not fire, and nothing for the one that will", async () => {
    const { task, path, reminder, asLucas } = await setUp();
    const reasons = async () => {
      const listed = await okJson<{ data: ReminderView[] }>(
        await api(path, { headers: asLucas }),
      );
      return Object.fromEntries(
        listed.data.map((r) => [r.id, r.notFiringBecause]),
      );
    };
    const add = async (body: Record<string, unknown>) =>
      (await okJson<ReminderView>(await json(path, "POST", body, asLucas), 201))
        .id;
    // NOTE: 20 days before a due date 14 days ahead: a moment gone that never reminded anyone.
    const late = await add({ relativeTo: "DUE", relativeSeconds: -1_728_000 });
    const start = await add({ relativeTo: "START", relativeSeconds: 0 });
    await okJson(
      await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { startAt: null },
        asLucas,
      ),
    );
    expect(await reasons()).toEqual({
      [reminder.id]: null,
      [late]: "past",
      [start]: "no_date",
    });
    await okJson(
      await json(`/api/v1/tasks/${task.id}/complete`, "POST", {}, asLucas),
    );
    expect(await reasons()).toEqual({
      [reminder.id]: "closed",
      [late]: "closed",
      [start]: "closed",
    });
  });
  test("a run whose claim a move earlier cancelled does not remind", async () => {
    const { lucas, path, reminder, asLucas } = await setUp();
    const old = new Date("2026-12-01T12:00:00Z");
    const [claimed] = await claimBatch(1, { now: old });
    if (!claimed) throw new Error("no claimed reminder job");
    // NOTE: moved earlier, past the claim's moment: the write cancels the claim and plans nothing.
    await okJson(
      await patch(path, reminder.id, { relativeSeconds: -7200 }, asLucas),
    );
    const handler = jobHandlerFor("reminder_fire");
    if (!handler) throw new Error("no reminder handler");
    await inOrganization(1n, () => handler(claimed, { now: old }));
    expect(
      await prisma.notification.count({
        where: { userId: lucas.id, kind: "reminder" },
      }),
    ).toBe(0);
  });
  test("moving a reminder whose job gave up plans the occurrence again", async () => {
    const { path, reminder, asLucas } = await setUp();
    await prisma.job.updateMany({
      where: { kind: "reminder_fire" },
      data: { status: "DEAD" },
    });
    const moved = await okJson<ReminderView>(
      await patch(path, reminder.id, { relativeSeconds: -7200 }, asLucas),
    );
    expect(moved.nextFireAt).toBe("2026-12-01T11:00:00.000Z");
    expect(
      (await jobs())
        .filter((j) => j.status === "PENDING")
        .map((j) => j.runAt.toISOString()),
    ).toEqual(["2026-12-01T11:00:00.000Z"]);
  });
});
