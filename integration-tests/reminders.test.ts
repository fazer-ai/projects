import { beforeAll, expect, test } from "bun:test";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import { claimBatch } from "@/api/features/core/jobs/jobs.service";
import { completeTask as completeThroughService } from "@/api/features/tasks/tasks/tasks.service";
import { registerAppJobs } from "@/api/jobs";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  holdTransaction,
  people,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import { toolData } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import { completeTask, createTask, okJson } from "./helpers/tasks";

// NOTE: Criterion 5 of fazer-ai/projects#88: a reminder fires once per occurrence, including after a
// restart between the claim and the run. Also the routes and the MCP tool.

cleanJobsBetweenTests();

beforeAll(() => {
  registerAppJobs();
});

const TTL = 60_000;

// NOTE: fazer-ai/projects#1017. The routes and the MCP tool read the real clock (a past `remindAt` is
// refused, `nextFireAt` is null once the moment passed), so the task's day is a week from today: the
// earliest reminder of the file (a day before it) stays in the future on any day the suite runs.
// One clock reading for the four days, so a midnight between two of them never spreads them apart.
const TODAY = Date.now();
const isoDay = (offsetDays: number) =>
  new Date(TODAY + offsetDays * 86_400_000).toISOString().slice(0, 10);
const DAY_BEFORE = isoDay(6);
const DAY = isoDay(7);
const DAY_AFTER = isoDay(8);
const TWO_DAYS_AFTER = isoDay(9);
const at = (iso: string) => new Date(iso);
const plus = (date: Date, ms: number) => new Date(date.getTime() + ms);

async function tick(now: Date) {
  for (let i = 0; i < 10; i++) {
    const summary = await runTickOnce({ now, ttlMs: TTL });
    if (summary.claimed === 0 && summary.reaped === 0) return;
  }
}

async function reminderJobs() {
  return prisma.job.findMany({
    where: { kind: "reminder_fire" },
    orderBy: { id: "asc" },
    select: { dedupeKey: true, status: true, runAt: true },
  });
}

const reminded = () =>
  prisma.notification.findMany({
    where: { kind: "reminder" },
    orderBy: { id: "asc" },
    select: { channel: true, payload: true },
  });

async function remindHourBefore(
  headers: Record<string, string>,
  taskId: string,
) {
  return okJson<{ id: string; nextFireAt: string | null }>(
    await json(
      `/api/v1/tasks/${taskId}/reminders`,
      "POST",
      { relativeTo: "DUE", relativeSeconds: -3600 },
      headers,
    ),
    201,
  );
}

