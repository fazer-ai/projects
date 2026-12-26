import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  completeOccurrence,
  type RollActor,
  type RollingTask,
} from "@/api/features/tasks/recurrence/recurrence.roll";
import { recurringWhere } from "@/api/features/tasks/recurrence/recurrence.rules";
import {
  completeTask as completeTaskService,
  type TaskActor,
  updateTask,
} from "@/api/features/tasks/tasks/tasks.service";
import {
  appPrisma,
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  completeTask,
  createProject,
  createTask,
  getTask,
  type Headers,
  okJson,
  patchTask,
  type Recurrence,
  readTask,
  reopenTask,
  reorderTasks,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
  TASKS,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: The dates here are relative to the real today, in the zone of the person asking: the roll
// reads the server's clock, so a fixed date would test a different branch of the reference (due day
// against today) depending on the day the suite runs. The engine's own suite pins exact dates with
// an injected `now`; this one pins what the routes do with them.

const TZ = "America/Sao_Paulo";
const today = () => Temporal.Now.plainDateISO(TZ);
// NOTE: São Paulo has had no daylight saving since 2019, so its noon is always -03:00.
const noon = (date: Temporal.PlainDate) => `${date.toString()}T12:00:00-03:00`;

interface RuleBody extends Recurrence {
  next: string[];
}

interface Completed {
  task: Task;
  rolled: { previousDueAt: string; nextDueAt: string } | null;
  completionId?: string;
}

interface Completion {
  id: string;
  occurrenceDueAt: string;
  nextDueAt: string | null;
  completedAt: string;
  completedBy: { id: string; handle: string; kind: string } | null;
  via: string;
  note: string | null;
}

const putRecurrence = (headers: Headers, id: string, body: unknown) =>
  json(`${TASKS}/${id}/recurrence`, "PUT", body, headers);
const deleteRecurrence = (headers: Headers, id: string) =>
  api(`${TASKS}/${id}/recurrence`, { method: "DELETE", headers });
const previewTask = (headers: Headers, id: string, query = "") =>
  api(`${TASKS}/${id}/recurrence/preview${query}`, { headers });
const previewSpec = (headers: Headers, body: unknown) =>
  json("/api/v1/recurrence/preview", "POST", body, headers);
const completionsOf = (headers: Headers, id: string, query = "") =>
  api(`${TASKS}/${id}/completions${query}`, { headers });

const ruleRow = (id: string) =>
  prisma.taskRecurrence.findUnique({ where: { taskId: BigInt(id) } });
const completionRows = (id: string) =>
  prisma.taskCompletion.findMany({
    where: { taskId: BigInt(id) },
    orderBy: { id: "asc" },
  });

async function setup() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const asGabriel = withCookie(await sessionCookieFor(gabriel));
  const asLucas = withCookie(await sessionCookieFor(lucas));
  const project = await createProject(asGabriel, { title: "Rotina" });
  return { gabriel, lucas, asGabriel, asLucas, project };
}

async function recurringTask(
  headers: Headers,
  projectId: string,
  task: Record<string, unknown>,
  rule: Record<string, unknown>,
): Promise<{ task: Task; rule: RuleBody }> {
  const created = await createTask(headers, {
    title: "recorrente",
    projectId,
    ...task,
  });
  const set = await okJson<RuleBody>(
    await putRecurrence(headers, created.id, rule),
  );
  return { task: created, rule: set };
}

