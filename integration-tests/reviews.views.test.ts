import { afterEach, beforeEach, expect, test } from "bun:test";
import { compactTasksIn } from "@/api/features/mcp/tools/compact-task";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  api,
  createKeyByCookie,
  defaultAgentOf,
  json,
  withBearer,
} from "./helpers/principals";
import {
  approveReview,
  cancelReview,
  inReview,
  type ReviewTask,
  scene,
} from "./helpers/reviews";
import { pinClock, releaseClock, searchOk, viewOk } from "./helpers/search";
import {
  createProject,
  createTask,
  type Headers,
  statusNamed,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#259. Where a task under review shows: out of Today's list and number for
// whoever asked and whoever is assigned, in a section of its own for the approver, and nowhere at
// all, counters included, for someone who cannot see it. Every test runs at 22:00 of Wednesday
// 2026-09-23 in São Paulo, like the My tasks file.
const NOW = "2026-09-23T22:00:00-03:00";

interface Today {
  overdue: ReviewTask[];
  today: ReviewTask[];
  inProgress: ReviewTask[];
  awaitingReview: ReviewTask[];
  waiting: ReviewTask[];
  counts: {
    overdue: number;
    today: number;
    todayTotal: number;
    inProgress: number;
    awaitingReview: number;
    waiting: number;
  };
}

interface Counts {
  overdue: number;
  today: number;
  todayTotal: number;
  inProgress: number;
  mine: number;
  awaitingReview: number;
  waitingOnOthers: number;
}

interface ReviewsPage {
  data: ReviewTask[];
  total: number;
  limit: number;
  offset: number;
}

const names = (list: Array<{ title: string }>) =>
  list.map((task) => task.title);

const today = (headers: Headers, name = "today") =>
  viewOk<Today>(headers, name);
const counts = (headers: Headers) => viewOk<Counts>(headers, "counts");
const reviews = (headers: Headers, waitingOn: "me" | "others", query = "") =>
  viewOk<ReviewsPage>(headers, "reviews", `?waitingOn=${waitingOn}${query}`);

// NOTE: Lucas's day: one task due today that is with Gabriel, one that is not, one with no date that
// is with Gabriel too, one overdue, and a task of Ana's that Lucas asked Gabriel to look at.
async function fixture() {
  const ctx = await scene();
  const lucas = { assigneeIds: [ctx.lucas.id.toString()] };
  const inTime = { projectId: ctx.projectId };
  const make = (headers: Headers, body: Record<string, unknown>) =>
    createTask(headers, { ...inTime, ...body });
  const entrega = await make(ctx.asLucas, {
    ...lucas,
    title: "entrega",
    dueAt: "2026-09-23",
  });
  const normal = await make(ctx.asLucas, {
    ...lucas,
    title: "normal",
    dueAt: "2026-09-23",
  });
  const semData = await make(ctx.asLucas, { ...lucas, title: "sem data" });
  const atrasada = await make(ctx.asLucas, {
    ...lucas,
    title: "atrasada",
    dueAt: "2026-09-21",
  });
  const daAna = await make(ctx.asLucas, {
    title: "da ana",
    assigneeIds: [ctx.ana.id.toString()],
    dueAt: "2026-10-20",
  });
  const doGabriel = await make(ctx.asGabriel, {
    title: "do gabriel",
    assigneeIds: [ctx.gabriel.id.toString()],
    dueAt: "2026-09-23",
  });
  await inReview(ctx, entrega);
  await inReview(ctx, semData);
  await inReview(ctx, atrasada);
  await inReview(ctx, daAna);
  return { ...ctx, entrega, normal, semData, atrasada, daAna, doGabriel };
}

describeIntegration("review requests in the views", () => {
  beforeEach(() => pinClock(NOW));
  afterEach(() => releaseClock());

  test("for whoever asked and whoever is assigned, the task leaves Today's list and number and sits in waiting", async () => {
    const ctx = await fixture();
    for (const name of ["today", "mine/today"]) {
      const lucas = await today(ctx.asLucas, name);
      expect(names(lucas.overdue)).toEqual([]);
      expect(names(lucas.today)).toEqual(["normal"]);
      expect(names(lucas.inProgress)).toEqual([]);
      expect(names(lucas.awaitingReview)).toEqual([]);
      // NOTE: oldest request first, whatever the dates: the overdue one and the one with no date
      // are there, and so is Ana's task, which Lucas only asked about.
      expect(names(lucas.waiting)).toEqual([
        "entrega",
        "sem data",
        "atrasada",
        "da ana",
      ]);
      expect(lucas.counts).toMatchObject({
        overdue: 0,
        today: 1,
        todayTotal: 1,
        inProgress: 0,
        awaitingReview: 0,
        waiting: 4,
      });
      expect(lucas.waiting[0]?.review).toMatchObject({
        approver: { handle: "gabriel" },
        requestedBy: { handle: "lucas" },
      });
    }

    // NOTE: Ana did not ask, but the task is hers.
    const ana = await today(ctx.asAna);
    expect(names(ana.waiting)).toEqual(["da ana"]);
    expect(ana.counts).toMatchObject({ todayTotal: 0, waiting: 1 });
  });

  test("for the approver the task is in its own section and counts, whatever its dates", async () => {
    const ctx = await fixture();
    const gabriel = await today(ctx.asGabriel);
    expect(names(gabriel.today)).toEqual(["do gabriel"]);
    expect(names(gabriel.awaitingReview)).toEqual([
      "entrega",
      "sem data",
      "atrasada",
      "da ana",
    ]);
    expect(names(gabriel.waiting)).toEqual([]);
    expect(gabriel.counts).toMatchObject({
      overdue: 0,
      today: 1,
      awaitingReview: 4,
      todayTotal: 5,
      waiting: 0,
    });
  });

  test("the counters follow the lists", async () => {
    const ctx = await fixture();
    expect(await counts(ctx.asLucas)).toMatchObject({
      overdue: 0,
      today: 1,
      todayTotal: 1,
      awaitingReview: 0,
      waitingOnOthers: 4,
    });
    expect(await counts(ctx.asGabriel)).toMatchObject({
      today: 1,
      todayTotal: 5,
      awaitingReview: 4,
      waitingOnOthers: 0,
    });
    expect(await counts(ctx.asAna)).toMatchObject({
      todayTotal: 0,
      awaitingReview: 0,
      waitingOnOthers: 1,
    });

    // NOTE: an answer puts the numbers back: approved leaves everything, cancelled returns to Today.
    expect((await approveReview(ctx.asGabriel, ctx.semData.id)).status).toBe(
      200,
    );
    expect((await cancelReview(ctx.asLucas, ctx.entrega.id)).status).toBe(200);
    expect(await counts(ctx.asGabriel)).toMatchObject({
      todayTotal: 3,
      awaitingReview: 2,
    });
    const lucas = await today(ctx.asLucas);
    expect(names(lucas.today).sort()).toEqual(["entrega", "normal"]);
    expect(names(lucas.waiting)).toEqual(["atrasada", "da ana"]);
    expect(await counts(ctx.asLucas)).toMatchObject({
      today: 2,
      todayTotal: 2,
      waitingOnOthers: 2,
    });
  });

  test("a task in progress that is under review leaves the in progress section too", async () => {
    const ctx = await scene();
    const doing = await statusNamed(ctx.asLucas, "Em progresso");
    const task = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "em andamento",
      assigneeIds: [ctx.lucas.id.toString()],
      statusId: doing.id,
    });
    expect(names((await today(ctx.asLucas)).inProgress)).toEqual([
      "em andamento",
    ]);
    await inReview(ctx, task);
    const view = await today(ctx.asLucas);
    expect(names(view.inProgress)).toEqual([]);
    expect(view.counts.inProgress).toBe(0);
    expect(names(view.waiting)).toEqual(["em andamento"]);
    expect((await counts(ctx.asLucas)).inProgress).toBe(0);
  });

  test("My tasks keeps a task under review where it was, marked", async () => {
    const ctx = await fixture();
    const mine = await viewOk<{
      data: Array<ReviewTask & { due: string }>;
      groups: Record<string, number>;
    }>(ctx.asLucas, "mine");
    const marked = Object.fromEntries(
      mine.data.map((task) => [
        task.title,
        [task.due, task.review?.approver.handle ?? null],
      ]),
    );
    expect(marked).toEqual({
      atrasada: ["today", "gabriel"],
      entrega: ["today", "gabriel"],
      normal: ["today", null],
      "sem data": ["noDate", "gabriel"],
    });
    expect(mine.groups).toMatchObject({ today: 3, noDate: 1 });
    expect((await counts(ctx.asLucas)).mine).toBe(4);
  });

  test("the two lists: waiting on me and waiting on others", async () => {
    const ctx = await fixture();
    const onGabriel = await reviews(ctx.asGabriel, "me");
    expect(names(onGabriel.data)).toEqual([
      "entrega",
      "sem data",
      "atrasada",
      "da ana",
    ]);
    expect(onGabriel).toMatchObject({ total: 4, offset: 0 });
    expect((await reviews(ctx.asGabriel, "others")).data).toEqual([]);

    const fromLucas = await reviews(ctx.asLucas, "others");
    expect(names(fromLucas.data)).toEqual([
      "entrega",
      "sem data",
      "atrasada",
      "da ana",
    ]);
    expect((await reviews(ctx.asLucas, "me")).total).toBe(0);
    expect(names((await reviews(ctx.asAna, "others")).data)).toEqual([
      "da ana",
    ]);

    const page = await reviews(ctx.asGabriel, "me", "&limit=2&offset=1");
    expect(names(page.data)).toEqual(["sem data", "atrasada"]);
    expect(page).toMatchObject({ total: 4, limit: 2, offset: 1 });

    for (const query of ["", "?waitingOn=todos"]) {
      const res = await api(`/api/v1/views/reviews${query}`, {
        headers: ctx.asGabriel,
      });
      expect(res.status).toBe(422);
    }
  });

  // NOTE: one task is in one list: what waits on me is never also what I wait on, even when the
  // task is assigned to me. And the request is the person's: one made to my agent waits on me, and
  // one my agent made is mine to follow.
  // NOTE: Codex r8 on #262. The lists take the DSL's `filter` like every other view, which is how
  // Today's search narrows them, and `total` is the narrowed list's.
  test("the two lists take a filter, and their total follows it", async () => {
    const ctx = await fixture();
    const text = (value: string) =>
      `&filter=${encodeURIComponent(JSON.stringify({ field: "text", op: "contains", value }))}`;
    const all = await reviews(ctx.asGabriel, "me");
    expect(all.total).toBe(4);
    const some = await reviews(ctx.asGabriel, "me", text("entrega"));
    expect(names(some.data)).toEqual(["entrega"]);
    expect(some.total).toBe(1);
    expect((await reviews(ctx.asGabriel, "me", text("nada disso"))).total).toBe(
      0,
    );
    const mine = await reviews(ctx.asLucas, "others", text("atras"));
    expect(names(mine.data)).toEqual(["atrasada"]);
    expect(mine.total).toBe(1);
    // NOTE: the filter narrows the side, it does not replace it: a task under review that the text
    // finds, and that is not with Lucas, is not in what waits on him.
    const notMine = await reviews(ctx.asLucas, "me", text("entrega"));
    expect(names(notMine.data)).toEqual([]);
    expect(notMine.total).toBe(0);
    // NOTE: a filter the DSL refuses is refused here too.
    expect(
      (
        await api(
          `/api/v1/views/reviews?waitingOn=me&filter=${encodeURIComponent('{"field":"nope","op":"eq","value":1}')}`,
          { headers: ctx.asGabriel },
        )
      ).status,
    ).toBe(422);
    // NOTE: and through the tool.
    const { token } = await createKeyByCookie(ctx.asGabriel.Cookie as string, {
      name: "mcp",
      scopes: ["read"],
    });
    const tool = await toolData<{
      data: Array<{ title: string }>;
      total: number;
    }>(token, "views_reviews", {
      waitingOn: "me",
      filter: { field: "text", op: "contains", value: "entrega" },
    });
    expect(names(tool.data)).toEqual(["entrega"]);
    expect(tool.total).toBe(1);
  });

  test("a task of mine under my own review waits on me only, and a request to or by my agent is mine", async () => {
    const ctx = await scene();
    const gabriel = { assigneeIds: [ctx.gabriel.id.toString()] };
    const own = await createTask(ctx.asGabriel, {
      projectId: ctx.projectId,
      title: "minha",
      ...gabriel,
    });
    await inReview(ctx, own);
    expect(names((await reviews(ctx.asGabriel, "me")).data)).toEqual(["minha"]);
    expect((await reviews(ctx.asGabriel, "others")).data).toEqual([]);
    expect((await today(ctx.asGabriel)).counts).toMatchObject({
      awaitingReview: 1,
      waiting: 0,
    });

    const agent = await defaultAgentOf(ctx.gabriel.id);
    const toAgent = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "para o agente",
      assigneeIds: [ctx.lucas.id.toString()],
    });
    await inReview(ctx, toAgent, agent.id);
    expect(names((await reviews(ctx.asGabriel, "me")).data)).toEqual([
      "minha",
      "para o agente",
    ]);

    const { token } = await createKeyByCookie(ctx.asGabriel.Cookie as string, {
      name: "escrita",
      scopes: ["read", "write"],
    });
    const byAgent = await createTask(ctx.asAna, {
      projectId: ctx.projectId,
      title: "pedida pelo agente",
      assigneeIds: [ctx.ana.id.toString()],
    });
    await inReview(ctx, byAgent, ctx.lucas.id, withBearer(token));
    expect(names((await reviews(ctx.asGabriel, "others")).data)).toEqual([
      "pedida pelo agente",
    ]);
    expect(await counts(ctx.asGabriel)).toMatchObject({
      awaitingReview: 2,
      waitingOnOthers: 1,
    });
  });

  test("an agent reads its owner's lists, and the search filters by reviewer", async () => {
    const ctx = await fixture();
    const { token } = await createKeyByCookie(ctx.asGabriel.Cookie as string, {
      name: "leitura",
      scopes: ["read"],
    });
    const asAgent = withBearer(token);
    expect(names((await reviews(asAgent, "me")).data)).toEqual([
      "entrega",
      "sem data",
      "atrasada",
      "da ana",
    ]);
    expect(await counts(asAgent)).toMatchObject({
      awaitingReview: 4,
      todayTotal: 5,
    });
    expect((await today(asAgent)).counts.awaitingReview).toBe(4);

    const mine = await searchOk(ctx.asGabriel, {
      filter: { field: "reviewer", op: "eq", value: "me" },
    });
    expect(mine.total).toBe(4);
    const none = await searchOk(ctx.asLucas, {
      filter: {
        and: [
          { field: "reviewer", op: "empty" },
          { field: "assignee", op: "eq", value: "me" },
        ],
      },
    });
    expect(names(none.data)).toEqual(["normal"]);
    const asked = await searchOk(ctx.asAna, {
      filter: {
        field: "reviewRequester",
        op: "eq",
        value: ctx.lucas.id.toString(),
      },
    });
    expect(asked.total).toBe(4);
  });

  test("nothing about a task the reader cannot see: not in a list, not in a number", async () => {
    const ctx = await scene();
    const secret = await createProject(ctx.asLucas, {
      title: "Privado",
      isPrivate: true,
      memberIds: [ctx.lucas.id.toString(), ctx.gabriel.id.toString()],
    });
    const task = await createTask(ctx.asLucas, {
      projectId: secret.id,
      title: "segredo",
      assigneeIds: [ctx.lucas.id.toString()],
      dueAt: "2026-09-23",
    });
    await inReview(ctx, task);
    expect((await counts(ctx.asGabriel)).awaitingReview).toBe(1);

    // NOTE: the membership goes behind the app's back, so the request is still open: the reads
    // alone have to hold.
    await prisma.projectMember.deleteMany({
      where: { projectId: BigInt(secret.id), userId: ctx.gabriel.id },
    });
    const gabriel = await today(ctx.asGabriel);
    expect(gabriel.awaitingReview).toEqual([]);
    expect(gabriel.counts).toMatchObject({ awaitingReview: 0, todayTotal: 0 });
    expect(await counts(ctx.asGabriel)).toMatchObject({
      awaitingReview: 0,
      todayTotal: 0,
    });
    expect((await reviews(ctx.asGabriel, "me")).total).toBe(0);
    for (const headers of [ctx.asAna, ctx.asAdmin]) {
      expect((await reviews(headers, "me")).total).toBe(0);
      expect((await reviews(headers, "others")).total).toBe(0);
      expect(await counts(headers)).toMatchObject({
        awaitingReview: 0,
        waitingOnOthers: 0,
      });
    }
    // NOTE: Lucas still sees his own task waiting.
    expect(names((await today(ctx.asLucas)).waiting)).toEqual(["segredo"]);
  });

  test("an archived project takes its tasks out of both lists and the numbers", async () => {
    const ctx = await fixture();
    expect(
      (
        await json(
          `/api/v1/projects/${ctx.projectId}/archive`,
          "POST",
          {},
          ctx.asGabriel,
        )
      ).status,
    ).toBe(200);
    expect((await reviews(ctx.asGabriel, "me")).total).toBe(0);
    expect((await reviews(ctx.asLucas, "others")).total).toBe(0);
    expect(await counts(ctx.asGabriel)).toMatchObject({
      awaitingReview: 0,
      todayTotal: 0,
    });
    expect((await today(ctx.asLucas)).counts.waiting).toBe(0);
  });
  // NOTE: fazer-ai/projects#248 with #259. A person's page is that person's tasks through the
  // reader's access, with My tasks' rules: a task under review stays in its date group, marked, and
  // is out of that person's Today and its number, as it is out of their own. The reader's own
  // review lists are no part of someone else's page, and nothing about a task the reader cannot
  // see comes with it, its request included.
  test("a person's page keeps a task under review in its group, marked, out of their Today, and shows nothing of a hidden one", async () => {
    const ctx = await fixture();
    const hidden = await createProject(ctx.asLucas, {
      title: "Reservado",
      access: "PRIVATE",
      memberIds: [ctx.gabriel.id.toString()],
    });
    const secreta = await createTask(ctx.asLucas, {
      projectId: hidden.id,
      title: "secreta",
      assigneeIds: [ctx.lucas.id.toString()],
      dueAt: "2026-09-23",
    });
    await inReview(ctx, secreta);
    const page = (headers: Headers, view = "") =>
      api(`/api/v1/people/lucas/tasks${view}`, { headers });
    const read = async <T>(headers: Headers, view = "") => {
      const response = await page(headers, view);
      expect(response.status).toBe(200);
      return (await response.json()) as T;
    };
    type All = {
      data: Array<ReviewTask & { due: string }>;
      groups: Record<string, number>;
    };
    const marked = (all: All) =>
      Object.fromEntries(
        all.data.map((task) => [
          task.title,
          [task.due, task.review?.approver.handle ?? null],
        ]),
      );

    // NOTE: Ana watches: she sees the public project and not the private one.
    const asAna = await read<All>(ctx.asAna);
    expect(marked(asAna)).toEqual({
      atrasada: ["today", "gabriel"],
      entrega: ["today", "gabriel"],
      normal: ["today", null],
      "sem data": ["noDate", "gabriel"],
    });
    expect(JSON.stringify(asAna)).not.toContain("secreta");
    const todayOfLucas = await read<Today>(ctx.asAna, "/today");
    expect(names(todayOfLucas.overdue)).toEqual([]);
    expect(names(todayOfLucas.today)).toEqual(["normal"]);
    expect(todayOfLucas.awaitingReview).toEqual([]);
    expect(todayOfLucas.waiting).toEqual([]);
    expect(todayOfLucas.counts).toEqual({
      overdue: 0,
      today: 1,
      todayTotal: 1,
      inProgress: 0,
      awaitingReview: 0,
      waiting: 0,
    });
    const numbers = await read<{ counts: Record<string, number> }>(
      ctx.asAna,
      "/counts",
    );
    expect(numbers.counts).toMatchObject({
      overdue: 0,
      today: 1,
      todayTotal: 1,
      all: 4,
    });
    expect(JSON.stringify(todayOfLucas)).not.toContain("secreta");

    // NOTE: Gabriel, the approver, has four requests waiting on him and a seat in the private
    // project: Lucas's page shows him the hidden task too, and none of his own review lists.
    const asGabriel = await read<All>(ctx.asGabriel);
    expect(marked(asGabriel).secreta).toEqual(["today", "gabriel"]);
    const forGabriel = await read<Today>(ctx.asGabriel, "/today");
    expect(forGabriel.awaitingReview).toEqual([]);
    expect(forGabriel.counts).toMatchObject({
      todayTotal: 1,
      awaitingReview: 0,
      waiting: 0,
    });
    expect((await today(ctx.asGabriel)).counts.awaitingReview).toBe(5);

    // NOTE: and the same through the tool, with the reader's key.
    const { token } = await createKeyByCookie(ctx.asAna.Cookie as string, {
      name: "mcp",
      scopes: ["read"],
    });
    const tool = await toolData<{
      tasks: All;
      counts: Record<string, number>;
    }>(token, "person_tasks", { handle: "lucas" });
    expect(tool.tasks).toEqual(compactTasksIn(asAna));
    expect(tool.counts).toMatchObject({ todayTotal: 1, all: 4 });
    expect(JSON.stringify(tool)).not.toContain("secreta");
  });
});