describeIntegration("task reminders", () => {
  test("a relative reminder fires once at its moment, on the web, and never again", async () => {
    const { lucas, asLucas } = await people();
    const task = await createTask(asLucas, {
      title: "Reunião com o contador",
      dueAt: `${DAY}T10:00:00-03:00`,
    });
    const reminder = await remindHourBefore(asLucas, task.id);
    expect(reminder.nextFireAt).toBe(`${DAY}T12:00:00.000Z`);
    const fireAt = at(`${DAY}T12:00:00Z`);
    await tick(plus(fireAt, -60_000));
    expect(await prisma.notification.count()).toBe(0);
    await tick(fireAt);
    const rows = await prisma.notification.findMany({
      where: { userId: lucas.id },
      orderBy: { channel: "asc" },
    });
    expect(rows.map((row) => `${row.kind}:${row.channel}`)).toEqual([
      "reminder:WEB",
    ]);
    expect(JSON.stringify(rows[0]?.payload)).toContain(
      "Reunião com o contador",
    );
    for (const later of [plus(fireAt, 60_000), plus(fireAt, 3_600_000)]) {
      await tick(later);
    }
    expect(await prisma.notification.count()).toBe(1);
  });

  test("the roll cancels the previous occurrence's job and schedules the next one, and each occurrence fires once", async () => {
    const { asLucas } = await people();
    const task = await createTask(asLucas, {
      title: "Diária",
      dueAt: `${DAY}T10:00:00-03:00`,
    });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/recurrence`,
          "PUT",
          { spec: "daily" },
          asLucas,
        )
      ).status,
    ).toBe(200);
    await remindHourBefore(asLucas, task.id);
    const first = await reminderJobs();
    expect(first).toHaveLength(1);
    expect(first[0]?.status).toBe("PENDING");

    // NOTE: completing before the reminder fired: that occurrence's job goes, the next one's arrives.
    expect((await completeTask(asLucas, task.id)).status).toBe(200);
    const second = await reminderJobs();
    expect(second).toHaveLength(1);
    expect(second[0]?.dedupeKey).not.toBe(first[0]?.dedupeKey);
    expect(second[0]?.runAt.toISOString()).toBe(`${DAY_AFTER}T12:00:00.000Z`);

    await tick(at(`${DAY_AFTER}T12:00:00Z`));
    expect(await reminded()).toHaveLength(1);
    // NOTE: the occurrence of the 2nd was reminded; completing it schedules the 3rd, once.
    expect((await completeTask(asLucas, task.id)).status).toBe(200);
    await tick(at(`${TWO_DAYS_AFTER}T12:00:00Z`));
    await tick(at(`${TWO_DAYS_AFTER}T13:00:00Z`));
    expect(await reminded()).toHaveLength(2);
    const keys = (await reminderJobs()).map((job) => job.dedupeKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // NOTE: Codex r2 on fazer-ai/projects#92: the reminder and its task are checked in the transaction
  // that writes the notification, under share locks. A removal or a completion in flight when the
  // job runs makes the job wait for it and then see it, never notify about a reminder that is gone
  // or an occurrence that is closed.
  for (const [race, write] of [
    [
      "a removal",
      (
        tx: Parameters<Parameters<typeof holdTransaction>[0]>[0],
        ids: { reminderId: bigint; taskId: bigint },
      ) => tx.reminder.delete({ where: { id: ids.reminderId } }),
    ],
    [
      "a completion",
      (
        tx: Parameters<Parameters<typeof holdTransaction>[0]>[0],
        ids: { reminderId: bigint; taskId: bigint },
      ) =>
        tx.task.update({
          where: { id: ids.taskId },
          data: { doneAt: new Date(`${DAY}T11:59:00Z`) },
        }),
    ],
  ] as const) {
    test(`${race} in flight when the reminder fires wins: no notification`, async () => {
      const { asLucas } = await people();
      const task = await createTask(asLucas, {
        title: "Corrida",
        dueAt: `${DAY}T10:00:00-03:00`,
      });
      const reminder = await remindHourBefore(asLucas, task.id);
      const ids = { reminderId: BigInt(reminder.id), taskId: BigInt(task.id) };
      const held = holdTransaction((tx) => write(tx, ids));
      await held.held;
      const fired = runTickOnce({
        now: at(`${DAY}T12:00:00Z`),
        ttlMs: TTL,
      });
      try {
        await waitForLockWaiters(1, 3_000);
      } finally {
        held.release();
        await held.done;
      }
      await fired;
      expect(await prisma.notification.count()).toBe(0);
    });
  }

  test("a restart between the claim and the run still reminds exactly once", async () => {
    const { asLucas } = await people();
    const task = await createTask(asLucas, {
      title: "Depois do restart",
      dueAt: `${DAY}T10:00:00-03:00`,
    });
    await remindHourBefore(asLucas, task.id);
    const fireAt = at(`${DAY}T12:00:00Z`);
    // NOTE: a process claims the reminder and dies before running it.
    const [claimed] = await claimBatch(1, { now: fireAt });
    expect(claimed?.kind).toBe("reminder_fire");
    await tick(plus(fireAt, 1_000));
    expect(await reminded()).toHaveLength(0);
    // NOTE: past the claim TTL the reaper hands it back and it runs, once.
    await tick(plus(fireAt, TTL + 1_000));
    expect(await reminded()).toHaveLength(1);
    await tick(plus(fireAt, 4 * TTL));
    expect((await reminded()).map((row) => row.channel)).toEqual(["WEB"]);
  });

  test("a task write outside any caller's transaction re-plans its reminders too", async () => {
    const { lucas, asLucas } = await people();
    const task = await createTask(asLucas, {
      title: "Pelo serviço",
      dueAt: `${DAY}T10:00:00-03:00`,
    });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/recurrence`,
          "PUT",
          { spec: "daily" },
          asLucas,
        )
      ).status,
    ).toBe(200);
    await remindHourBefore(asLucas, task.id);
    const before = await reminderJobs();
    await inOrganization(1n, () =>
      completeThroughService(
        BigInt(task.id),
        {},
        {
          viewer: {
            userId: lucas.id,
            visibleAs: lucas.id,
            isAdmin: false,
            orgId: 1n,
          },
          via: "WEB",
          kind: "HUMAN",
          timezone: "America/Sao_Paulo",
        },
      ),
    );
    const after = (await reminderJobs()).filter((j) => j.status === "PENDING");
    expect(after).toHaveLength(1);
    expect(after[0]?.dedupeKey).not.toBe(before[0]?.dedupeKey);
    expect(after[0]?.runAt.toISOString()).toBe(`${DAY_AFTER}T12:00:00.000Z`);
  });

  test("the routes validate, list with the next moment, and removing cancels; the MCP tool adds the same reminder", async () => {
    const { lucas, gabriel, asLucas, asGabriel } = await people();
    const task = await createTask(asLucas, {
      title: "Com lembrete",
      dueAt: `${DAY}T10:00:00-03:00`,
    });
    const path = `/api/v1/tasks/${task.id}/reminders`;
    expect(
      (await json(path, "POST", { remindAt: "2020-01-01T00:00:00Z" }, asLucas))
        .status,
    ).toBe(422);
    expect(
      (
        await json(
          path,
          "POST",
          {
            remindAt: `${DAY}T09:00:00-03:00`,
            relativeTo: "DUE",
            relativeSeconds: -60,
          },
          asLucas,
        )
      ).status,
    ).toBe(422);
    expect(
      (await json(path, "POST", { remindAt: `${DAY}` }, asLucas)).status,
    ).toBe(422);
    // NOTE: Codex r4 on fazer-ai/projects#92: a date that does not exist is refused, never rolled
    // over (30 February is not 2 March), and nothing is created.
    for (const remindAt of [
      "2099-02-30T09:00:00-03:00",
      "2099-04-31T09:00:00Z",
      "2099-01-01T24:30:00Z",
    ]) {
      expect((await json(path, "POST", { remindAt }, asLucas)).status).toBe(
        422,
      );
    }
    expect(
      await prisma.reminder.count({
        where: { remindAt: { gte: new Date("2099-01-01T00:00:00Z") } },
      }),
    ).toBe(0);
    // NOTE: Gabriel cannot see Lucas's personal project: the task is a 404, and he cannot be named.
    expect(
      (
        await json(
          path,
          "POST",
          { remindAt: `${DAY}T09:00:00-03:00` },
          asGabriel,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await json(
          path,
          "POST",
          {
            remindAt: `${DAY}T09:00:00-03:00`,
            userId: gabriel.id.toString(),
          },
          asLucas,
        )
      ).status,
    ).toBe(422);
    const absolute = await okJson<{
      id: string;
      kind: string;
      user: { id: string };
    }>(
      await json(path, "POST", { remindAt: `${DAY}T09:00:00-03:00` }, asLucas),
      201,
    );
    expect(absolute.kind).toBe("ABSOLUTE");
    expect(absolute.user.id).toBe(lucas.id.toString());
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const viaMcp = await toolData<{
      created: { kind: string; nextFireAt: string };
    }>(key.token, "task_reminder_add", {
      taskId: `#${task.id}`,
      relativeTo: "DUE",
      relativeSeconds: -86_400,
    });
    expect(viaMcp.created.nextFireAt).toBe(`${DAY_BEFORE}T13:00:00.000Z`);
    const listed = await okJson<{
      data: Array<{ id: string; nextFireAt: string | null }>;
    }>(await api(path, { headers: asLucas }));
    expect(listed.data.map((r) => r.nextFireAt)).toEqual([
      `${DAY}T12:00:00.000Z`,
      `${DAY_BEFORE}T13:00:00.000Z`,
    ]);
    expect(
      (await reminderJobs()).filter((j) => j.status === "PENDING"),
    ).toHaveLength(2);
    const removed = await api(`${path}/${absolute.id}`, {
      method: "DELETE",
      headers: asLucas,
    });
    expect(removed.status).toBe(200);
    expect(
      (await reminderJobs()).filter((j) => j.status === "PENDING"),
    ).toHaveLength(1);
    // NOTE: a completed task reminds nobody: its jobs are cancelled with the completion.
    expect((await completeTask(asLucas, task.id)).status).toBe(200);
    expect(
      (await reminderJobs()).filter((j) => j.status === "PENDING"),
    ).toHaveLength(0);
  });
});