// NOTE: Polls until at least `count` backends of this database wait on a lock, so the concurrency
// test orders its steps by a signal and never by a sleep.
async function waitForLockWaiters(count: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `;
    if ((row?.waiting ?? 0) >= count) return;
    await Bun.sleep(20);
  }
  throw new Error(`fewer than ${count} backends blocked on a lock in time`);
}

describeIntegration("recurring tasks through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("the user's case: a monthly:1 task pushed to the 25th rolls back to the 1st, open, and the anchor stays", async () => {
    const { asGabriel, project } = await setup();
    const first = today().with({ day: 1 }).add({ months: 1 });
    const pushed = first.with({ day: 25 });
    const { task, rule } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: first.toString() },
      { spec: "monthly:1" },
    );
    expect(rule).toEqual({
      rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
      shorthand: "monthly:1",
      dtstart: first.toString(),
      timezone: TZ,
      offsetDays: 0,
      mode: "CALENDAR",
      lastRolledAt: null,
      next: [1, 2, 3, 4, 5].map((months) => noon(first.add({ months }))),
    });
    const anchored = await ruleRow(task.id);

    await okJson(
      await patchTask(asGabriel, task.id, { dueAt: pushed.toString() }),
    );
    expect(await ruleRow(task.id)).toEqual(anchored);

    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    const nextFirst = first.add({ months: 1 });
    expect(done.rolled).toEqual({
      previousDueAt: noon(pushed),
      nextDueAt: noon(nextFirst),
    });
    expect(done.task).toMatchObject({
      dueAt: noon(nextFirst),
      allDay: true,
      doneAt: null,
      doneById: null,
    });
    expect(done.task.status.name).toBe("A fazer");
    expect(done.task.recurrence?.dtstart).toBe(first.toString());

    const history = await okJson<{ data: Completion[]; total: number }>(
      await completionsOf(asGabriel, task.id),
    );
    expect(history.total).toBe(1);
    expect(history.data[0]).toMatchObject({
      occurrenceDueAt: noon(pushed),
      nextDueAt: noon(nextFirst),
      completedBy: { handle: "gabriel", kind: "HUMAN" },
      via: "WEB",
      note: null,
    });
    const after = await ruleRow(task.id);
    expect(after?.dtstart).toEqual(anchored?.dtstart as Date);
    expect(after?.lastRolledAt).not.toBeNull();

    const [rolled] = await taskActivities(task.id, "task.rolled");
    expect(rolled?.meta).toEqual({
      previousDueAt: noon(pushed),
      nextDueAt: noon(nextFirst),
    });
    expect(rolled?.before).toEqual({ dueAt: noon(pushed), startAt: null });
    expect(rolled?.after).toEqual({ dueAt: noon(nextFirst), startAt: null });
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(0);
  });

  test("POST /tasks with a recurrence sets the rule in the same request, and a refused rule leaves no task behind", async () => {
    // NOTE: fazer-ai/projects#1075. The quick add sends the rule with the create, so a refusal
    // cannot leave a task without the repetition the person typed.
    const { asGabriel, project } = await setup();
    const due = today().add({ days: 1 });
    const res = await json(
      TASKS,
      "POST",
      {
        title: "Relatório",
        projectId: project.id,
        dueAt: due.toString(),
        recurrence: "FREQ=WEEKLY;BYDAY=MO,WE",
      },
      asGabriel,
    );
    const { withoutAccess, ...created } = await okJson<
      Task & { withoutAccess: unknown[] }
    >(res, 201);
    expect(withoutAccess).toEqual([]);
    expect(created.recurrence).toMatchObject({
      rrule: "FREQ=WEEKLY;BYDAY=MO,WE",
      dtstart: due.toString(),
      timezone: TZ,
      mode: "CALENDAR",
    });
    expect(await readTask(asGabriel, created.id)).toEqual(created);

    const before = await prisma.task.count();
    const refusedRule = await json(
      TASKS,
      "POST",
      {
        title: "Regra ruim",
        projectId: project.id,
        dueAt: due.toString(),
        recurrence: "FREQ=HOURLY",
      },
      asGabriel,
    );
    expect(refusedRule.status).toBe(422);
    const noDate = await json(
      TASKS,
      "POST",
      { title: "Sem data", projectId: project.id, recurrence: "daily" },
      asGabriel,
    );
    expect(noDate.status).toBe(422);
    expect(await prisma.task.count()).toBe(before);
  });

  test("patch_due_does_not_touch_recurrence", async () => {
    const { gabriel, asGabriel, project } = await setup();
    const first = today().with({ day: 1 }).add({ months: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: first.toString() },
      { spec: "monthly:1" },
    );
    const anchored = await ruleRow(task.id);
    const actor: TaskActor = {
      viewer: {
        userId: gabriel.id,
        visibleAs: gabriel.id,
        isAdmin: false,
        orgId: 1n,
      },
      via: "WEB",
      kind: "HUMAN",
      timezone: TZ,
    };
    const id = BigInt(task.id);

    // NOTE: The service itself, not the route: every way a PATCH can move this occurrence's dates
    // (the due date, the start date, clearing one, the task's zone) and the rule stays as it was.
    await inOrganization(1n, () =>
      updateTask(id, { dueAt: first.with({ day: 25 }).toString() }, actor),
    );
    await inOrganization(1n, () =>
      updateTask(id, { startAt: first.with({ day: 20 }).toString() }, actor),
    );
    await inOrganization(1n, () => updateTask(id, { startAt: null }, actor));
    await inOrganization(1n, () => updateTask(id, { timezone: "UTC" }, actor));
    expect(await ruleRow(task.id)).toEqual(anchored);

    const { task: rolled } = await inOrganization(1n, () =>
      completeTaskService(id, {}, actor),
    );
    // NOTE: the rule still reads São Paulo's calendar; the whole day lands on noon in the task's zone.
    expect(rolled.dueAt).toBe(
      `${first.add({ months: 1 }).toString()}T12:00:00+00:00`,
    );
    expect((await ruleRow(task.id))?.dtstart).toEqual(
      anchored?.dtstart as Date,
    );
  });

  test("monthly-last is the real last day in every month, and monthly:31 skips the short ones", async () => {
    const { asGabriel } = await setup();
    const dates = async (body: Record<string, unknown>) =>
      (await okJson<RuleBody>(await previewSpec(asGabriel, body))).next.map(
        (at) => at.slice(0, 10),
      );
    expect(
      await dates({ spec: "monthly-last", dtstart: "2028-01-01", tz: TZ }),
    ).toEqual([
      "2028-01-31",
      "2028-02-29",
      "2028-03-31",
      "2028-04-30",
      "2028-05-31",
    ]);
    expect(
      await dates({
        spec: "monthly-last",
        dtstart: "2027-01-01",
        tz: TZ,
        count: 2,
      }),
    ).toEqual(["2027-01-31", "2027-02-28"]);
    expect(
      await dates({ spec: "monthly:31", dtstart: "2027-01-01", count: 3 }),
    ).toEqual(["2027-01-31", "2027-03-31", "2027-05-31"]);
  });

  test("the Tuesday before the last Thursday, swept over 120 months", async () => {
    const { asGabriel } = await setup();
    const preview = await okJson<RuleBody>(
      await previewSpec(asGabriel, {
        rrule: "FREQ=MONTHLY;BYDAY=-1TH",
        offsetDays: -2,
        dtstart: "2026-01-01",
        tz: TZ,
        count: 120,
      }),
    );
    expect(preview.next).toHaveLength(120);
    for (const at of preview.next) {
      const date = Temporal.PlainDate.from(at.slice(0, 10));
      const month = date.toPlainYearMonth();
      let lastThursday = month.toPlainDate({ day: month.daysInMonth });
      while (lastThursday.dayOfWeek !== 4) {
        lastThursday = lastThursday.subtract({ days: 1 });
      }
      expect(`${date} ${date.dayOfWeek}`).toBe(
        `${lastThursday.subtract({ days: 2 })} 2`,
      );
    }
  });

  // NOTE: the stored half of the Python engine's test_set_offset_stored_and_seed_sets_due (the engine
  // half is in the unit suite). There is no seed here: a task with no date is a 422, and PUT never moves the
  // task's own date, so what is checked is the stored rule and where it rolls.
  test("test_set_offset_stored_and_seed_sets_due", async () => {
    const { asGabriel, project } = await setup();
    const { task, rule } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: today().toString() },
      { rrule: "FREQ=MONTHLY;BYDAY=-1TH", offsetDays: -2 },
    );
    expect(rule).toMatchObject({
      rrule: "FREQ=MONTHLY;BYDAY=-1TH",
      offsetDays: -2,
    });
    const row = await ruleRow(task.id);
    expect([row?.rrule, row?.offsetDays]).toEqual([
      "FREQ=MONTHLY;BYDAY=-1TH",
      -2,
    ]);
    for (const at of rule.next) {
      expect(Temporal.PlainDate.from(at.slice(0, 10)).dayOfWeek).toBe(2);
    }
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(
      Temporal.PlainDate.from((done.task.dueAt as string).slice(0, 10))
        .dayOfWeek,
    ).toBe(2);
  });

  test("a task overdue for two months rolls to the next 10th ahead, never to the month in between", async () => {
    const { asGabriel, project } = await setup();
    const overdue = today().subtract({ months: 2 }).with({ day: 10 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: overdue.toString() },
      { spec: "monthly:10" },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    const thisMonth = today().with({ day: 10 });
    const expected =
      Temporal.PlainDate.compare(thisMonth, today()) > 0
        ? thisMonth
        : thisMonth.add({ months: 1 });
    expect(done.rolled?.nextDueAt).toBe(noon(expected));
  });

  test("a timed task keeps its hour: due at 04:00 and completed later that day, it rolls to tomorrow at 04:00", async () => {
    const { asGabriel, project } = await setup();
    const at = `${today().toString()}T04:00:00-03:00`;
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: at, startAt: `${today().subtract({ days: 1 })}T22:30:00-03:00` },
      { spec: "daily" },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    const tomorrow = today().add({ days: 1 });
    expect(done.task).toMatchObject({
      dueAt: `${tomorrow}T04:00:00-03:00`,
      startAt: `${today()}T22:30:00-03:00`,
      allDay: false,
    });
  });

  test("a FROM_COMPLETION task completed a day early still advances past the due date it completed", async () => {
    const { asGabriel, project } = await setup();
    const dueTomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: dueTomorrow.toString() },
      { spec: "daily!" },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    // NOTE: `dtstart` re-anchors to TODAY (the completion day), but the next occurrence must still
    // land strictly after the due date this completed (`dueTomorrow`), not on it: `today + 1 day`
    // (the rule's own interval) lands exactly on `dueTomorrow`, which used to come back as "next"
    // right next to an equal `occurrenceDueAt`, refused by the database's own CHECK constraint.
    expect(done.task.recurrence?.dtstart).toBe(today().toString());
    expect(done.task.dueAt).toBe(noon(dueTomorrow.add({ days: 1 })));
  });

  // NOTE: fazer-ai/projects#46. Kiritimati (+14) and Pago Pago (-11) are 25 hours apart, so at any
  // moment this suite runs they disagree on the date: an all-day task in one under a rule in the other
  // always completes across a day boundary. Its dates are read on its own calendar either way.
  test.each([
    ["Pacific/Pago_Pago", "-11:00", "Pacific/Kiritimati"],
    ["Pacific/Kiritimati", "+14:00", "Pacific/Pago_Pago"],
  ])(
    "an all-day task in %s under a rule in another zone rolls on its own calendar",
    async (taskZone, offset, ruleZone) => {
      const { asGabriel, project } = await setup();
      const todayThere = Temporal.Now.plainDateISO(taskZone);
      const noonThere = (date: Temporal.PlainDate) =>
        `${date.toString()}T12:00:00${offset}`;
      const roll = async (spec: string) => {
        const { task, rule } = await recurringTask(
          asGabriel,
          project.id,
          { dueAt: todayThere.toString(), timezone: taskZone },
          { spec, timezone: ruleZone },
        );
        expect(rule.timezone).toBe(ruleZone);
        return okJson<Completed>(await completeTask(asGabriel, task.id));
      };

      const daily = await roll("daily!");
      expect(daily.task.dueAt).toBe(noonThere(todayThere.add({ days: 1 })));
      expect(daily.task.recurrence?.dtstart).toBe(todayThere.toString());

      const everyThree = await roll("every:3d!");
      expect(everyThree.task.dueAt).toBe(
        noonThere(todayThere.add({ days: 3 })),
      );

      // NOTE: a rule that picks a weekday keeps it on the task's calendar, never the weekday the rule's
      // noon falls on over there.
      const weekday = ["seg", "ter", "qua", "qui", "sex", "sab", "dom"][
        todayThere.dayOfWeek - 1
      ];
      const weekly = await roll(`weekly:${weekday}`);
      expect(weekly.task.dueAt).toBe(noonThere(todayThere.add({ days: 7 })));
    },
  );

  test("a backward date edit between two completions skips a date this series already rolled through", async () => {
    const { asGabriel, project } = await setup();
    const dueTomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: dueTomorrow.toString() },
      { spec: "daily" },
    );
    // NOTE: Completing a day early rolls occurrence=tomorrow, next=day-after-tomorrow, and records
    // tomorrow as an `occurrenceDueAt`.
    const first = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(first.task.dueAt).toBe(noon(today().add({ days: 2 })));
    // NOTE: Move the due date back before tomorrow: the next roll from here would naturally land
    // BACK on tomorrow, which is already `occurrenceDueAt` from the completion above.
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, { dueAt: today().toString() }),
    );
    expect(patched.dueAt).toBe(noon(today()));
    const second = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    // NOTE: Without skipping past a date already in this task's completion history, `second.task.dueAt`
    // lands back on tomorrow (already used), and every later attempt to complete "tomorrow" reads as a
    // duplicate of the FIRST completion forever, leaving the task stuck open (measured).
    expect(second.task.dueAt).toBe(noon(today().add({ days: 2 })));
    expect(await completionRows(task.id)).toHaveLength(2);
    // NOTE: The task must not be stuck: a further completion rolls forward normally instead of
    // reading as a duplicate of history.
    const third = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(third.rolled).not.toBeNull();
    expect(third.task.dueAt).toBe(noon(today().add({ days: 3 })));
    expect(await completionRows(task.id)).toHaveLength(3);
  });

  test("a PATCH completing a brand-new date is not a duplicate of an unrelated historical completion sharing its own pre-lock date", async () => {
    const { asGabriel, project } = await setup();
    const dueTomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: dueTomorrow.toString() },
      { spec: "daily" },
    );
    // NOTE: Completing a day early rolls occurrence=tomorrow, next=day-after-tomorrow, and records
    // tomorrow as `occurrenceDueAt` (the FIRST, unrelated completion this test's own PATCH below
    // coincidentally shares a pre-lock date with).
    const first = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(first.task.dueAt).toBe(noon(today().add({ days: 2 })));
    // NOTE: A PLAIN date PATCH, no completion involved: the due date goes back to "tomorrow", the
    // SAME date the first completion above already recorded as its `occurrenceDueAt`. Nothing has
    // raced this task; this is just what the row's pre-lock date will read as for the next request.
    await patchTask(asGabriel, task.id, { dueAt: dueTomorrow.toString() });
    const done = await statusNamed(asGabriel, "Concluído");
    const farFuture = today().add({ days: 10 });
    // NOTE: This PATCH explicitly asks to complete a BRAND-NEW date (farFuture), never touched by
    // anything above. Its own pre-lock `seen` reads "tomorrow" (from the PATCH just above), which
    // happens to equal the FIRST completion's `occurrenceDueAt` purely by coincidence, not because
    // any request raced this one. Reading that raw-date coincidence as "already done" silently
    // discarded the explicit date change and answered `duplicate` instead of rolling farFuture
    // (measured, before the fix, on this exact sequence).
    const completed = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        dueAt: farFuture.toString(),
        statusId: done.id,
      }),
    );
    expect(completed.doneAt).toBeNull();
    expect(completed.dueAt).toBe(noon(farFuture.add({ days: 1 })));
    const rows = await completionRows(task.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.occurrenceDueAt).toEqual(new Date(noon(farFuture)));
  });

  test("the preview skips a date this series already rolled through, same as the real roll would", async () => {
    const { asGabriel, project } = await setup();
    const dueTomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: dueTomorrow.toString() },
      { spec: "daily" },
    );
    await completeTask(asGabriel, task.id);
    // NOTE: Same setup as "a backward date edit between two completions skips a date this series
    // already rolled through": the due date is moved back so the series would naturally land on
    // `tomorrow` again, which is already `occurrenceDueAt` from the completion above. The real roll
    // (proven by that other test) skips it and lands on `today + 2`; the preview has to agree,
    // instead of reporting `today + 1` as if nothing had ever completed it (measured: it did, before
    // this fix, on both `GET .../recurrence/preview` and `PUT .../recurrence`'s own `next`).
    await patchTask(asGabriel, task.id, { dueAt: today().toString() });
    const preview = await okJson<{ next: string[] }>(
      await previewTask(asGabriel, task.id, "?count=1"),
    );
    expect(preview.next).toEqual([noon(today().add({ days: 2 }))]);
    const put = await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, { spec: "daily" }),
    );
    expect(put.next[0]).toBe(noon(today().add({ days: 2 })));
  });

  test("every:30d! re-anchors on the day of the completion; weekly:sex! and a task with no date are refused", async () => {
    const { asGabriel, project } = await setup();
    const { task, rule } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: today().subtract({ days: 3 }).toString() },
      { spec: "every:30d!" },
    );
    expect(rule).toMatchObject({
      rrule: "FREQ=DAILY;INTERVAL=30",
      mode: "FROM_COMPLETION",
      shorthand: "every:30d!",
    });
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.rolled?.nextDueAt).toBe(noon(today().add({ days: 30 })));
    expect(done.task.recurrence?.dtstart).toBe(today().toString());
    const [rolled] = await taskActivities(task.id, "task.rolled");
    expect(rolled?.after).toMatchObject({ dtstart: today().toString() });

    const refused = await putRecurrence(asGabriel, task.id, {
      spec: "weekly:sex!",
    });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { error: string }).error).toBe(
      'Only a plain interval (daily, weekly, monthly, yearly, every:<N>d, every:<N>w) can count from the completion ("weekly:sex!")',
    );
    const dateless = await createTask(asGabriel, {
      title: "sem data",
      projectId: project.id,
    });
    expect(
      (await putRecurrence(asGabriel, dateless.id, { spec: "daily" })).status,
    ).toBe(422);
    expect(await ruleRow(dateless.id)).toBeNull();
  });

  test("the mode says the same as the ! or it is refused", async () => {
    const { asGabriel, project } = await setup();
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      dueAt: today().toString(),
    });
    const counted = await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, {
        spec: "every:2w",
        mode: "FROM_COMPLETION",
      }),
    );
    expect(counted).toMatchObject({
      mode: "FROM_COMPLETION",
      shorthand: "every:2w!",
    });
    for (const body of [
      { spec: "every:2w!", mode: "CALENDAR" },
      { rrule: "FREQ=WEEKLY;BYDAY=FR", mode: "FROM_COMPLETION" },
      { spec: "weekly:sex", mode: "FROM_COMPLETION" },
    ]) {
      expect(
        `${JSON.stringify(body)} ${(await putRecurrence(asGabriel, task.id, body)).status}`,
      ).toBe(`${JSON.stringify(body)} 422`);
    }
    expect((await ruleRow(task.id))?.shorthand).toBe("every:2w!");
  });

  test("completing the same occurrence twice records one completion and rolls once", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const first = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(first.rolled?.nextDueAt).toBe(noon(tomorrow.add({ days: 1 })));
    // NOTE: the date set back by hand to the occurrence already completed, which is how a second
    // completion of it can reach the service outside a race.
    await prisma.task.update({
      where: { id: BigInt(task.id) },
      data: { dueAt: new Date(noon(tomorrow)) },
    });
    const second = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(second.rolled).toBeNull();
    expect(second.task.dueAt).toBe(noon(tomorrow));
    expect(second.task.doneAt).toBeNull();
    expect(await completionRows(task.id)).toHaveLength(1);
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(1);
  });

  test("two completions of the same occurrence sent together roll it once", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: both requests read the date before they queue for the row, like two clicks that arrive
    // together; the first to get the lock rolls, the second finds the date it saw completed.
    const one = completeTask(asGabriel, task.id);
    const two = completeTask(asGabriel, task.id);
    await waitForLockWaiters(2);
    release();
    await holder;
    const results = await Promise.all(
      (await Promise.all([one, two])).map((res) => okJson<Completed>(res)),
    );
    expect(results.filter((r) => r.rolled !== null)).toHaveLength(1);
    expect(await completionRows(task.id)).toHaveLength(1);
    expect((await readTask(asGabriel, task.id)).dueAt).toBe(
      noon(tomorrow.add({ days: 1 })),
    );
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(1);
  });

  test("a completion, a PATCH into DONE and a drag into DONE of the same occurrence, sent together, roll it once", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: queued one at a time, so the lock goes to the completion first and the PATCH and the
    // drag each find, under the lock, the date they read already completed.
    const completed = completeTask(asGabriel, task.id);
    await waitForLockWaiters(1);
    const patched = patchTask(asGabriel, task.id, { statusId: done.id });
    await waitForLockWaiters(2);
    const dragged = reorderTasks(asGabriel, {
      ids: [task.id],
      statusId: done.id,
    });
    await waitForLockWaiters(3);
    release();
    await holder;
    const first = await okJson<Completed>(await completed);
    expect(first.rolled?.nextDueAt).toBe(noon(tomorrow.add({ days: 1 })));
    expect(await okJson<Task>(await patched)).toMatchObject({
      dueAt: noon(tomorrow.add({ days: 1 })),
      doneAt: null,
    });
    const { data } = await okJson<{ data: Task[] }>(await dragged);
    expect(data[0]).toMatchObject({
      dueAt: noon(tomorrow.add({ days: 1 })),
      doneAt: null,
    });
    expect(await completionRows(task.id)).toHaveLength(1);
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(1);
  });

  // NOTE: The PATCH moves the date it saw AND completes it in the same request, so its own
  // completion is keyed on the moved date, not the one both requests actually saw when they queued.
  // The plain completion, arriving second, has to recognize that date as already done from
  // `precedingDueAt`, or it rolls the task a second time and skips an occurrence.
  test("a plain completion racing a PATCH that also moves the date does not roll the task twice", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    const moved = tomorrow.add({ days: 3 });

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: queued one at a time, so the lock goes to the PATCH first.
    const patched = patchTask(asGabriel, task.id, {
      statusId: done.id,
      dueAt: moved.toString(),
    });
    await waitForLockWaiters(1);
    const plain = completeTask(asGabriel, task.id);
    await waitForLockWaiters(2);
    release();
    await holder;

    expect(await okJson<Task>(await patched)).toMatchObject({
      dueAt: noon(moved.add({ days: 1 })),
      doneAt: null,
    });
    expect((await okJson<Completed>(await plain)).rolled).toBeNull();
    expect(await completionRows(task.id)).toHaveLength(1);
    expect((await readTask(asGabriel, task.id)).dueAt).toBe(
      noon(moved.add({ days: 1 })),
    );
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(1);
  });

  // NOTE: The PATCH's own requested date was written to the row before its roll outcome was known,
  // unconditionally, so a losing PATCH's stale date used to survive uncontested even though the
  // occurrence it asked to complete was already rolled by the winner: every OTHER field of the same
  // PATCH must still apply, but not that one.
  test("a losing PATCH's own date change is dropped as stale, but its other fields still apply", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    const moved = tomorrow.add({ days: 3 });

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: queued one at a time, so the lock goes to the plain completion first this time.
    const plain = completeTask(asGabriel, task.id);
    await waitForLockWaiters(1);
    const patched = patchTask(asGabriel, task.id, {
      statusId: done.id,
      dueAt: moved.toString(),
      title: "revisado",
    });
    await waitForLockWaiters(2);
    release();
    await holder;

    const first = await okJson<Completed>(await plain);
    expect(first.rolled?.nextDueAt).toBe(noon(tomorrow.add({ days: 1 })));

    const patchedTask = await okJson<Task>(await patched);
    expect(patchedTask.title).toBe("revisado");
    // NOTE: The winner's roll, not the losing PATCH's own (already stale) requested date.
    expect(patchedTask.dueAt).toBe(noon(tomorrow.add({ days: 1 })));
    expect(await completionRows(task.id)).toHaveLength(1);
    const current = await readTask(asGabriel, task.id);
    expect(current.dueAt).toBe(noon(tomorrow.add({ days: 1 })));
    expect(current.title).toBe("revisado");
  });

  // NOTE: The deferred date write above (`dateData`) has to still land somewhere when the roll
  // outcome is `final`: the series has no next date to write instead, but the occurrence being
  // completed for good is still the one this same PATCH moved to (docs/recurrence.md), not the one
  // the task had before it.
  test("a PATCH that moves the date and completes a series with no next date persists the moved date", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { rrule: "FREQ=DAILY;COUNT=2" },
    );
    // NOTE: The first completion consumes the first of the two occurrences; the second is what the
    // PATCH below both moves and completes for good.
    await okJson(await completeTask(asGabriel, task.id));
    const moved = start.add({ days: 5 });
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        dueAt: moved.toString(),
      }),
    );
    expect(patched.dueAt).toBe(noon(moved));
    expect(patched.doneAt).not.toBeNull();
  });

  // NOTE: Rolling a daily task one day earlier and then one day forward lands it right back on the
  // date it started from, so the completion this PATCH records has a `precedingDueAt` equal to the
  // task's OWN next occurrence. A raw date cannot tell that apart from a genuine concurrent race
  // (the whole reason `precedingDueAt` was added); only the rule's own roll sequence can.
  test("a PATCH that completes and moves the due date backward does not permanently block the date it rolls back onto", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const due = today().add({ days: 3 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: `${due}T09:00:00-03:00` },
      { spec: "daily" },
    );
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        dueAt: `${due.subtract({ days: 1 })}T09:00:00-03:00`,
      }),
    );
    expect(patched.dueAt).toBe(`${due}T09:00:00-03:00`);
    expect(await completionRows(task.id)).toHaveLength(1);

    // The occurrence now due was never completed: completing it must roll forward, not be recognized
    // as a stale duplicate of the PATCH above just because the raw date coincides.
    const rolledAgain = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(rolledAgain.rolled).toEqual({
      previousDueAt: `${due}T09:00:00-03:00`,
      nextDueAt: `${due.add({ days: 1 })}T09:00:00-03:00`,
    });
    expect(await completionRows(task.id)).toHaveLength(2);
  });

  test("a replayed Idempotency-Key does not complete the next occurrence", async () => {
    const { asGabriel, project } = await setup();
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: today().add({ days: 1 }).toString() },
      { spec: "daily" },
    );
    const keyed = { ...asGabriel, "Idempotency-Key": "concluir-hoje" };
    const first = await completeTask(keyed, task.id);
    const firstBody = await okJson<Completed>(first);
    const again = await completeTask(keyed, task.id);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await okJson<Completed>(again)).toEqual(firstBody);
    expect(await completionRows(task.id)).toHaveLength(1);
  });

  test("dropping a recurring task into DONE through PATCH rolls it too, at the date moved in the same request", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const progress = await statusNamed(asGabriel, "Em progresso");
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString(), statusId: progress.id },
      { spec: "weekly" },
    );
    const moved = start.add({ days: 2 });
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        dueAt: moved.toString(),
        title: "semanal",
      }),
    );
    expect(patched).toMatchObject({
      title: "semanal",
      doneAt: null,
      statusId: progress.id,
      dueAt: noon(start.add({ weeks: 1 })),
    });
    const [completion] = await completionRows(task.id);
    expect(completion?.occurrenceDueAt).toEqual(new Date(noon(moved)));
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(0);
    const [rolled] = await taskActivities(task.id, "task.rolled");
    expect(rolled).toBeDefined();
    // NOTE: docs/recurrence.md: "its `task.updated` carries the other fields only", since the date
    // belongs to `task.rolled`'s own before/after, asserted above; recording it here too used to also claim
    // the PATCH's OWN requested date (`moved`) rather than the actually-persisted, rolled-forward one.
    const [updated] = await taskActivities(task.id, "task.updated");
    expect(Object.keys(updated?.after as object).sort()).toEqual(["title"]);
    // NOTE: `task.rolled`'s own before/after is "occurrence completed -> next occurrence" (`moved` ->
    // the week after `start`), which on its own still loses the row's TRUE prior date (`start`) since
    // this PATCH moved it before completing; `precedingDueAt` is what carries that (fix site, above).
    expect(rolled?.before).toMatchObject({ precedingDueAt: noon(start) });
  });

  test("a PATCH that both edits the date and flips all-day while completing keeps the row's preceding shape", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const start = today().add({ days: 1 });
    const timedDue = `${start.toString()}T15:00:00-03:00`;
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: timedDue, timezone: TZ },
      { spec: "daily" },
    );
    expect(task.allDay).toBe(false);
    const movedAllDay = start.add({ days: 1 });
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        dueAt: movedAllDay.toString(),
      }),
    );
    expect(patched.allDay).toBe(true);
    expect(patched.dueAt).toBe(noon(start.add({ days: 2 })));
    const [rolled] = await taskActivities(task.id, "task.rolled");
    // NOTE: `before.dueAt`/`before.startAt` stay "the occurrence completed" (`movedAllDay`, all-day),
    // exactly as the other test above; `precedingDueAt`/`precedingAllDay` are what recover the row's
    // TRUE original shape (timed, `timedDue`) that this same PATCH edited away before completing,
    // without which BOTH the original date and the all-day flip were unrecoverable from the audit
    // trail (measured, the reviewer's own repro).
    expect(rolled?.before).toMatchObject({
      dueAt: noon(movedAllDay),
      precedingDueAt: timedDue,
      precedingStartAt: null,
      precedingAllDay: false,
    });
  });

  test("dragging a recurring task to DONE on the board rolls it, and the plain task next to it closes", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    const plain = await createTask(asGabriel, {
      title: "comum",
      projectId: project.id,
    });
    const { data } = await okJson<{ data: Task[] }>(
      await reorderTasks(asGabriel, {
        ids: [plain.id, task.id],
        statusId: done.id,
      }),
    );
    const [closed, rolled] = data;
    expect(closed?.doneAt).not.toBeNull();
    expect(rolled).toMatchObject({
      doneAt: null,
      status: { name: "A fazer" },
      dueAt: noon(start.add({ days: 1 })),
    });
    expect(await completionRows(task.id)).toHaveLength(1);
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(1);
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(0);
    expect(await taskActivities(plain.id, "task.completed")).toHaveLength(1);
  });

  // NOTE: Round 18 review repro: a "rolled" outcome writes the task's row directly
  // (`rollIfRecurring`), so it never populates `writes`. A reorder whose ids repeat the CURRENT
  // order and whose only real effect is that roll therefore left `writes` empty, and the batch
  // `task.reordered` activity was gated on `writes.size > 0` alone, dropping it even though the
  // individual `task.rolled` activity landed. Fixed by gating on `writes.size > 0 || rolled`.
  test("a reorder that only rolls a recurring task (same order, no other writes) still records task.reordered", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    const { data } = await okJson<{ data: Task[] }>(
      await reorderTasks(asGabriel, {
        ids: [task.id],
        statusId: done.id,
      }),
    );
    expect(data[0]).toMatchObject({
      doneAt: null,
      status: { name: "A fazer" },
      dueAt: noon(start.add({ days: 1 })),
    });
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(1);
    const [activity] = await taskActivities(task.id, "task.reordered");
    expect(activity?.meta).toMatchObject({
      ids: [task.id],
      statusId: done.id,
    });
  });

  test("reopen right after a roll undoes it; after the date was moved, or with nothing rolled, it is a 422", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    const untouched = await reopenTask(asGabriel, task.id);
    expect(untouched.status).toBe(422);

    await okJson(await completeTask(asGabriel, task.id));
    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened).toMatchObject({ dueAt: noon(start), doneAt: null });
    expect(await completionRows(task.id)).toHaveLength(0);
    expect((await ruleRow(task.id))?.lastRolledAt).toBeNull();
    const [undo] = await taskActivities(task.id, "task.reopened");
    expect(undo?.meta).toEqual({
      undoneRoll: {
        previousDueAt: noon(start),
        nextDueAt: noon(start.add({ days: 1 })),
      },
    });

    await okJson(await completeTask(asGabriel, task.id));
    await okJson(
      await patchTask(asGabriel, task.id, {
        dueAt: start.add({ days: 5 }).toString(),
      }),
    );
    const refused = await reopenTask(asGabriel, task.id);
    expect(refused.status).toBe(422);
    expect(await completionRows(task.id)).toHaveLength(1);
    expect((await readTask(asGabriel, task.id)).dueAt).toBe(
      noon(start.add({ days: 5 })),
    );
  });

  // Round 35 review, finding 2: two tabs each carrying their own Undo, bound to the `completionId`
  // their OWN response answered, so the server can tell a still-current completion from a
  // superseded one apart -- with no state on the client. This is what "whatever roll is last" gets
  // wrong: tab A completes (C1), unaware of it a second completion happens (C2, a genuinely later
  // roll), and A's stale toast, still holding C1, is clicked. Without `undoCompletionId`, `reopen`
  // would undo "whatever is last" -- C2, a roll A never even saw -- silently discarding it instead
  // of refusing. With it, the mismatch (A's C1 is no longer last) is a 422, and C2 survives intact.
  test("undoCompletionId: a stale toast for a superseded completion is refused, not applied to the wrong roll", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );

    // Tab A completes: rolls to day+1, completionId C1.
    const a = await okJson<Completed>(await completeTask(asGabriel, task.id));
    expect(a.rolled).toMatchObject({ nextDueAt: noon(start.add({ days: 1 })) });
    expect(a.completionId).toBeTruthy();

    // A second completion happens before A's toast is ever acted on (a different tab, or the same
    // one reread and clicked again): rolls to day+2, a NEW completionId, C2.
    const c2 = await okJson<Completed>(await completeTask(asGabriel, task.id));
    expect(c2.rolled).toMatchObject({
      nextDueAt: noon(start.add({ days: 2 })),
    });
    expect(c2.completionId).not.toBe(a.completionId);
    expect(await completionRows(task.id)).toHaveLength(2);

    // A's stale toast, still holding C1, is clicked: C1 is no longer the last completion (C2 is),
    // so the server refuses instead of undoing C2 -- the roll A's toast never promised to undo.
    const stale = await reopenTask(asGabriel, task.id, {
      undoCompletionId: a.completionId,
    });
    expect(stale.status).toBe(422);
    expect(await completionRows(task.id)).toHaveLength(2);
    expect((await readTask(asGabriel, task.id)).dueAt).toBe(
      noon(start.add({ days: 2 })),
    );

    // The toast bound to the ACTUAL last completion (C2) still works.
    const undone = await okJson<Task>(
      await reopenTask(asGabriel, task.id, {
        undoCompletionId: c2.completionId,
      }),
    );
    expect(undone).toMatchObject({
      dueAt: noon(start.add({ days: 1 })),
      doneAt: null,
    });
    expect(await completionRows(task.id)).toHaveLength(1);
  });

  // NOTE: with no `undoCompletionId`, `reopen` still undoes whichever roll is last -- purely
  // additive, unchanged from before this field existed.
  test("undoCompletionId omitted keeps undoing whatever roll is last", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    await okJson<Completed>(await completeTask(asGabriel, task.id));
    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened).toMatchObject({ dueAt: noon(start), doneAt: null });
  });

  // NOTE: round 39 review, team decision, refined round 40 (see decisions[]). Round 38 deleted the
  // client's retained Idempotency-Key (rounds 35-38 kept finding new bugs in it) -- every attempt
  // now mints its own fresh key, so a retry after a lost response no longer replays the FIRST
  // attempt's ledger record. That reopened the gap `occurrence` closes: a genuinely SEQUENTIAL retry
  // (this exact scenario, not two racing callers) reads the row AFTER the first attempt's own
  // successful roll has already committed, so the pre-lock `rollSeq`/`occurrenceDueAt` duplicate
  // check (`recurrence.roll.ts`) has nothing stale left to catch -- without this field, the retry
  // rolls the NEXT occurrence too, silently skipping the one the caller's own screen still shows as
  // uncompleted. "Two tabs" here is two SEQUENTIAL requests from the SAME caller (tab A retrying its
  // own lost response), not two racing ones -- the race case is `undoCompletionId`'s own table above.
  // `occurrenceIdentity` (recurrence.roll.ts) is one function for "which occurrence": a task's
  // dueAt, or its startAt when it has none -- this table covers all three shapes a recurring task's
  // dates can take (round 40 review, finding 1: a due-less recurring task's UI sends `occurrence:
  // null` today, which never matches a real advancing `startAt`, so the guard never fires for it).
  const occurrenceRows: Array<{
    name: string;
    create: (start: Temporal.PlainDate) => Record<string, unknown>;
    identity: (task: Task) => string | null;
  }> = [
    {
      name: "due only",
      create: (start) => ({ dueAt: start.toString() }),
      identity: (task) => task.dueAt,
    },
    {
      name: "start only",
      create: (start) => ({ startAt: `${start}T08:30:00-03:00` }),
      identity: (task) => task.startAt,
    },
    {
      name: "due and start (occurrenceIdentity prefers dueAt)",
      create: (start) => ({
        // NOTE: both all-day (a whole day next to an exact time is a 422, docs/data-model.md).
        dueAt: start.toString(),
        startAt: start.subtract({ days: 1 }).toString(),
      }),
      identity: (task) => task.dueAt,
    },
  ];

  for (const row of occurrenceRows) {
    test(`occurrence, ${row.name}: a sequential retry against an already-rolled task does not roll the NEXT occurrence too`, async () => {
      const { asGabriel, project } = await setup();
      const start = today().add({ days: 1 });
      const { task } = await recurringTask(
        asGabriel,
        project.id,
        row.create(start),
        { spec: "daily" },
      );
      const expected = row.identity(task);

      // Tab A's first click: rolls the occurrence forward, completionId C1. Its response is what
      // A's own screen still displayed `occurrence` from when it retries below.
      const a = await okJson<Completed>(
        await completeTask(asGabriel, task.id, { occurrence: expected }),
      );
      expect(a.rolled).not.toBeNull();
      expect(a.completionId).toBeTruthy();

      // A's own lost-response retry: SAME occurrence, sent AFTER the row already rolled. Without
      // the check, this reads as a brand new completion of the NEXT occurrence and rolls again,
      // silently skipping the one this request is actually about. With it, the server refuses to
      // roll again and answers with the task's CURRENT (already-rolled) state instead.
      const retry = await okJson<Completed>(
        await completeTask(asGabriel, task.id, { occurrence: expected }),
      );
      expect(retry.rolled).toBeNull();
      expect(retry.completionId).toBe(a.completionId);
      expect(await completionRows(task.id)).toHaveLength(1);

      // A reread (what the real client does on a failure/retry, round 38 decision) shows the SAME
      // real state, and a genuinely NEW completion -- occurrence matching what is ACTUALLY on the
      // row now -- rolls exactly once more.
      const real = await okJson<Completed>(
        await completeTask(asGabriel, task.id, {
          occurrence: row.identity(retry.task),
        }),
      );
      expect(real.rolled).not.toBeNull();
      expect(real.completionId).not.toBe(a.completionId);
      expect(await completionRows(task.id)).toHaveLength(2);
    });
  }

  // NOTE: `occurrence` is purely additive -- an old caller that omits it keeps today's behavior
  // exactly (a sequential retry rolls again, same as before this field existed).
  test("occurrence omitted keeps rolling on every call, unchanged from before this field existed", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    const a = await okJson<Completed>(await completeTask(asGabriel, task.id));
    expect(a.rolled).toMatchObject({ nextDueAt: noon(start.add({ days: 1 })) });
    const b = await okJson<Completed>(await completeTask(asGabriel, task.id));
    expect(b.rolled).toMatchObject({ nextDueAt: noon(start.add({ days: 2 })) });
  });

  // NOTE: round 40 review, finding 2 (team decision, see decisions[]). A PATCH that ALSO edits the
  // due date in the SAME request as completing must check `occurrence` against the row's PREIMAGE
  // (its dates as locked, BEFORE this request's own edit), never against the new date it is also
  // requesting -- comparing against the post-edit shape made a genuinely matching `occurrence`
  // (the caller's belief about what was on the table before its own edit) read as a mismatch
  // against the date THIS SAME request is asking to move to, silently discarding both the edit and
  // the completion.
  test("a combined date-edit-and-complete PATCH checks occurrence against the PREIMAGE, not the new date it is also requesting", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    const done = await statusNamed(asGabriel, "Concluído");
    const editedTo = start.add({ days: 5 });

    const result = await okJson<Task & { completionId?: string }>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        dueAt: editedTo.toString(),
        // NOTE: what the caller's screen displayed BEFORE this same request's own edit -- the
        // task's PREIMAGE, not `editedTo` above.
        occurrence: noon(start),
      }),
    );
    expect(result.completionId).toBeTruthy();
    const rows = await completionRows(task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.occurrenceDueAt).toEqual(new Date(noon(editedTo)));
  });

  // NOTE: round 40 review, finding 3 (team decision, see decisions[]). `rollIfRecurring`'s mismatch
  // guard used to answer with the MOST RECENT completion for the task, whatever occurrence it was
  // for -- binding a stale request for occurrence A to a completion actually recorded for a LATER,
  // DIFFERENT occurrence B. `useTaskActions.complete` threads this straight into its own Undo toast,
  // so that toast could then successfully undo B's roll instead of being refused as stale.
  test("a stale occurrence mismatch answers the completion for the occurrence it actually asked about, not whichever is most recent", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );

    // Occurrence A (day+0) rolls to day+1, completionId C1 -- a stale caller's own belief.
    const a = await okJson<Completed>(
      await completeTask(asGabriel, task.id, { occurrence: noon(start) }),
    );
    expect(a.completionId).toBeTruthy();

    // A DIFFERENT, later completion (day+1 -> day+2, completionId C2) happens before the stale
    // caller's own retry arrives.
    const b = await okJson<Completed>(await completeTask(asGabriel, task.id));
    expect(b.completionId).not.toBe(a.completionId);

    // The stale caller retries with occurrence A's own (long gone) identity. The mismatch guard
    // must answer with C1 (what THIS request actually asked about), never C2 (merely the most
    // recent completion for the task).
    const stale = await okJson<Completed>(
      await completeTask(asGabriel, task.id, { occurrence: noon(start) }),
    );
    expect(stale.rolled).toBeNull();
    expect(stale.completionId).toBe(a.completionId);
    expect(stale.completionId).not.toBe(b.completionId);
  });

  // Round 41 review, finding 1: the ALREADY-CLOSED early return (a finite series, `row.doneAt !==
  // null`) used to always answer the task's own FINAL completion, ignoring `input.occurrence`
  // entirely -- a stale caller still displaying an EARLIER occurrence than the one that actually
  // closed the series got that final completion's id back, and its own Undo toast could then
  // reopen and delete it despite never having asked about it.
  test("the already-completed early return honors the requested occurrence, not just the task's own final one", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { rrule: "FREQ=DAILY;COUNT=2" },
    );

    // Occurrence A (day+1) rolls to occurrence B (day+2), completionId C_A.
    const a = await okJson<Completed>(
      await completeTask(asGabriel, task.id, { occurrence: noon(start) }),
    );
    expect(a.rolled).not.toBeNull();
    expect(a.completionId).toBeTruthy();

    // A DIFFERENT caller closes the series for good through its own FINAL occurrence B (the series
    // has no next date) before the stale caller's own retry for A arrives.
    const b = await okJson<Completed>(await completeTask(asGabriel, task.id));
    expect(b.rolled).toBeNull();
    expect((await readTask(asGabriel, task.id)).doneAt).not.toBeNull();

    // The stale caller retries with occurrence A's own (long-superseded) identity. The
    // already-completed early return must answer A's OWN completion, never B's.
    const stale = await okJson<Completed>(
      await completeTask(asGabriel, task.id, { occurrence: noon(start) }),
    );
    expect(stale.rolled).toBeNull();
    expect(stale.completionId).toBe(a.completionId);
    expect(stale.completionId).not.toBe(b.completionId);

    // And it is genuinely stale now (B's own closing completion is the last one): an Undo toast
    // built from it is refused rather than silently deleting B's completion.
    const undo = await reopenTask(asGabriel, task.id, {
      undoCompletionId: stale.completionId,
    });
    expect(undo.status).toBe(422);
    expect((await readTask(asGabriel, task.id)).doneAt).not.toBeNull();
  });

  // NOTE: round 40 review, team decision (see decisions[]): reorder's own `statusId` move into DONE
  // rolls a recurring task through the SAME `rollIfRecurring` path `complete`/PATCH do, so it needs
  // the same guard -- `occurrences`, keyed by task id, additive and per-task (unlike `statusId`
  // itself, shared by the whole reorder call).
  test("reorder statusId into DONE checks occurrence per task, keyed by id", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    const done = await statusNamed(asGabriel, "Concluído");

    const a = await okJson<{ data: Array<Task & { completionId?: string }> }>(
      await reorderTasks(asGabriel, {
        ids: [task.id],
        statusId: done.id,
        occurrences: { [task.id]: noon(start) },
      }),
    );
    expect(a.data[0]?.completionId).toBeTruthy();

    // A stale retry with the SAME (now-superseded) occurrence does not roll again.
    const retry = await okJson<{
      data: Array<Task & { completionId?: string }>;
    }>(
      await reorderTasks(asGabriel, {
        ids: [task.id],
        statusId: done.id,
        occurrences: { [task.id]: noon(start) },
      }),
    );
    expect(retry.data[0]?.completionId).toBe(a.data[0]?.completionId);
    expect(await completionRows(task.id)).toHaveLength(1);
  });

  // NOTE: round 36 review sweep, finding 2 and finding 3. Round 35's `completionId`/
  // `undoCompletionId` wiring only covered `complete` and the OPEN-task branch of `reopen`
  // (`undoLastRoll`). Every OTHER way a recurring task's series can close for good -- a `statusId`
  // PATCH into DONE, a `statusId` reorder into DONE -- must answer the SAME `completionId`, and the
  // CLOSED-task branch of `reopen` (`forgetFinalCompletion`) must validate it exactly like the open
  // one does, refusing (422, nothing mutated) a stale toast bound to an earlier final completion
  // superseded by a later completer -- one table, one closing path per row.
  const closers: Array<{
    name: string;
    close: (headers: Headers, id: string) => Promise<{ completionId?: string }>;
  }> = [
    {
      name: "complete",
      close: async (headers, id) =>
        okJson<Completed>(await completeTask(headers, id)),
    },
    {
      name: "PATCH statusId into DONE",
      close: async (headers, id) => {
        const done = await statusNamed(headers, "Concluído");
        return okJson<Task & { completionId?: string }>(
          await patchTask(headers, id, { statusId: done.id }),
        );
      },
    },
    {
      name: "reorder statusId into DONE",
      close: async (headers, id) => {
        const done = await statusNamed(headers, "Concluído");
        const { data } = await okJson<{
          data: Array<Task & { completionId?: string }>;
        }>(await reorderTasks(headers, { ids: [id], statusId: done.id }));
        return data[0] as Task & { completionId?: string };
      },
    },
  ];

  for (const { name, close } of closers) {
    test(`undoCompletionId end-to-end via ${name}: the final completion is forwarded and a stale undo is refused`, async () => {
      const { asGabriel, project } = await setup();
      const start = today().add({ days: 1 });
      const { task } = await recurringTask(
        asGabriel,
        project.id,
        { dueAt: start.toString() },
        { rrule: "FREQ=DAILY;COUNT=2" },
      );

      // First occurrence: an ordinary roll, same for every row (only the CLOSING action varies).
      const rolled = await okJson<Completed>(
        await completeTask(asGabriel, task.id),
      );
      expect(rolled.completionId).toBeTruthy();

      // Second occurrence: the series has no next date, so this row's own action closes the task
      // for good -- and must answer a completionId for THIS final completion, distinct from the
      // first roll's.
      const closed = await close(asGabriel, task.id);
      expect(closed.completionId).toBeTruthy();
      expect(closed.completionId).not.toBe(rolled.completionId);
      expect((await readTask(asGabriel, task.id)).doneAt).not.toBeNull();
      expect(await completionRows(task.id)).toHaveLength(2);

      // A stale toast bound to the FIRST roll (superseded by the final completion) is refused,
      // nothing mutated: the closed-task branch of `reopen` (`forgetFinalCompletion`) checks the
      // identity exactly like the open-task branch already does.
      const stale = await reopenTask(asGabriel, task.id, {
        undoCompletionId: rolled.completionId,
      });
      expect(stale.status).toBe(422);
      expect((await readTask(asGabriel, task.id)).doneAt).not.toBeNull();
      expect(await completionRows(task.id)).toHaveLength(2);

      // The toast bound to the ACTUAL final completion succeeds.
      const reopened = await okJson<Task>(
        await reopenTask(asGabriel, task.id, {
          undoCompletionId: closed.completionId,
        }),
      );
      expect(reopened.doneAt).toBeNull();
      expect(await completionRows(task.id)).toHaveLength(1);
    });
  }

  // NOTE: `rollSeq` never repeats under a live rule, which is what makes it a reliable duplicate
  // signal; undoing a roll has to give its slot back, or the occurrence it undid could never be
  // completed again (its own `seq` would collide with the undone completion's, forever).
  test("undoing a roll gives its rollSeq back to the recurrence", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    await okJson(await completeTask(asGabriel, task.id));
    expect((await ruleRow(task.id))?.rollSeq).toBe(1);
    await okJson(await reopenTask(asGabriel, task.id));
    expect((await ruleRow(task.id))?.rollSeq).toBe(0);
  });

  test("a completion racing a concurrent undo of the same rule is stamped with the freshly locked sequence, not a stale one", async () => {
    const { asGabriel, gabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    await okJson<Completed>(await completeTask(asGabriel, task.id)); // rollSeq 0 -> 1
    await okJson<Completed>(await completeTask(asGabriel, task.id)); // rollSeq 1 -> 2
    const beforeUndo = await prisma.task.findUniqueOrThrow({ where: { id } });
    const ruleBeforeUndo = await ruleRow(task.id);
    if (!ruleBeforeUndo) throw new Error("rule missing");
    expect(ruleBeforeUndo.rollSeq).toBe(2);
    // NOTE: What a THIRD completion's pre-lock read would have captured just before the undo below
    // commits: a deterministic, necessary-and-sufficient reproduction of the race (same reasoning as
    // the "rule replaced mid-request" test above: an undo and a completion take the same task row
    // FOR UPDATE, so genuine HTTP-level interleaving between a completion's pre-lock read and a
    // concurrent undo's commit isn't constructible either).
    const staleSeen = {
      dueAt: beforeUndo.dueAt,
      startAt: beforeUndo.startAt,
      rollSeq: ruleBeforeUndo.rollSeq,
      recurrenceId: ruleBeforeUndo.id,
    };
    await okJson(await reopenTask(asGabriel, task.id)); // rollSeq 2 -> 1, deletes the 2nd completion
    const afterUndo = await prisma.task.findUniqueOrThrow({ where: { id } });
    const ruleAfterUndo = await ruleRow(task.id);
    if (!ruleAfterUndo) throw new Error("rule missing");
    expect(ruleAfterUndo.rollSeq).toBe(1);
    const rollingTask: RollingTask = {
      id,
      dueAt: afterUndo.dueAt,
      startAt: afterUndo.startAt,
      allDay: afterUndo.allDay,
      timezone: afterUndo.timezone,
      recurrence: ruleAfterUndo,
    };
    const actor: RollActor = { userId: gabriel.id, via: "WEB", orgId: 1n };
    const outcome = await prisma.$transaction((tx) =>
      inOrganization(1n, () =>
        completeOccurrence(tx, rollingTask, {
          seen: staleSeen,
          actor,
          now: new Date(),
        }),
      ),
    );
    expect(outcome.kind).toBe("rolled");
    const rows = await completionRows(task.id);
    // NOTE: The completion this race just created must be stamped with the FRESH, locked sequence
    // (1, what the undo left it at), never the stale pre-lock one (2, what the racer saw before the
    // undo ran): stamping the stale value here is exactly what let the next real completion below
    // collide with it.
    expect(rows.at(-1)?.seq).toBe(1);
    expect(await ruleRow(task.id)).toMatchObject({ rollSeq: 2 });
    const next = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(next.rolled).not.toBeNull();
    expect(await completionRows(task.id)).toHaveLength(3);
  });

  // NOTE: A task with no due date ever records its start's before/after through the same due-shaped
  // columns `occurrenceOf` reads (`occurrenceDueAt`/`nextDueAt`), which is only safe to read back as
  // the START field when `hadDueAt` says so. Recording `hadDueAt` wrong here would make undo compare
  // that value against the task's `dueAt` (always null for this task) instead of its `startAt`, and
  // refuse an otherwise-undoable reopen.
  test("reopen undoes a roll for a task with only a start date, with no due date at any point", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { startAt: `${start}T08:30:00-03:00` },
      { spec: "daily" },
    );
    expect(task.dueAt).toBeNull();
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task).toMatchObject({
      dueAt: null,
      startAt: `${start.add({ days: 1 })}T08:30:00-03:00`,
    });
    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened).toMatchObject({
      dueAt: null,
      startAt: `${start}T08:30:00-03:00`,
    });
    expect(await completionRows(task.id)).toHaveLength(0);
  });

  // NOTE: Due and start were equal before the roll, so they roll to the same next date too, and
  // `occurrenceOf`'s due-or-start fallback cannot tell "dueAt was cleared, startAt happens to still
  // match" from "nothing changed". The eligibility check has to compare each field by what the
  // completion recorded it meant (`hadDueAt`), not by the task's current shape.
  test("reopen is refused when dueAt is cleared after a roll where it equalled startAt", async () => {
    const { asGabriel, project } = await setup();
    const due = today().add({ days: 2 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: `${due}T09:00:00-03:00`, startAt: `${due}T09:00:00-03:00` },
      { spec: "daily" },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task).toMatchObject({
      dueAt: `${due.add({ days: 1 })}T09:00:00-03:00`,
      startAt: `${due.add({ days: 1 })}T09:00:00-03:00`,
    });
    await okJson(await patchTask(asGabriel, task.id, { dueAt: null }));
    const refused = await reopenTask(asGabriel, task.id);
    expect(refused.status).toBe(422);
    expect(await completionRows(task.id)).toHaveLength(1);
    const untouched = await readTask(asGabriel, task.id);
    expect(untouched.dueAt).toBeNull();
    expect(untouched.startAt).toBe(`${due.add({ days: 1 })}T09:00:00-03:00`);
  });

  // NOTE: A PATCH that only changes the task's timezone leaves the stored instant untouched (it is a
  // redisplay, not a move), so `dueOk`/`startOk` alone would still agree with the roll. For an
  // all-day task that instant IS noon in the zone it was placed in; changing the zone afterward reads
  // that same instant as a different hour, which restoring it would silently carry into the
  // reopened task (measured: 11:00 instead of noon).
  // NOTE: Bogotá and Lima are both fixed at -05:00, no daylight saving ever, so a timezone-only PATCH
  // between them never re-places an all-day date's instant (`resolveDates` recomputing it in the new
  // zone lands on the exact same one it already had): `dueOk`/`startOk` alone would still agree with
  // the roll, and only a dedicated timezone check catches this.
  test("reopen is refused when the task's timezone changed since the roll, even though no date did", async () => {
    const { asGabriel, project } = await setup();
    const due = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: due.toString(), timezone: "America/Bogota" },
      { spec: "monthly", timezone: "America/Bogota" },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, { timezone: "America/Lima" }),
    );
    // NOTE: Confirms the premise: the instant genuinely did not move.
    expect(patched.dueAt).toBe(done.task.dueAt);
    const refused = await reopenTask(asGabriel, task.id);
    expect(refused.status).toBe(422);
    expect(await completionRows(task.id)).toHaveLength(1);
  });

  test("reopen is refused when allDay changed since the roll, even though the instant didn't", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: `${start.toString()}T12:00:00-03:00`, timezone: TZ },
      { spec: "daily" },
    );
    expect(task.allDay).toBe(false);
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task.allDay).toBe(false);
    const nextDay = start.add({ days: 1 });
    // NOTE: The rolled occurrence happens to already fall exactly at noon (a timed roll just adds a
    // day to the same wall-clock time, and the fixture picked noon on purpose), which is what makes
    // the next PATCH change ONLY `allDay` and nothing else checked before this fix: same instant,
    // same timezone, same due/start shape.
    expect(done.task.dueAt).toBe(noon(nextDay));
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, { dueAt: nextDay.toString() }),
    );
    expect(patched.allDay).toBe(true);
    expect(patched.dueAt).toBe(noon(nextDay));
    const refused = await reopenTask(asGabriel, task.id);
    expect(refused.status).toBe(422);
    expect(await completionRows(task.id)).toHaveLength(1);
  });

  test("undoing a roll takes the start date back with the due date, and a counted-from-completion anchor back to what it was", async () => {
    const { asGabriel, project } = await setup();
    const due = today().add({ days: 2 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: `${due}T18:00:00-03:00`, startAt: `${due}T09:00:00-03:00` },
      { spec: "every:7d!", dtstart: today().subtract({ days: 20 }).toString() },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task).toMatchObject({
      startAt: `${today().add({ days: 7 })}T09:00:00-03:00`,
      dueAt: `${today().add({ days: 7 })}T18:00:00-03:00`,
    });
    expect(done.task.recurrence?.dtstart).toBe(today().toString());
    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened).toMatchObject({
      startAt: `${due}T09:00:00-03:00`,
      dueAt: `${due}T18:00:00-03:00`,
    });
    expect(reopened.recurrence?.dtstart).toBe(
      today().subtract({ days: 20 }).toString(),
    );
  });

  // NOTE: Reconstructing the start date from the due date's wall-clock span breaks when the due date
  // crosses a daylight-saving change the start date does not: rolling from 13/03/2027 pushes the due
  // time from 02:30 to 03:30 (the spring-forward gap that Sunday), so the naive span between the two
  // due dates is 25 hours, not 24, and applying that span to the start date used to land it an hour
  // off on undo. The completion now records the start date's own before/after and restores it
  // exactly instead.
  test("undoing a roll across a spring-forward gap restores the start date exactly, not by the due date's span", async () => {
    const { asGabriel, project } = await setup();
    const NY = "America/New_York";
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      {
        dueAt: "2027-03-13T02:30:00-05:00",
        startAt: "2027-03-12T09:00:00-05:00",
        timezone: NY,
      },
      { spec: "daily" },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task).toMatchObject({
      dueAt: "2027-03-14T03:30:00-04:00",
      startAt: "2027-03-13T09:00:00-05:00",
    });
    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened).toMatchObject({
      dueAt: "2027-03-13T02:30:00-05:00",
      startAt: "2027-03-12T09:00:00-05:00",
    });
  });

  test("reopen is refused when only the start date moved since the roll, even with the due date unchanged", async () => {
    const { asGabriel, project } = await setup();
    const due = today().add({ days: 2 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: `${due}T18:00:00-03:00`, startAt: `${due}T09:00:00-03:00` },
      { spec: "daily" },
    );
    await okJson(await completeTask(asGabriel, task.id));
    await okJson(
      await patchTask(asGabriel, task.id, {
        startAt: `${due.add({ days: 1 })}T10:00:00-03:00`,
      }),
    );
    const refused = await reopenTask(asGabriel, task.id);
    expect(refused.status).toBe(422);
    expect(await completionRows(task.id)).toHaveLength(1);
    expect((await readTask(asGabriel, task.id)).dueAt).toBe(
      `${due.add({ days: 1 })}T18:00:00-03:00`,
    );
  });

  // NOTE: Pacific/Kiritimati (UTC+14) placed at noon is already the next calendar day in UTC. A rule
  // kept in UTC must still roll the task forward a real day in the roll AND in the preview: reading
  // the due day through the rule's zone instead of the task's collapsed the "next" occurrence back
  // onto the exact instant it started from, which the database's forward-only CHECK on
  // task_completions would otherwise reject outright.
  test("an all-day task far from its rule's zone still advances, in the preview and in the roll", async () => {
    const { asGabriel, project } = await setup();
    const KIRITIMATI = "Pacific/Kiritimati";
    const due = today().add({ days: 3 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: due.toString(), timezone: KIRITIMATI },
      { spec: "daily", timezone: "UTC" },
    );
    const preview = await okJson<{ next: string[] }>(
      await previewTask(asGabriel, task.id, "?count=2"),
    );
    expect(preview.next).toEqual([
      `${due.add({ days: 1 })}T12:00:00+14:00`,
      `${due.add({ days: 2 })}T12:00:00+14:00`,
    ]);
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task.dueAt).toBe(`${due.add({ days: 1 })}T12:00:00+14:00`);
  });

  test("a series that runs out completes the task for good, and reopening it lets it be completed again", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { rrule: "FREQ=DAILY;COUNT=2" },
    );
    const rolled = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(rolled.rolled?.nextDueAt).toBe(noon(start.add({ days: 1 })));
    const last = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(last.rolled).toBeNull();
    expect(last.task.doneAt).not.toBeNull();
    expect(last.task.status.category).toBe("DONE");
    expect((await completionRows(task.id)).map((c) => c.nextDueAt)).toEqual([
      new Date(noon(start.add({ days: 1 }))),
      null,
    ]);

    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened.doneAt).toBeNull();
    expect(await completionRows(task.id)).toHaveLength(1);
    const again = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(again.task.doneAt).not.toBeNull();
    expect(await completionRows(task.id)).toHaveLength(2);
  });

  test("a cancelled recurring task that is completed rolls back open, into the default status", async () => {
    const { asGabriel, project } = await setup();
    const cancelled = await statusNamed(asGabriel, "Cancelado");
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString(), statusId: cancelled.id },
      { spec: "daily" },
    );
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.rolled?.nextDueAt).toBe(noon(start.add({ days: 1 })));
    expect(done.task).toMatchObject({
      doneAt: null,
      status: { name: "A fazer" },
    });
    const [rolled] = await taskActivities(task.id, "task.rolled");
    expect(rolled?.before).toMatchObject({ statusId: cancelled.id });
    expect(rolled?.after).toMatchObject({ statusId: done.task.statusId });
  });

  test("undoing a roll made under an earlier rule keeps the rule set since", async () => {
    const { asGabriel, project } = await setup();
    const due = today().add({ days: 2 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: due.toString() },
      { spec: "every:7d!", dtstart: today().subtract({ days: 20 }).toString() },
    );
    await okJson(await completeTask(asGabriel, task.id));
    const later = today().add({ days: 5 }).toString();
    await okJson(
      await putRecurrence(asGabriel, task.id, {
        spec: "every:3d",
        dtstart: later,
      }),
    );
    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened.dueAt).toBe(noon(due));
    expect(reopened.recurrence).toMatchObject({
      rrule: "FREQ=DAILY;INTERVAL=3",
      dtstart: later,
      mode: "CALENDAR",
    });
    expect(await completionRows(task.id)).toHaveLength(0);
  });

  // NOTE: The roll being undone is the ONLY completion made under the current rule; the one before it
  // belongs to a rule that was since replaced (its `recurrenceId` is nulled by the delete, but the row
  // itself stays, keeping the history). Finding "the previous roll under the current rule" has to
  // filter by that identity, not just take whatever is left most recently, or an earlier rule's own
  // history leaks into `lastRolledAt`.
  test("undoing the only roll made under a rule clears lastRolledAt, not an earlier rule's own", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "daily" },
    );
    await okJson(await completeTask(asGabriel, task.id));
    expect((await ruleRow(task.id))?.lastRolledAt).not.toBeNull();
    await okJson(await putRecurrence(asGabriel, task.id, { spec: "every:2d" }));
    await okJson(await completeTask(asGabriel, task.id));
    expect(await completionRows(task.id)).toHaveLength(2);
    await okJson(await reopenTask(asGabriel, task.id));
    expect(await completionRows(task.id)).toHaveLength(1);
    expect((await ruleRow(task.id))?.lastRolledAt).toBeNull();
  });

  // NOTE: Round 18 review repro: `setRecurrence` used to reject an exhausted series (`next.length
  // === 0`) BEFORE checking whether the submitted rule is the SAME one already stored, so
  // resubmitting the exact unchanged rule while the task sits on its own FINAL occurrence (nothing
  // left ahead of it, but the occurrence itself is still open) 422ed with `never_occurs` instead of
  // being the documented no-op. Fixed by checking `sameRule` first.
  test("PUT with the exact same rule is a no-op even once the series has nothing left ahead of it", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task, rule } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { rrule: "FREQ=DAILY;COUNT=2" },
    );
    // NOTE: One completion rolls the task onto its SECOND (and final) occurrence; the series has
    // nothing left ahead of THAT occurrence, but it is still open, never completed. The resubmit
    // repeats `dtstart` too: the review's own repro (and `sameRule`'s own check) compares against
    // the rule's ORIGINAL anchor, not the task's current position, and omitting `dtstart` here would
    // resolve a brand new anchor at the task's current due date instead of exercising the no-op path.
    await okJson(await completeTask(asGabriel, task.id));
    const before = await ruleRow(task.id);
    const resubmitted = await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, {
        rrule: "FREQ=DAILY;COUNT=2",
        dtstart: rule.dtstart,
      }),
    );
    expect(resubmitted.rrule).toBe(rule.rrule);
    expect(resubmitted.next).toEqual([]);
    // NOTE: A true no-op keeps the SAME row (id unchanged), not a delete-and-recreate under an
    // identical rrule string.
    expect((await ruleRow(task.id))?.id).toEqual(before?.id);
  });

  test("a series completed for good and reopened through PATCH or the board can be completed again", async () => {
    const { asGabriel, project } = await setup();
    const todo = await statusNamed(asGabriel, "A fazer");
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { rrule: "FREQ=DAILY;COUNT=2" },
    );
    await okJson(await completeTask(asGabriel, task.id));
    const closed = async () => {
      const last = await okJson<Completed>(
        await completeTask(asGabriel, task.id),
      );
      expect(last.task.doneAt).not.toBeNull();
    };
    await closed();
    await okJson(await patchTask(asGabriel, task.id, { statusId: todo.id }));
    await closed();
    await okJson(
      await reorderTasks(asGabriel, { ids: [task.id], statusId: todo.id }),
    );
    await closed();
    expect((await completionRows(task.id)).map((c) => c.nextDueAt)).toEqual([
      new Date(noon(start.add({ days: 1 }))),
      null,
    ]);
  });

  test("a rule set on a task that is already done waits for it to be reopened, then rolls", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString(), statusId: done.id },
      { spec: "daily" },
    );
    expect((await readTask(asGabriel, task.id)).doneAt).not.toBeNull();
    await okJson(await reopenTask(asGabriel, task.id));
    const rolled = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(rolled.rolled?.nextDueAt).toBe(noon(start.add({ days: 1 })));
  });

  test("weekly:sex previews five Fridays at noon in the zone asked, with no task", async () => {
    const { asGabriel } = await setup();
    const fridays = async (tz: string) =>
      (
        await okJson<RuleBody>(
          await previewSpec(asGabriel, {
            spec: "weekly:sex",
            dtstart: "2026-09-18",
            tz,
          }),
        )
      ).next;
    expect(await fridays(TZ)).toEqual([
      "2026-09-18T12:00:00-03:00",
      "2026-09-25T12:00:00-03:00",
      "2026-10-02T12:00:00-03:00",
      "2026-10-09T12:00:00-03:00",
      "2026-10-16T12:00:00-03:00",
    ]);
    expect(await fridays("UTC")).toEqual([
      "2026-09-18T12:00:00+00:00",
      "2026-09-25T12:00:00+00:00",
      "2026-10-02T12:00:00+00:00",
      "2026-10-09T12:00:00+00:00",
      "2026-10-16T12:00:00+00:00",
    ]);
  });

  test("the preview refuses what PUT would refuse", async () => {
    const { asGabriel } = await setup();
    for (const [body, status] of [
      [{ spec: "weekly:sex!" }, 422],
      [{ spec: "daily", rrule: "FREQ=DAILY" }, 422],
      [{}, 422],
      [{ rrule: "daily" }, 422],
      [{ spec: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30" }, 422],
      // NOTE: The same impossible constraint (February never has 30 days), but DAILY reaches
      // rrule-temporal's iteration cap instead of the non-throwing "series exhausted" path YEARLY
      // takes; without a spec-error translation this used to be an uncaught 500, not a 422.
      [{ spec: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30" }, 422],
      [{ spec: "daily", dtstart: "2026-02-30" }, 422],
      [{ spec: "daily", tz: "Mars/Olympus" }, 422],
      [{ spec: "daily", tz: "UTC", timezone: TZ }, 422],
      [{ spec: "daily", count: 367 }, 422],
      [{ spec: "daily", offsetDays: 400 }, 422],
    ] as const) {
      expect(
        `${JSON.stringify(body)} ${(await previewSpec(asGabriel, body)).status}`,
      ).toBe(`${JSON.stringify(body)} ${status}`);
    }
  });

  test("PUT defaults the anchor to the due date's day and the zone to the task's, and only a change is recorded", async () => {
    const { asGabriel, project } = await setup();
    const due = today().add({ days: 3 });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      dueAt: due.toString(),
      timezone: "UTC",
    });
    const set = await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, { spec: "daily" }),
    );
    expect(set).toMatchObject({ dtstart: due.toString(), timezone: "UTC" });
    expect(set.next[0]).toBe(`${due.add({ days: 1 })}T12:00:00+00:00`);
    await okJson(await putRecurrence(asGabriel, task.id, { spec: "daily" }));
    expect(await taskActivities(task.id, "recurrence.set")).toHaveLength(1);
    const moved = await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, {
        spec: "every:2d",
        dtstart: due.subtract({ days: 1 }).toString(),
        timezone: TZ,
      }),
    );
    expect(moved).toMatchObject({
      rrule: "FREQ=DAILY;INTERVAL=2",
      dtstart: due.subtract({ days: 1 }).toString(),
      timezone: TZ,
    });
    const sets = await taskActivities(task.id, "recurrence.set");
    expect(sets).toHaveLength(2);
    expect(sets[1]?.before).toMatchObject({ rrule: "FREQ=DAILY" });
    expect(sets[1]?.after).toMatchObject({ rrule: "FREQ=DAILY;INTERVAL=2" });
    const evening = await createTask(asGabriel, {
      title: "à noite",
      projectId: project.id,
      dueAt: `${due}T22:30:00-03:00`,
    });
    // NOTE: 22:30 in São Paulo is already the next day in UTC; the anchor is the day in the rule's zone.
    expect(
      await okJson<RuleBody>(
        await putRecurrence(asGabriel, evening.id, { spec: "daily" }),
      ),
    ).toMatchObject({ dtstart: due.toString(), timezone: TZ });
    expect(
      (
        await putRecurrence(asGabriel, task.id, {
          spec: "daily",
          dtstart: "amanhã",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await putRecurrence(asGabriel, task.id, {
          rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await putRecurrence(asGabriel, task.id, {
          rrule: "FREQ=DAILY;COUNT=2",
          dtstart: "2020-01-01",
        })
      ).status,
    ).toBe(422);
  });

  test("GET /tasks/:id carries the rule; DELETE removes it and keeps the history", async () => {
    const { asGabriel, project } = await setup();
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: today().add({ days: 1 }).toString() },
      { spec: "weekly:seg" },
    );
    expect((await readTask(asGabriel, task.id)).recurrence).toMatchObject({
      rrule: "FREQ=WEEKLY;BYDAY=MO",
      shorthand: "weekly:seg",
    });
    await okJson(await completeTask(asGabriel, task.id));
    expect(
      await okJson<{ success: boolean }>(
        await deleteRecurrence(asGabriel, task.id),
      ),
    ).toEqual({
      success: true,
    });
    expect((await readTask(asGabriel, task.id)).recurrence).toBeNull();
    expect(await completionRows(task.id)).toHaveLength(1);
    const [removed] = await taskActivities(task.id, "recurrence.removed");
    expect(removed?.before).toMatchObject({ rrule: "FREQ=WEEKLY;BYDAY=MO" });
    await okJson(await deleteRecurrence(asGabriel, task.id));
    expect(await taskActivities(task.id, "recurrence.removed")).toHaveLength(1);
    const plain = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(plain.rolled).toBeNull();
    expect(plain.task.doneAt).not.toBeNull();
    expect((await previewTask(asGabriel, task.id)).status).toBe(404);
  });

  test("the task preview shows the next rolls in the task's zone, and the history lists newest first", async () => {
    const { asGabriel, project } = await setup();
    const start = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: start.toString() },
      { spec: "every:2d" },
    );
    const preview = await okJson<RuleBody>(
      await previewTask(asGabriel, task.id, "?count=3"),
    );
    expect(preview.next).toEqual(
      [2, 4, 6].map((days) => noon(start.add({ days }))),
    );
    await okJson(await completeTask(asGabriel, task.id, { note: "primeira" }));
    await okJson(await completeTask(asGabriel, task.id));
    const page = await okJson<{
      data: Completion[];
      total: number;
      limit: number;
      offset: number;
    }>(await completionsOf(asGabriel, task.id, "?limit=1"));
    expect(page).toMatchObject({ total: 2, limit: 1, offset: 0 });
    expect(page.data[0]?.occurrenceDueAt).toBe(noon(start.add({ days: 2 })));
    const older = await okJson<{ data: Completion[] }>(
      await completionsOf(asGabriel, task.id, "?limit=1&offset=1"),
    );
    expect(older.data[0]).toMatchObject({
      occurrenceDueAt: noon(start),
      note: "primeira",
    });
    const [firstRoll] = await taskActivities(task.id, "task.rolled");
    expect(firstRoll?.meta).toMatchObject({ note: "primeira" });
  });

  test("setting, replacing or removing a recurrence advances the task's own updatedAt", async () => {
    const { asGabriel, project } = await setup();
    const task = await createTask(asGabriel, {
      title: "tarefa",
      projectId: project.id,
      dueAt: today().add({ days: 1 }).toString(),
    });
    const id = BigInt(task.id);
    const before = await prisma.task.findUniqueOrThrow({ where: { id } });
    // NOTE: The rule lives in its own row; writing it never touches the task's own columns, so
    // Prisma's `@updatedAt` never fires on its own. `GET /tasks/:id` kept reporting the task's last
    // SCALAR change while its `recurrence` was a brand new (or a since-removed) rule.
    await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, { spec: "daily" }),
    );
    const afterSet = await prisma.task.findUniqueOrThrow({ where: { id } });
    expect(afterSet.updatedAt.getTime()).toBeGreaterThan(
      before.updatedAt.getTime(),
    );

    // NOTE: Setting the exact same rule again is the documented no-op and must not bump anything.
    await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, { spec: "daily" }),
    );
    const afterNoop = await prisma.task.findUniqueOrThrow({ where: { id } });
    expect(afterNoop.updatedAt.getTime()).toBe(afterSet.updatedAt.getTime());

    await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, { spec: "weekly" }),
    );
    const afterReplace = await prisma.task.findUniqueOrThrow({ where: { id } });
    expect(afterReplace.updatedAt.getTime()).toBeGreaterThan(
      afterSet.updatedAt.getTime(),
    );

    await okJson(await deleteRecurrence(asGabriel, task.id));
    const afterRemove = await prisma.task.findUniqueOrThrow({ where: { id } });
    expect(afterRemove.updatedAt.getTime()).toBeGreaterThan(
      afterReplace.updatedAt.getTime(),
    );

    // NOTE: Removing a rule that is not there is the documented no-op and must not bump anything.
    await deleteRecurrence(asGabriel, task.id);
    const afterNoopRemove = await prisma.task.findUniqueOrThrow({
      where: { id },
    });
    expect(afterNoopRemove.updatedAt.getTime()).toBe(
      afterRemove.updatedAt.getTime(),
    );
  });

  test("every recurrence route answers 404 for a task the caller cannot see", async () => {
    const { asGabriel, asLucas } = await setup();
    const hidden = await createProject(asLucas, {
      title: "Privado",
      isPrivate: true,
    });
    const { task } = await recurringTask(
      asLucas,
      hidden.id,
      { dueAt: today().add({ days: 1 }).toString() },
      { spec: "daily" },
    );
    const statuses = [
      (await putRecurrence(asGabriel, task.id, { spec: "daily" })).status,
      (await deleteRecurrence(asGabriel, task.id)).status,
      (await previewTask(asGabriel, task.id)).status,
      (await completionsOf(asGabriel, task.id)).status,
      (await getTask(asGabriel, task.id)).status,
    ];
    expect(statuses).toEqual([404, 404, 404, 404, 404]);
    expect(await ruleRow(task.id)).not.toBeNull();
  });

  // NOTE: `listCompletions` checked visibility once, in the lookup that gives it `task.timezone`, and
  // then filtered its own two queries by `taskId` alone; a project turning private in the gap between
  // that lookup and them would still hand back the history. Real HTTP-level interleaving cannot pin
  // this window (there is no lock to wait on and no signal the route exposes), so this spies on
  // `prisma.task.findFirst` itself to run the SAME privatization the real race would, exactly inside
  // the gap the fix closes, rather than sleeping and hoping.
  test("completion history stops leaking once the project turns private mid-request", async () => {
    const { asGabriel, asLucas } = await setup();
    const shared = await createProject(asLucas, { title: "Equipe" });
    const { task } = await recurringTask(
      asLucas,
      shared.id,
      { dueAt: today().add({ days: 1 }).toString() },
      { spec: "daily" },
    );
    await completeTask(asLucas, task.id);

    const original = appPrisma.task.findFirst.bind(appPrisma.task);
    appPrisma.task.findFirst = (async (
      ...args: Parameters<typeof original>
    ) => {
      const result = await original(...args);
      await prisma.project.update({
        where: { id: BigInt(shared.id) },
        data: { isPrivate: true },
      });
      return result;
    }) as typeof appPrisma.task.findFirst;
    try {
      const res = await completionsOf(asGabriel, task.id);
      const body = await okJson<{ total: number; data: Completion[] }>(res);
      expect(body.total).toBe(0);
      expect(body.data).toEqual([]);
    } finally {
      appPrisma.task.findFirst = original;
    }
  });

  // NOTE: Same class of race as the completion-history one above, this time against the preview:
  // `previewTaskRecurrence` reads the task, its recurrence and its completion history as three
  // separate queries. Round 17 review repro: a project turning private between the first read and
  // the other two could still hand back a rule or history read a moment after access was revoked,
  // since only the first was filtered by `taskVisibleWhere`. Fixed the same way as
  // `listCompletions`'s own history query: the recurrence and history reads re-apply
  // `taskVisibleWhere` directly on themselves (`task: taskVisibleWhere(viewer)` through each row's
  // own relation to its task) rather than trusting the first read to still hold — each is now a
  // fresh, self-contained visibility check, not a snapshot inherited from an earlier statement. This
  // spies on `prisma.task.findFirst` (the first read) to run the SAME privatization the real race
  // would, exactly inside the gap the fix closes; being a plain statement (not one held inside a
  // transaction), the recurrence read that follows genuinely sees the just-committed change.
  test("the recurrence preview stops leaking once the project turns private mid-request", async () => {
    const { asGabriel, asLucas } = await setup();
    const shared = await createProject(asLucas, { title: "Equipe" });
    const { task } = await recurringTask(
      asLucas,
      shared.id,
      { dueAt: today().add({ days: 1 }).toString() },
      { spec: "daily" },
    );

    const original = appPrisma.task.findFirst.bind(appPrisma.task);
    appPrisma.task.findFirst = (async (
      ...args: Parameters<typeof original>
    ) => {
      const result = await original(...args);
      await prisma.project.update({
        where: { id: BigInt(shared.id) },
        data: { isPrivate: true },
      });
      return result;
    }) as typeof appPrisma.task.findFirst;
    try {
      const res = await previewTask(asGabriel, task.id);
      expect(res.status).toBe(404);
    } finally {
      appPrisma.task.findFirst = original;
    }
  });

  test("recurringWhere tells the tasks with a rule from the ones without", async () => {
    const { asGabriel, project } = await setup();
    const { task: repeating } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: today().add({ days: 1 }).toString() },
      { spec: "daily" },
    );
    const plain = await createTask(asGabriel, {
      title: "comum",
      projectId: project.id,
    });
    const ids = async (recurring: boolean) =>
      (
        await prisma.task.findMany({
          where: recurringWhere(recurring),
          select: { id: true },
          orderBy: { id: "asc" },
        })
      ).map((row) => row.id.toString());
    expect(await ids(true)).toEqual([repeating.id]);
    expect(await ids(false)).toEqual([plain.id]);
    await okJson(await deleteRecurrence(asGabriel, repeating.id));
    expect(await ids(true)).toEqual([]);
  });

  test("a PATCH that completes and switches the task to all-day persists the roll's new shape", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: `${tomorrow.toString()}T15:00:00-03:00` },
      { spec: "daily" },
    );
    expect(task.allDay).toBe(false);
    const done = await statusNamed(asGabriel, "Concluído");
    // NOTE: A bare date (no time, no offset) resolves to an all-day date; completing in the same
    // request that switches the shape used to persist the roll's placement (correctly computed for
    // the new shape) under the row's OLD `allDay` flag, leaving `dueAt` at noon while `allDay` still
    // read `false`.
    const patched = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        dueAt: tomorrow.toString(),
      }),
    );
    expect(patched.doneAt).toBeNull();
    expect(patched.allDay).toBe(true);
    expect(patched.dueAt).toBe(noon(tomorrow.add({ days: 1 })));
    const fresh = await readTask(asGabriel, task.id);
    expect(fresh.allDay).toBe(true);
    expect(fresh.dueAt).toBe(noon(tomorrow.add({ days: 1 })));
  });

  test("a rule replaced mid-request never lets a stale pre-lock sequence collide with the new rule", async () => {
    const { asGabriel, gabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    // NOTE: History under the OLD rule so its `rollSeq` is not the default 0, matching the race this
    // guards: a non-zero pre-lock count stamped on a replacement whose own sequence starts fresh.
    await okJson<Completed>(await completeTask(asGabriel, task.id));
    const staleRule = await ruleRow(task.id);
    if (!staleRule) throw new Error("rule missing");
    expect(staleRule.rollSeq).toBe(1);

    // A `PUT` deletes the old rule and creates a brand-new one (a new id, its own `rollSeq` back at
    // 0), simulating one that committed strictly between a completion's pre-lock read (captured
    // above) and its lock acquisition.
    await okJson<RuleBody>(
      await putRecurrence(asGabriel, task.id, { spec: "daily" }),
    );
    const newRule = await ruleRow(task.id);
    if (!newRule) throw new Error("rule missing");
    expect(newRule.id).not.toBe(staleRule.id);
    expect(newRule.rollSeq).toBe(0);

    // NOTE: Two REAL completions under the new rule so its own sequence reaches the exact number
    // (1) the stale pre-lock read below carries: without the recurrenceId check, that stale value
    // would collide with the second of these two genuine completions instead of merely landing on an
    // empty slot, which is what actually proves the CHECK trusts the right rule's count, not just
    // that the eventual storage happens to still work out.
    await okJson<Completed>(await completeTask(asGabriel, task.id));
    await okJson<Completed>(await completeTask(asGabriel, task.id));
    const newRuleAfterTwoRolls = await ruleRow(task.id);
    if (!newRuleAfterTwoRolls) throw new Error("rule missing");
    expect(newRuleAfterTwoRolls.rollSeq).toBe(2);

    const currentTask = await prisma.task.findUniqueOrThrow({ where: { id } });
    const rollingTask: RollingTask = {
      id,
      dueAt: currentTask.dueAt,
      startAt: currentTask.startAt,
      allDay: currentTask.allDay,
      timezone: currentTask.timezone,
      recurrence: newRuleAfterTwoRolls,
    };
    const actor: RollActor = { userId: gabriel.id, via: "WEB", orgId: 1n };
    // NOTE: Calling `completeOccurrence` directly, with a `seen` captured under the OLD rule, is the
    // deterministic, necessary-and-sufficient reproduction of the race: both a completion and the
    // `PUT` above take the same task row `FOR UPDATE`, so Postgres's FIFO lock queue (relied on by
    // the concurrency tests elsewhere in this file) forecloses actually interleaving them through the
    // HTTP surface, the `PUT` can only ever run fully before or fully after a completion request's
    // own lock wait, never inside the microscopic gap between its pre-lock read and that wait.
    const firstAfterReplace = await prisma.$transaction((tx) =>
      inOrganization(1n, () =>
        completeOccurrence(tx, rollingTask, {
          seen: {
            dueAt: currentTask.dueAt,
            startAt: currentTask.startAt,
            rollSeq: staleRule.rollSeq,
            recurrenceId: staleRule.id,
          },
          actor,
          now: new Date(),
        }),
      ),
    );
    // NOTE: Without the recurrenceId check, `seenSeq` would trust the stale value (1, the OLD rule's
    // count) and find it colliding with the second real completion above (also stamped seq: 1 under
    // the NEW rule), misreading this as a duplicate of a completion under a DIFFERENT rule entirely.
    expect(firstAfterReplace.kind).toBe("rolled");
    expect(await completionRows(task.id)).toHaveLength(4);
    expect(await ruleRow(task.id)).toMatchObject({ rollSeq: 3 });

    const finalCompletion = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(finalCompletion.rolled).not.toBeNull();
    expect(await completionRows(task.id)).toHaveLength(5);
  });

  test("a losing PATCH's timezone change still re-anchors the winner's rolled all-day date", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString(), timezone: TZ },
      { spec: "daily" },
    );
    expect(task.allDay).toBe(true);
    const id = BigInt(task.id);
    const done = await statusNamed(asGabriel, "Concluído");
    const NEW_TZ = "America/New_York";

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: queued in this order so the FIFO lock queue guarantees the plain completion rolls first
    // and the timezone PATCH, reading its own occurrence already completed, is the duplicate.
    const winner = completeTask(asGabriel, task.id);
    await waitForLockWaiters(1);
    const loser = patchTask(asGabriel, task.id, {
      statusId: done.id,
      timezone: NEW_TZ,
    });
    await waitForLockWaiters(2);
    release();
    await holder;
    const winnerResult = await okJson<Completed>(await winner);
    expect(winnerResult.rolled).not.toBeNull();
    const loserResult = await okJson<Task>(await loser);
    expect(loserResult.doneAt).toBeNull();
    expect(loserResult.timezone).toBe(NEW_TZ);

    // NOTE: `dateData` dropped wholesale on a `duplicate` outcome used to also drop this: the winning
    // occurrence's all-day date is not the loser's own stale move (that part IS correctly dropped,
    // see the NOTE at the fix site), it is a re-anchor of whatever occurrence the winner just rolled
    // to, so it must survive the loser losing. Asserted by wall-clock shape (noon, right calendar
    // day) in the NEW zone rather than a hardcoded offset, since the exact UTC offset of an
    // `America/New_York` noon depends on the DST the test happens to run under.
    const fresh = await readTask(asGabriel, task.id);
    expect(fresh.timezone).toBe(NEW_TZ);
    const zoned = Temporal.Instant.from(
      fresh.dueAt as string,
    ).toZonedDateTimeISO(NEW_TZ);
    expect(zoned.hour).toBe(12);
    expect(zoned.minute).toBe(0);
    expect(zoned.toPlainDate().toString()).toBe(
      tomorrow.add({ days: 1 }).toString(),
    );
  });

  test("a losing PATCH's own explicit date does not swallow its timezone re-anchor of the winner's", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString(), timezone: TZ },
      { spec: "daily" },
    );
    expect(task.allDay).toBe(true);
    const id = BigInt(task.id);
    const done = await statusNamed(asGabriel, "Concluído");
    const NEW_TZ = "America/New_York";

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: Same FIFO-ordered race as the test above, but the loser's own PATCH ALSO sets `dueAt`
    // explicitly: that field is classified as a "move" (`explicitDate.dueAt`), which the duplicate
    // outcome correctly drops as stale, but which used to ALSO skip computing any reanchor for it at
    // all, since `dateReanchor` only ever covered fields the patch left unspecified.
    const winner = completeTask(asGabriel, task.id);
    await waitForLockWaiters(1);
    const loser = patchTask(asGabriel, task.id, {
      statusId: done.id,
      timezone: NEW_TZ,
      dueAt: tomorrow.toString(),
    });
    await waitForLockWaiters(2);
    release();
    await holder;
    const winnerResult = await okJson<Completed>(await winner);
    expect(winnerResult.rolled).not.toBeNull();
    const loserResult = await okJson<Task>(await loser);
    expect(loserResult.doneAt).toBeNull();
    expect(loserResult.timezone).toBe(NEW_TZ);

    const fresh = await readTask(asGabriel, task.id);
    expect(fresh.timezone).toBe(NEW_TZ);
    const zoned = Temporal.Instant.from(
      fresh.dueAt as string,
    ).toZonedDateTimeISO(NEW_TZ);
    expect(zoned.hour).toBe(12);
    expect(zoned.minute).toBe(0);
    expect(zoned.toPlainDate().toString()).toBe(
      tomorrow.add({ days: 1 }).toString(),
    );
  });

  test("a duplicate roll from a PATCH with nothing else to change writes nothing to the row", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    const done = await statusNamed(asGabriel, "Concluído");

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: queued in this order so the FIFO lock queue guarantees the completion rolls first and the
    // bare status-move PATCH, reading its own occurrence already completed, is the duplicate, with
    // nothing else in the request that should have written anything at all.
    const winner = completeTask(asGabriel, task.id);
    await waitForLockWaiters(1);
    const loser = patchTask(asGabriel, task.id, { statusId: done.id });
    await waitForLockWaiters(2);
    release();
    await holder;
    const winnerResult = (await okJson<Completed>(
      await winner,
    )) as Completed & {
      task: Task & { updatedAt: string };
    };
    const loserResult = await okJson<Task>(await loser);
    expect(loserResult.doneAt).toBeNull();
    expect(loserResult.dueAt).toBe(winnerResult.task.dueAt);
    // NOTE: Forcing `updatedAt` before the roll's outcome was known left a phantom bump on the row
    // for a request that changes nothing at all once it turns out to be a duplicate: the column must
    // read exactly what the WINNING completion left it at, not a later value from the loser.
    const row = await prisma.task.findUniqueOrThrow({ where: { id } });
    expect(row.updatedAt.toISOString()).toBe(winnerResult.task.updatedAt);
  });

  test("a duplicate roll from a PATCH that also moves the date publishes nothing", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    const done = await statusNamed(asGabriel, "Concluído");

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;

    const { setPublisher } = await import(
      "@/api/features/realtime/realtime.service"
    );
    const published: Array<{ type: string; taskId: string; action: string }> =
      [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    try {
      // NOTE: queued in this order so the FIFO lock queue guarantees the completion rolls first and
      // the PATCH, reading its own occurrence already completed, is the duplicate. Unlike the "nothing
      // else to change" test above, this PATCH ALSO moves `dueAt` explicitly: `nothingElse` (computed
      // BEFORE the roll's outcome is known) reads that as "something changed" even though a duplicate
      // outcome drops the date wholesale, which used to still reach `emit` and publish `tasks.changed`
      // (action "updated") for a request that wrote nothing at all.
      const winner = completeTask(asGabriel, task.id);
      await waitForLockWaiters(1);
      const loser = patchTask(asGabriel, task.id, {
        statusId: done.id,
        dueAt: tomorrow.add({ days: 5 }).toString(),
      });
      await waitForLockWaiters(2);
      release();
      await holder;
      const winnerResult = (await okJson<Completed>(
        await winner,
      )) as Completed & { task: Task & { updatedAt: string } };
      const loserResult = await okJson<Task>(await loser);
      expect(loserResult.doneAt).toBeNull();
      expect(loserResult.dueAt).toBe(winnerResult.task.dueAt);
    } finally {
      setPublisher(() => undefined);
    }
    // NOTE: The winning completion legitimately publishes its own "rolled" event; the assertion is
    // that the LOSER's no-op never publishes anything alongside it, never that nothing is published
    // for this task at all.
    const forThisTask = published.filter(
      (event) => event.type === "tasks.changed" && event.taskId === task.id,
    );
    expect(forThisTask.map((event) => event.action)).toEqual(["rolled"]);
  });

  test("a dateless completing PATCH racing a plain completion is checked for duplicate before closing the task", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    const done = await statusNamed(asGabriel, "Concluído");

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: queued in this order so the FIFO lock queue guarantees the plain completion rolls first;
    // the PATCH clears its own date on the way in, so by the time it reaches `completeOccurrence`
    // there is no occurrence left to key a candidate on at all, which used to skip the duplicate check
    // entirely and close the task on top of what the winner had just rolled to.
    const winner = completeTask(asGabriel, task.id);
    await waitForLockWaiters(1);
    const loser = patchTask(asGabriel, task.id, {
      statusId: done.id,
      dueAt: null,
    });
    await waitForLockWaiters(2);
    release();
    await holder;
    const winnerResult = await okJson<Completed>(await winner);
    expect(winnerResult.rolled).not.toBeNull();
    const loserResult = await okJson<Task>(await loser);
    expect(loserResult.doneAt).toBeNull();
    expect(loserResult.dueAt).toBe(winnerResult.task.dueAt);
    expect(await completionRows(task.id)).toHaveLength(1);
  });

  test("relation edits from a duplicate PATCH still bump updatedAt", async () => {
    const { asGabriel, project } = await setup();
    const tomorrow = today().add({ days: 1 });
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: tomorrow.toString() },
      { spec: "daily" },
    );
    const id = BigInt(task.id);
    const done = await statusNamed(asGabriel, "Concluído");
    const lucas = await createHuman({
      email: "lucas-assignee@example.com",
      handle: "lucas-assignee",
    });

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
    });
    await holderHasLock;
    // NOTE: queued in this order so the FIFO lock queue guarantees the completion rolls first and the
    // PATCH, reading its own occurrence already completed, is the duplicate; unlike the "nothing else"
    // test above, this PATCH also adds an assignee, which survives the duplicate outcome untouched.
    const winner = completeTask(asGabriel, task.id);
    await waitForLockWaiters(1);
    const loser = patchTask(asGabriel, task.id, {
      statusId: done.id,
      addAssigneeIds: [lucas.id.toString()],
    });
    await waitForLockWaiters(2);
    release();
    await holder;
    const winnerResult = (await okJson<Completed>(
      await winner,
    )) as Completed & {
      task: Task & { updatedAt: string };
    };
    const loserResult = await okJson<Task>(await loser);
    expect(loserResult.doneAt).toBeNull();
    expect(loserResult.assignees.map((a) => a.id)).toContain(
      lucas.id.toString(),
    );
    // NOTE: The assignment is a real change (it has its own join-table row and its own activity), so
    // `updatedAt` must move past what the winning completion alone left it at, unlike the "nothing
    // else" sibling test where it must stay exactly there.
    const row = await prisma.task.findUniqueOrThrow({ where: { id } });
    expect(row.updatedAt.toISOString()).not.toBe(winnerResult.task.updatedAt);
    expect(await taskActivities(task.id, "task.updated")).not.toHaveLength(0);
  });

  // NOTE: fazer-ai/projects#297. The panel reads a task's history only when the task counts some,
  // so the count is the completions on record: none for a plain task, one per roll, and the history
  // kept when the rule goes.
  test("a task counts the completions on record, in every answer, also after its rule is removed", async () => {
    const { asGabriel, project } = await setup();
    const plain = await createTask(asGabriel, {
      title: "simples",
      projectId: project.id,
      dueAt: today().toString(),
    });
    expect(plain.completionsCount).toBe(0);
    const { task } = await recurringTask(
      asGabriel,
      project.id,
      { dueAt: today().toString() },
      { spec: "daily" },
    );
    expect((await readTask(asGabriel, task.id)).completionsCount).toBe(0);
    const done = await okJson<Completed>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task.completionsCount).toBe(1);
    expect((await readTask(asGabriel, task.id)).completionsCount).toBe(1);
    await okJson(await completeTask(asGabriel, task.id));
    expect((await readTask(asGabriel, task.id)).completionsCount).toBe(2);
    expect((await completionRows(task.id)).length).toBe(2);
    expect((await deleteRecurrence(asGabriel, task.id)).status).toBe(200);
    expect((await readTask(asGabriel, task.id)).completionsCount).toBe(2);
    await okJson(await completeTask(asGabriel, plain.id));
    expect((await readTask(asGabriel, plain.id)).completionsCount).toBe(0);
  });
});
