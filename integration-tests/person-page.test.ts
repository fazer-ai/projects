import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { compactTasksIn } from "@/api/features/mcp/tools/compact-task";
import { FILTER_MAX_LIST, type FilterNode } from "@/shared/filter-dsl";
import {
  activeProjectFilter,
  assignedToFilter,
  todayFilter,
  upcomingFilter,
} from "@/shared/view-filters";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createAgentFor,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  pinClock,
  releaseClock,
  type SearchPage,
  type TodayView,
  titles,
  type UpcomingView,
  viewOk,
} from "./helpers/search";
import {
  completeTask,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  inboxOf,
  okJson,
  reopenTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
  type Task,
} from "./helpers/tasks";

// NOTE: A person's page (fazer-ai/projects#248). Every test runs at 22:00 of Wednesday 2026-09-23
// in São Paulo, already Thursday in UTC. Today is the 23rd, the next 7 days are [24, 1 Oct) and
// "completed in the last 7 days" starts at 00:00 of the 16th.
const NOW = "2026-09-23T22:00:00-03:00";

type DueGroup = "today" | "next7" | "later" | "noDate";
interface AllView {
  data: Array<Task & { due: DueGroup; overdue: boolean }>;
  total: number;
  limit: number;
  offset: number;
  groups: Record<DueGroup, number>;
}
interface PersonCounts {
  overdue: number;
  today: number;
  todayTotal: number;
  upcoming: number;
  all: number;
  completed: number;
}
interface Person {
  id: string;
  handle: string;
  name: string | null;
  kind: "HUMAN" | "AGENT";
  timezone: string;
  avatarUrl: string | null;
  owner: {
    id: string;
    handle: string;
    name: string | null;
    avatarUrl: string | null;
  } | null;
}
interface CountsAnswer {
  person: Person;
  includeAgents: boolean;
  assigneeIds: string[];
  counts: PersonCounts;
}
interface ToolAnswer<T> extends CountsAnswer {
  view: string;
  tasks: T;
}

// NOTE: Completed's rows (fazer-ai/projects#253): a task closed for good, or one completion of a
// recurring task, each with when it was delivered.
type CompletedPage = Omit<SearchPage, "data"> & {
  data: Array<Task & { completedAt: string; completionId: string | null }>;
};

const VIEWS = ["", "/today", "/upcoming", "/completed", "/counts"] as const;

const person = (headers: Headers, handle: string, view = "", query = "") =>
  api(`/api/v1/people/${handle}/tasks${view}${query}`, { headers });

async function personOk<T>(
  headers: Headers,
  handle: string,
  view = "",
  query = "",
): Promise<T> {
  return okJson<T>(await person(headers, handle, view, query));
}

// NOTE: a task completed at a chosen instant: completed through the API, then its `doneAt` set to
// the instant the test is about.
async function delivered(
  headers: Headers,
  body: Record<string, unknown>,
  doneAt: string,
): Promise<Task> {
  const task = await createTask(headers, body);
  await okJson(await completeTask(headers, task.id));
  await prisma.task.update({
    where: { id: BigInt(task.id) },
    data: { doneAt: new Date(doneAt) },
  });
  return task;
}

// NOTE: Ana looks at Bia. Bia has tasks in a public project, in a private project Ana is a member
// of, in a private project Ana is NOT in and in her own Personal project; the last two are the ones
// Ana must never learn about. Around them: a task Bia created with nobody assigned, one assigned to
// Bia's agent, one assigned to Ana, and what Bia finished, in and out of the window.
async function fixture() {
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    name: "Ana",
  });
  const bia = await createHuman({
    email: "bia@example.com",
    handle: "bia",
    name: "Bia",
    timezone: "Europe/Lisbon",
  });
  const anaCookie = await sessionCookieFor(ana);
  const asAna = withCookie(anaCookie);
  const asBia = withCookie(await sessionCookieFor(bia));
  const biaId = bia.id.toString();
  const biaAgent = await defaultAgentOf(bia.id);
  const biaBot = await createAgentFor(bia.id, {
    handle: "bia-bot",
    name: "Bot da Bia",
  });
  const anaKey = await createKeyByCookie(anaCookie, {
    name: "claude",
    scopes: ["read"],
  });
  const canceled = await statusNamed(asBia, "Cancelado");

  const open = await createProject(asBia, { title: "Operação" });
  const team = await createProject(asBia, {
    title: "Time fechado",
    isPrivate: true,
    memberIds: [ana.id.toString()],
  });
  const secret = await createProject(asBia, {
    title: "Segredo da Bia",
    isPrivate: true,
  });
  const biaInbox = await inboxOf(asBia);
  const hers = { assigneeIds: [biaId] };
  const inOpen = { projectId: open.id, ...hers };

  await createTask(asBia, {
    ...inOpen,
    title: "atrasada",
    dueAt: "2026-09-22",
  });
  await createTask(asBia, { ...inOpen, title: "hoje", dueAt: "2026-09-23" });
  await createTask(asBia, { ...inOpen, title: "amanhã", dueAt: "2026-09-24" });
  await createTask(asBia, { ...inOpen, title: "depois", dueAt: "2026-10-05" });
  await createTask(asBia, { ...inOpen, title: "sem data" });
  await createTask(asBia, {
    projectId: team.id,
    ...hers,
    title: "do time",
    dueAt: "2026-09-25",
  });
  await createTask(asBia, {
    projectId: secret.id,
    ...hers,
    title: "secreta de hoje",
    dueAt: "2026-09-23",
  });
  await createTask(asBia, {
    projectId: secret.id,
    ...hers,
    title: "secreta atrasada",
    dueAt: "2026-09-21",
  });
  await createTask(asBia, {
    projectId: secret.id,
    ...hers,
    title: "secreta de amanhã",
    dueAt: "2026-09-24",
  });
  await createTask(asBia, {
    ...hers,
    title: "pessoal de hoje",
    dueAt: "2026-09-23",
  });
  await createTask(asBia, {
    projectId: open.id,
    title: "criada sem responsável",
    dueAt: "2026-09-23",
  });
  await createTask(asBia, {
    projectId: open.id,
    title: "do agente",
    assigneeIds: [biaAgent.id.toString()],
    dueAt: "2026-09-23",
  });
  await createTask(asBia, {
    projectId: open.id,
    title: "do bot",
    assigneeIds: [biaBot.id.toString()],
    dueAt: "2026-09-26",
  });
  await createTask(asBia, {
    projectId: open.id,
    title: "da ana",
    assigneeIds: [ana.id.toString()],
    dueAt: "2026-09-23",
  });
  await createTask(asBia, {
    ...inOpen,
    title: "cancelada",
    statusId: canceled.id,
  });

  await delivered(
    asBia,
    { ...inOpen, title: "entregue hoje" },
    "2026-09-23T15:00:00-03:00",
  );
  await delivered(
    asBia,
    { ...inOpen, title: "entregue ontem" },
    "2026-09-22T09:00:00-03:00",
  );
  await delivered(
    asBia,
    { ...inOpen, title: "entregue no dia 16" },
    "2026-09-16T00:00:00-03:00",
  );
  await delivered(
    asBia,
    { ...inOpen, title: "entregue no dia 15" },
    "2026-09-15T23:59:00-03:00",
  );
  await delivered(
    asBia,
    { projectId: secret.id, ...hers, title: "secreta entregue" },
    "2026-09-23T10:00:00-03:00",
  );
  await delivered(
    asBia,
    { ...hers, title: "pessoal entregue" },
    "2026-09-23T11:00:00-03:00",
  );
  await delivered(
    asBia,
    {
      projectId: open.id,
      title: "entregue pelo agente",
      assigneeIds: [biaAgent.id.toString()],
    },
    "2026-09-23T12:00:00-03:00",
  );
  await delivered(
    asBia,
    { projectId: open.id, title: "entregue sem responsável" },
    "2026-09-23T13:00:00-03:00",
  );
  return {
    ana,
    bia,
    asAna,
    asBia,
    anaToken: anaKey.token,
    biaAgent,
    biaBot,
    hidden: {
      titles: ["secreta", "pessoal"],
      projects: ["Segredo da Bia"],
      ids: [secret.id, biaInbox],
    },
  };
}

const VISIBLE_OPEN = [
  "amanhã",
  "atrasada",
  "depois",
  "do time",
  "hoje",
  "sem data",
];
const VISIBLE_DONE = ["entregue hoje", "entregue ontem", "entregue no dia 16"];
const VISIBLE_COUNTS: PersonCounts = {
  overdue: 1,
  today: 1,
  todayTotal: 2,
  upcoming: 2,
  all: 6,
  completed: 3,
};

// NOTE: nothing about a hidden task: not its title, not its project's title, and no id of the
// project it lives in, anywhere in the answer.
function expectNoLeak(
  answer: unknown,
  hidden: { titles: string[]; projects: string[]; ids: string[] },
) {
  const text = JSON.stringify(answer);
  for (const word of [...hidden.titles, ...hidden.projects]) {
    expect(text).not.toContain(word);
  }
  for (const id of hidden.ids) {
    expect(text).not.toContain(`"projectId":"${id}"`);
  }
}

describeIntegration("a person's page", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(resetTaskFixtures);

  test("lists the tasks assigned to the person that the viewer can see, in My tasks' groups, and nothing from a private or Personal project", async () => {
    const { asAna, hidden } = await fixture();

    const all = await personOk<AllView>(asAna, "bia");
    expect(titles(all.data)).toEqual(VISIBLE_OPEN);
    expect(all.total).toBe(6);
    expect(all.groups).toEqual({ today: 2, next7: 2, later: 1, noDate: 1 });
    expect(
      Object.fromEntries(all.data.map((task) => [task.title, task.due])),
    ).toEqual({
      atrasada: "today",
      hoje: "today",
      amanhã: "next7",
      "do time": "next7",
      depois: "later",
      "sem data": "noDate",
    });
    expect(
      all.data.filter((task) => task.overdue).map((task) => task.title),
    ).toEqual(["atrasada"]);
    expectNoLeak(all, hidden);
  });

  test("Today lists the overdue first and Next 7 days the same window as My tasks, both without the hidden tasks", async () => {
    const { asAna, hidden } = await fixture();

    const today = await personOk<TodayView>(asAna, "bia", "/today");
    expect(today.overdue.map((task) => task.title)).toEqual(["atrasada"]);
    expect(today.today.map((task) => task.title)).toEqual(["hoje"]);
    expect(today.inProgress).toEqual([]);
    expect(today.counts).toEqual({
      overdue: 1,
      today: 1,
      todayTotal: 2,
      inProgress: 0,
      awaitingReview: 0,
      waiting: 0,
    });
    expectNoLeak(today, hidden);

    const upcoming = await personOk<UpcomingView>(asAna, "bia", "/upcoming");
    expect(upcoming.total).toBe(2);
    expect(upcoming.days.map((day) => day.date)).toEqual([
      "2026-09-24",
      "2026-09-25",
      "2026-09-26",
      "2026-09-27",
      "2026-09-28",
      "2026-09-29",
      "2026-09-30",
    ]);
    expect(
      upcoming.days.flatMap((day) => day.tasks.map((task) => task.title)),
    ).toEqual(["amanhã", "do time"]);
    expectNoLeak(upcoming, hidden);
  });

  test("the counters are the sizes of the lists the viewer gets, hidden tasks counted nowhere", async () => {
    const { asAna, hidden } = await fixture();

    const answer = await personOk<CountsAnswer>(asAna, "bia", "/counts");
    expect(answer.counts).toEqual(VISIBLE_COUNTS);
    expect(answer.includeAgents).toBe(false);
    expect(answer.assigneeIds).toEqual([answer.person.id]);
    expectNoLeak(answer, hidden);

    const all = await personOk<AllView>(asAna, "bia");
    const today = await personOk<TodayView>(asAna, "bia", "/today");
    const upcoming = await personOk<UpcomingView>(asAna, "bia", "/upcoming");
    const completed = await personOk<SearchPage>(asAna, "bia", "/completed");
    expect(answer.counts.all).toBe(all.data.length);
    expect(answer.counts.overdue).toBe(today.overdue.length);
    expect(answer.counts.today).toBe(today.today.length);
    expect(answer.counts.todayTotal).toBe(
      today.overdue.length + today.today.length,
    );
    expect(answer.counts.todayTotal).toBe(all.groups.today);
    expect(answer.counts.upcoming).toBe(
      upcoming.days.flatMap((day) => day.tasks).length,
    );
    expect(answer.counts.completed).toBe(completed.data.length);
  });

  test("completed in the last 7 days: newest first, from 00:00 seven days ago, completed only, without the hidden ones", async () => {
    const { asAna, hidden } = await fixture();

    const completed = await personOk<SearchPage>(asAna, "bia", "/completed");
    expect(completed.data.map((task) => task.title)).toEqual(VISIBLE_DONE);
    expect(completed.total).toBe(3);
    expect(completed.data.every((task) => task.doneAt !== null)).toBe(true);
    expect(completed.meta.resolved["today-7d"]).toBe(
      "2026-09-16T00:00:00-03:00",
    );
    expectNoLeak(completed, hidden);

    const second = await personOk<SearchPage>(
      asAna,
      "bia",
      "/completed",
      "?limit=1&offset=1",
    );
    expect(second.data.map((task) => task.title)).toEqual(["entregue ontem"]);
    expect(second.total).toBe(3);
  });

  test("archiving a project takes its tasks out of the person's All, Today, Next 7 days and their counters, as in My tasks; what was delivered in it stays in Completed", async () => {
    // NOTE: fazer-ai/projects#225 on a person's page: the open lists are My tasks' with `whose`
    // swapped, archive rule included. Completed is the record of what was delivered, and a delivery
    // does not stop having happened when its project is put away.
    const { asAna, asBia, bia } = await fixture();
    const closing = await createProject(asBia, { title: "Encerrando" });
    const inClosing = {
      projectId: closing.id,
      assigneeIds: [bia.id.toString()],
    };
    await createTask(asBia, {
      ...inClosing,
      title: "arquivada atrasada",
      dueAt: "2026-09-22",
    });
    await createTask(asBia, {
      ...inClosing,
      title: "arquivada de hoje",
      dueAt: "2026-09-23",
    });
    await createTask(asBia, {
      ...inClosing,
      title: "arquivada de amanhã",
      dueAt: "2026-09-24",
    });
    await createTask(asBia, { ...inClosing, title: "arquivada sem data" });
    await delivered(
      asBia,
      { ...inClosing, title: "arquivada entregue" },
      "2026-09-23T16:00:00-03:00",
    );

    const before = await personOk<CountsAnswer>(asAna, "bia", "/counts");
    expect(before.counts).toEqual({
      overdue: 2,
      today: 2,
      todayTotal: 4,
      upcoming: 3,
      all: 10,
      completed: 4,
    });

    const archived = await api(`/api/v1/projects/${closing.id}/archive`, {
      method: "POST",
      headers: asBia,
    });
    expect(archived.status).toBe(200);

    for (const viewer of [asAna, asBia]) {
      const all = await personOk<AllView>(viewer, "bia");
      const today = await personOk<TodayView>(
        viewer,
        "bia",
        "/today",
        "?tz=America/Sao_Paulo",
      );
      const upcoming = await personOk<UpcomingView>(
        viewer,
        "bia",
        "/upcoming",
        "?tz=America/Sao_Paulo",
      );
      const open = JSON.stringify([all, today, upcoming]);
      expect(open).not.toContain("arquivada");
      expect(open).toContain("atrasada");
    }
    const after = await personOk<CountsAnswer>(asAna, "bia", "/counts");
    expect(after.counts).toEqual({ ...VISIBLE_COUNTS, completed: 4 });
    const completed = await personOk<SearchPage>(asAna, "bia", "/completed");
    expect(completed.data.map((task) => task.title)).toEqual([
      "arquivada entregue",
      ...VISIBLE_DONE,
    ]);

    const unarchived = await api(`/api/v1/projects/${closing.id}/unarchive`, {
      method: "POST",
      headers: asBia,
    });
    expect(unarchived.status).toBe(200);
    const back = await personOk<CountsAnswer>(asAna, "bia", "/counts");
    expect(back.counts).toEqual(before.counts);
  });

  test("the person's own view of the same page holds what only they can see, so the numbers differ by viewer", async () => {
    const { asAna, asBia } = await fixture();

    // NOTE: Bia is in Lisbon, where it is already the 24th; both read the same calendar here.
    const own = await personOk<CountsAnswer>(
      asBia,
      "bia",
      "/counts",
      "?tz=America/Sao_Paulo",
    );
    expect(own.counts).toEqual({
      overdue: 2,
      today: 3,
      todayTotal: 5,
      upcoming: 3,
      all: 10,
      completed: 5,
    });
    const theirs = await personOk<CountsAnswer>(asAna, "bia", "/counts");
    expect(theirs.counts).toEqual(VISIBLE_COUNTS);
  });

  test("a task the person created with nobody assigned is not theirs here, though it is in their own My tasks", async () => {
    const { asAna, asBia } = await fixture();

    for (const viewer of [asAna, asBia]) {
      const all = await personOk<AllView>(viewer, "bia");
      expect(titles(all.data)).not.toContain("criada sem responsável");
      const completed = await personOk<SearchPage>(viewer, "bia", "/completed");
      expect(titles(completed.data)).not.toContain("entregue sem responsável");
    }
    const mine = await viewOk<AllView>(asBia, "mine");
    expect(titles(mine.data)).toContain("criada sem responsável");
  });

  test("the agents' tasks come only when asked for, in every list and counter", async () => {
    const { asAna, hidden, bia, biaAgent, biaBot } = await fixture();

    const off = await personOk<AllView>(asAna, "bia", "", "?agents=false");
    expect(titles(off.data)).toEqual(VISIBLE_OPEN);

    const all = await personOk<AllView>(asAna, "bia", "", "?agents=true");
    expect(titles(all.data)).toEqual(
      [...VISIBLE_OPEN, "do agente", "do bot"].sort(),
    );
    const today = await personOk<TodayView>(
      asAna,
      "bia",
      "/today",
      "?agents=true",
    );
    expect(titles(today.today)).toEqual(["do agente", "hoje"]);
    const upcoming = await personOk<UpcomingView>(
      asAna,
      "bia",
      "/upcoming",
      "?agents=true",
    );
    expect(titles(upcoming.days.flatMap((day) => day.tasks))).toEqual([
      "amanhã",
      "do bot",
      "do time",
    ]);
    const completed = await personOk<SearchPage>(
      asAna,
      "bia",
      "/completed",
      "?agents=true",
    );
    expect(completed.data.map((task) => task.title)).toEqual([
      "entregue hoje",
      "entregue pelo agente",
      "entregue ontem",
      "entregue no dia 16",
    ]);
    const counts = await personOk<CountsAnswer>(
      asAna,
      "bia",
      "/counts",
      "?agents=true",
    );
    expect(counts.includeAgents).toBe(true);
    expect(counts.assigneeIds).toEqual(
      [bia.id, biaAgent.id, biaBot.id].map((id) => id.toString()),
    );
    expect(counts.counts).toEqual({
      overdue: 1,
      today: 2,
      todayTotal: 3,
      upcoming: 3,
      all: 8,
      completed: 4,
    });
    for (const answer of [all, today, upcoming, completed, counts]) {
      expectNoLeak(answer, hidden);
    }
  });

  test("an agent has a page of its own, with the tasks assigned to it and no agents to add", async () => {
    const { asAna, biaAgent } = await fixture();

    const all = await personOk<AllView>(
      asAna,
      biaAgent.handle,
      "",
      "?agents=true",
    );
    expect(titles(all.data)).toEqual(["do agente"]);
    const counts = await personOk<CountsAnswer>(
      asAna,
      biaAgent.handle,
      "/counts",
      "?agents=true",
    );
    expect(counts.includeAgents).toBe(false);
    expect(counts.person.kind).toBe("AGENT");
    expect(counts.person.owner?.handle).toBe("bia");
    expect(counts.counts.all).toBe(1);
    expect(counts.counts.completed).toBe(1);
  });

  test("the person card's data: who it is, the timezone, and whose agent an agent is", async () => {
    const { asAna, bia, biaAgent } = await fixture();

    const human = await okJson<Person>(
      await api("/api/v1/people/bia", { headers: asAna }),
    );
    expect(human).toEqual({
      id: bia.id.toString(),
      handle: "bia",
      name: "Bia",
      kind: "HUMAN",
      timezone: "Europe/Lisbon",
      avatarUrl: null,
      owner: null,
    });
    const agent = await okJson<Person>(
      await api(`/api/v1/people/${biaAgent.handle}`, { headers: asAna }),
    );
    expect(agent.kind).toBe("AGENT");
    expect(agent.owner).toEqual({
      id: bia.id.toString(),
      handle: "bia",
      name: "Bia",
      avatarUrl: null,
    });
    // NOTE: a handle as a mention writes it, in any case.
    for (const spelling of ["@bia", "BIA", "%40Bia"]) {
      const res = await api(`/api/v1/people/${spelling}`, { headers: asAna });
      expect(((await okJson(res)) as Person).handle).toBe("bia");
      const counts = await personOk<CountsAnswer>(asAna, spelling, "/counts");
      expect(counts.counts).toEqual(VISIBLE_COUNTS);
    }
  });

  test("a handle nobody has and a deactivated account are a 404 on every route, with no data", async () => {
    const { asAna, bia } = await fixture();

    const expectMissing = async (handle: string) => {
      const card = await api(`/api/v1/people/${handle}`, { headers: asAna });
      expect(card.status).toBe(404);
      expect(await card.json()).toEqual({ error: "Person not found" });
      for (const view of VIEWS) {
        const res = await person(asAna, handle, view, "?agents=true");
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "Person not found" });
      }
    };
    await expectMissing("ninguem");

    await prisma.user.update({
      where: { id: bia.id },
      data: { deactivatedAt: new Date() },
    });
    await expectMissing("bia");
  });

  test("a bad filter, sort or timezone is the same 422 the views answer, and a signed-out caller a 401", async () => {
    const { asAna } = await fixture();

    const badFilter = await person(asAna, "bia", "", "?filter=%7B");
    expect(badFilter.status).toBe(422);
    const badTz = await person(asAna, "bia", "/counts", "?tz=Marte/Olimpo");
    expect(badTz.status).toBe(422);
    expect(((await badTz.json()) as { code: string }).code).toBe(
      "invalidTimezone",
    );
    for (const view of VIEWS) {
      expect((await person({}, "bia", view)).status).toBe(401);
    }
    expect((await api("/api/v1/people/bia", {})).status).toBe(401);
  });

  test("the dates are read in the viewer's zone, or in tz", async () => {
    const { asAna } = await fixture();

    // NOTE: 22:00 of the 23rd in São Paulo is already the 24th in Lisbon, where "hoje" and
    // "atrasada" are both overdue and "amanhã" is today.
    const lisbon = await personOk<TodayView>(
      asAna,
      "bia",
      "/today",
      "?tz=Europe/Lisbon",
    );
    expect(titles(lisbon.overdue)).toEqual(["atrasada", "hoje"]);
    expect(titles(lisbon.today)).toEqual(["amanhã"]);
  });

  test("person_tasks answers what the REST routes answer, view by view, with the same counters", async () => {
    const { asAna, anaToken, hidden } = await fixture();

    const restCounts = await personOk<CountsAnswer>(asAna, "bia", "/counts");
    for (const [view, route] of [
      ["all", ""],
      ["today", "/today"],
      ["upcoming", "/upcoming"],
      ["completed", "/completed"],
    ] as const) {
      const tool = await toolData<ToolAnswer<unknown>>(
        anaToken,
        "person_tasks",
        { handle: "bia", view },
      );
      expect(tool.view).toBe(view);
      expect(tool.tasks).toEqual(
        compactTasksIn(await personOk(asAna, "bia", route)),
      );
      expect(tool.counts).toEqual(restCounts.counts);
      expect(tool.person).toEqual(restCounts.person);
      expect(tool.includeAgents).toBe(false);
      expect(tool.assigneeIds).toEqual(restCounts.assigneeIds);
      expectNoLeak(tool, hidden);
    }

    const byDefault = await toolData<ToolAnswer<AllView>>(
      anaToken,
      "person_tasks",
      { handle: "@bia" },
    );
    expect(byDefault.view).toBe("all");
    expect(titles(byDefault.tasks.data)).toEqual(VISIBLE_OPEN);
    expect(byDefault.counts).toEqual(VISIBLE_COUNTS);

    const withAgents = await toolData<ToolAnswer<AllView>>(
      anaToken,
      "person_tasks",
      { handle: "bia", includeAgents: true },
    );
    expect(withAgents.includeAgents).toBe(true);
    expect(withAgents.tasks).toEqual(
      compactTasksIn(await personOk(asAna, "bia", "", "?agents=true")),
    );
    expect(withAgents.counts.all).toBe(8);
    expectNoLeak(withAgents, hidden);

    const done = await toolData<ToolAnswer<SearchPage>>(
      anaToken,
      "person_tasks",
      { handle: "bia", view: "completed", limit: 1, offset: 2 },
    );
    expect(done.tasks.data.map((task) => task.title)).toEqual([
      "entregue no dia 16",
    ]);
  });

  // NOTE: Codex r11 on #252. A handle may end like a file, and the app-wide static cache policy
  // read `/api/v1/people/ana.js` by its shape: an authenticated answer left with `public,
  // max-age=86400`, and `ana-abcdefgh.js` with a year of `immutable`. Asked of the real app.
  test("the API's answers about a person whose handle ends like a file carry no file's cache policy", async () => {
    const { asAna } = await fixture();
    for (const handle of ["ana.js", "ana-abcdefgh.js", "bia.json"]) {
      await createHuman({
        email: `${handle}@example.com`,
        handle,
        name: handle,
      });
      for (const path of [
        `/api/v1/people/${handle}`,
        `/api/v1/people/${handle}/tasks`,
        `/api/v1/people/${handle}/tasks/today`,
        `/api/v1/people/${handle}/tasks/upcoming`,
        `/api/v1/people/${handle}/tasks/completed`,
        `/api/v1/people/${handle}/tasks/counts`,
      ]) {
        const res = await api(path, { headers: asAna });
        const cache = res.headers.get("cache-control") ?? "";
        expect([path, res.status]).toEqual([path, 200]);
        expect([path, cache]).toEqual([
          path,
          expect.not.stringMatching(/public|immutable|max-age/),
        ]);
      }
    }
    const profile = await okJson<Person>(
      await api("/api/v1/people/ana-abcdefgh.js", { headers: asAna }),
    );
    expect(profile.handle).toBe("ana-abcdefgh.js");
  });

  // NOTE: Codex r9 on #252. The page sends the scope's filter back as the board's, "assigned to
  // these people" included, and a list in the DSL holds at most 200 values: a person with 200
  // agents (plus themselves, 201) made every list a 422 while the counters loaded.
  test("a person with more agents than a filter list holds: the board's own filter is accepted, and the lists and counters agree", async () => {
    const { asAna, asBia, bia } = await fixture();
    let last = "";
    for (let index = 0; index < FILTER_MAX_LIST; index++) {
      const agent = await createAgentFor(bia.id, {
        handle: `bia-frota-${index}`,
        name: `Frota ${index}`,
      });
      last = agent.id.toString();
    }
    const open = await createProject(asBia, { title: "Frota" });
    await createTask(asBia, {
      projectId: open.id,
      title: "do último agente",
      assigneeIds: [last],
      dueAt: "2026-09-23",
    });

    const tz = "tz=America/Sao_Paulo";
    const counts = await personOk<CountsAnswer>(
      asAna,
      "bia",
      "/counts",
      `?agents=true&${tz}`,
    );
    expect(counts.assigneeIds.length).toBeGreaterThan(FILTER_MAX_LIST);
    expect(counts.assigneeIds).toContain(last);
    const whose = assignedToFilter(counts.assigneeIds);
    const sent = (filter: FilterNode) =>
      `?agents=true&${tz}&filter=${encodeURIComponent(JSON.stringify(filter))}`;

    const today = await personOk<TodayView>(
      asAna,
      "bia",
      "/today",
      sent(todayFilter(whose)),
    );
    const upcoming = await personOk<UpcomingView>(
      asAna,
      "bia",
      "/upcoming",
      sent(upcomingFilter(7, whose)),
    );
    const all = await personOk<AllView>(
      asAna,
      "bia",
      "",
      sent({ and: [whose, activeProjectFilter()] }),
    );
    expect(titles(today.today)).toContain("do último agente");
    expect(counts.counts.overdue).toBe(today.overdue.length);
    expect(counts.counts.today).toBe(today.today.length);
    expect(counts.counts.upcoming).toBe(
      upcoming.days.flatMap((day) => day.tasks).length,
    );
    expect(counts.counts.all).toBe(all.data.length);
    expect(all.total).toBe(all.data.length);
  });

  // NOTE: the verifier on #252. The page's search narrows its lists, and the numbers on its tabs
  // are asked with the same filter: each is the size of its list as filtered, counted with the
  // caller's access like the list.
  test("the counters take the filter the lists take: each is the size of its filtered list, and a word only in hidden tasks counts nothing", async () => {
    const { asAna, asBia, anaToken, hidden } = await fixture();
    const search = (text: string) =>
      `filter=${encodeURIComponent(
        JSON.stringify({ field: "text", op: "contains", value: text }),
      )}`;
    const sizes = async (headers: Headers, text: string) => {
      const query = `?tz=America/Sao_Paulo&${search(text)}`;
      const all = await personOk<AllView>(headers, "bia", "", query);
      const today = await personOk<TodayView>(headers, "bia", "/today", query);
      const upcoming = await personOk<UpcomingView>(
        headers,
        "bia",
        "/upcoming",
        query,
      );
      const completed = await personOk<SearchPage>(
        headers,
        "bia",
        "/completed",
        query,
      );
      const counts = (
        await personOk<CountsAnswer>(headers, "bia", "/counts", query)
      ).counts;
      expect(counts).toEqual({
        overdue: today.overdue.length,
        today: today.today.length,
        todayTotal: today.overdue.length + today.today.length,
        upcoming: upcoming.days.flatMap((day) => day.tasks).length,
        all: all.data.length,
        completed: completed.data.length,
      });
      expect(completed.total).toBe(completed.data.length);
      return { counts, all, today, upcoming, completed };
    };

    const hoje = await sizes(asAna, "hoje");
    expect(hoje.counts).toEqual({
      overdue: 0,
      today: 1,
      todayTotal: 1,
      upcoming: 0,
      all: 1,
      completed: 1,
    });
    expect(titles(hoje.all.data)).toEqual(["hoje"]);
    expect(titles(hoje.completed.data)).toEqual(["entregue hoje"]);
    expectNoLeak(hoje, hidden);

    // NOTE: "secreta" is only in the titles of tasks Ana cannot see: every number is 0 and every
    // list is empty, exactly as for a word nobody wrote. Bia, who sees them, gets them counted.
    const secret = await sizes(asAna, "secreta");
    const nothing = await sizes(asAna, "palavra que ninguém escreveu");
    const zeros = {
      overdue: 0,
      today: 0,
      todayTotal: 0,
      upcoming: 0,
      all: 0,
      completed: 0,
    };
    expect(secret.counts).toEqual(zeros);
    expect(nothing.counts).toEqual(zeros);
    expect(secret.all.data).toEqual([]);
    expect(secret.completed.data).toEqual([]);
    expectNoLeak(secret, { ...hidden, titles: ["pessoal", "atrasada"] });
    expect((await sizes(asBia, "secreta")).counts).toEqual({
      overdue: 1,
      today: 1,
      todayTotal: 2,
      upcoming: 1,
      all: 3,
      completed: 1,
    });

    // NOTE: with no filter the numbers are the page's totals, as before.
    expect(
      (await personOk<CountsAnswer>(asAna, "bia", "/counts")).counts,
    ).toEqual(VISIBLE_COUNTS);

    for (const view of ["/counts", "/completed"]) {
      const bad = await person(asAna, "bia", view, "?filter=%7Bnope");
      expect([view, bad.status]).toEqual([view, 422]);
    }

    // NOTE: the tool answers the same: `filter` narrows the list asked for and `counts` alike.
    for (const view of ["today", "completed"] as const) {
      const tool = await toolData<ToolAnswer<unknown>>(
        anaToken,
        "person_tasks",
        {
          handle: "bia",
          view,
          tz: "America/Sao_Paulo",
          filter: { field: "text", op: "contains", value: "hoje" },
        },
      );
      expect(tool.counts).toEqual(hoje.counts);
      expect(tool.tasks).toEqual(
        compactTasksIn(view === "today" ? hoje.today : hoje.completed),
      );
    }
    const hiddenWord = await toolData<ToolAnswer<AllView>>(
      anaToken,
      "person_tasks",
      {
        handle: "bia",
        filter: { field: "text", op: "contains", value: "secreta" },
      },
    );
    expect(hiddenWord.counts).toEqual(zeros);
    expect(hiddenWord.tasks.data).toEqual([]);
  });

  test("person_tasks refuses a handle nobody has and a deactivated account as not_found", async () => {
    const { anaToken, bia } = await fixture();

    expect(
      await toolError(anaToken, "person_tasks", { handle: "ninguem" }),
    ).toEqual({ code: "not_found", message: "Person not found" });
    await prisma.user.update({
      where: { id: bia.id },
      data: { deactivatedAt: new Date() },
    });
    expect(
      (await toolError(anaToken, "person_tasks", { handle: "bia" })).code,
    ).toBe("not_found");
  });

  test("an agent asking sees as its owner: the owner's private project counts, another person's does not", async () => {
    const { asAna, anaToken, ana } = await fixture();
    const mine = await createProject(asAna, {
      title: "Privado da Ana",
      isPrivate: true,
    });
    await createTask(asAna, {
      projectId: mine.id,
      title: "da ana para a bia",
      assigneeIds: [
        (
          await prisma.user.findUniqueOrThrow({ where: { handle: "bia" } })
        ).id.toString(),
      ],
      dueAt: "2026-09-23",
    });

    const viaAgent = await personOk<CountsAnswer>(
      withBearer(anaToken),
      "bia",
      "/counts",
    );
    expect(viaAgent.counts.all).toBe(7);
    expect(viaAgent.counts.todayTotal).toBe(3);
    const own = await personOk<AllView>(asAna, ana.handle);
    expect(own.total).toBe(1);
    expect(titles(own.data)).toEqual(["da ana"]);
  });

  // NOTE: fazer-ai/projects#253. A recurring task that rolls stays open and records the completion
  // in `task_completions`; Completed lists each of those in the window as a row of its own, beside
  // the tasks closed for good, under the rule a plain task follows: the task is assigned to the
  // person and the viewer can see it.
  test("Completed lists every completion of a recurring task in the window, once each, under the same rule as a plain task (#253)", async () => {
    const { ana, bia, asAna, asBia, anaToken, hidden } = await fixture();
    const biaId = bia.id.toString();
    const project = await createProject(asBia, { title: "Rotinas" });
    const secret = await createProject(asBia, {
      title: "Rotina secreta",
      isPrivate: true,
    });
    const recurring = async (
      title: string,
      spec: string,
      body: Record<string, unknown> = {},
    ) => {
      const task = await createTask(asBia, {
        projectId: project.id,
        assigneeIds: [biaId],
        dueAt: "2026-09-10",
        title,
        ...body,
      });
      await okJson(
        await json(
          `/api/v1/tasks/${task.id}/recurrence`,
          "PUT",
          { spec },
          asBia,
        ),
      );
      return task;
    };
    // NOTE: completes `task` once per instant, through the API, then dates each completion (and a
    // final one's `doneAt`) at the instant the test is about.
    const completeAt = async (
      headers: Headers,
      task: Task,
      instants: string[],
    ) => {
      for (const instant of instants) {
        const before = await prisma.taskCompletion.count({
          where: { taskId: BigInt(task.id) },
        });
        await okJson(await completeTask(headers, task.id));
        const row = await prisma.taskCompletion.findFirst({
          where: { taskId: BigInt(task.id) },
          orderBy: { id: "desc" },
        });
        expect(
          await prisma.taskCompletion.count({
            where: { taskId: BigInt(task.id) },
          }),
        ).toBe(before + 1);
        await prisma.taskCompletion.update({
          where: { id: row?.id },
          data: { completedAt: new Date(instant) },
        });
        if (row?.nextDueAt === null) {
          await prisma.task.update({
            where: { id: BigInt(task.id) },
            data: { doneAt: new Date(instant) },
          });
        }
      }
    };

    const daily = await recurring("rotina diária", "daily");
    await completeAt(asBia, daily, [
      "2026-09-15T23:59:00-03:00",
      "2026-09-21T08:00:00-03:00",
      "2026-09-23T16:00:00-03:00",
    ]);
    // NOTE: Ana completed it, and it is Bia's: whose it is follows the assignee, as for a plain task.
    // At the very instant "entregue ontem" was closed: the newer task comes first on a tie.
    const byAna = await recurring("rotina que a Ana fez", "daily");
    await completeAt(asAna, byAna, ["2026-09-22T09:00:00-03:00"]);
    // NOTE: and a task closed for good at that same instant, created after it: newer still.
    await delivered(
      asBia,
      { projectId: project.id, assigneeIds: [biaId], title: "entregue junto" },
      "2026-09-22T09:00:00-03:00",
    );
    // NOTE: assigned to Ana, completed by Bia: not on Bia's page.
    const anas = await recurring("rotina da Ana", "daily", {
      assigneeIds: [ana.id.toString()],
    });
    await completeAt(asBia, anas, ["2026-09-22T10:00:00-03:00"]);
    // NOTE: a series that ran out: the first completion rolled, the last closed the task, which the
    // list already holds as a task with `doneAt`; that last completion is not listed a second time.
    // Due far ahead because setting a rule asks for a date ahead of the real clock, not the pinned
    // one; completing early is allowed, and the completions are dated below anyway.
    const ending = await recurring("série que acabou", "FREQ=DAILY;COUNT=2", {
      dueAt: "2099-01-01",
    });
    await completeAt(asBia, ending, [
      "2026-09-17T10:00:00-03:00",
      "2026-09-19T10:00:00-03:00",
    ]);
    expect(
      (await prisma.task.findUnique({ where: { id: BigInt(ending.id) } }))
        ?.doneAt,
    ).not.toBeNull();
    const secretRoutine = await recurring("rotina secreta", "daily", {
      projectId: secret.id,
    });
    await completeAt(asBia, secretRoutine, ["2026-09-23T09:00:00-03:00"]);
    const undone = await recurring("rotina desfeita", "daily");
    await completeAt(asBia, undone, ["2026-09-23T09:30:00-03:00"]);
    await okJson(await reopenTask(asBia, undone.id));
    const trashed = await recurring("rotina apagada", "daily");
    await completeAt(asBia, trashed, ["2026-09-23T09:45:00-03:00"]);
    expect((await deleteTask(asBia, trashed.id)).status).toBe(200);

    const completed = await personOk<CompletedPage>(asAna, "bia", "/completed");
    const rows = completed.data.map((task) => [task.title, task.completedAt]);
    expect(rows).toEqual([
      ["rotina diária", "2026-09-23T19:00:00.000Z"],
      ["entregue hoje", "2026-09-23T18:00:00.000Z"],
      ["entregue junto", "2026-09-22T12:00:00.000Z"],
      ["rotina que a Ana fez", "2026-09-22T12:00:00.000Z"],
      ["entregue ontem", "2026-09-22T12:00:00.000Z"],
      ["rotina diária", "2026-09-21T11:00:00.000Z"],
      ["série que acabou", "2026-09-19T13:00:00.000Z"],
      ["série que acabou", "2026-09-17T13:00:00.000Z"],
      ["entregue no dia 16", "2026-09-16T03:00:00.000Z"],
    ]);
    expect(completed.total).toBe(9);
    // NOTE: a roll names its completion; a task closed for good has none, and its date is `doneAt`.
    expect(completed.data[0]?.completionId).not.toBeNull();
    expect(completed.data[1]?.completionId).toBeNull();
    expect(completed.data[6]?.completionId).toBeNull();
    expect(completed.data[7]?.completionId).not.toBeNull();
    expect(completed.data[0]?.id).toBe(daily.id);
    expectNoLeak(completed, {
      ...hidden,
      titles: [...hidden.titles, "rotina secreta"],
      projects: [...hidden.projects, "Rotina secreta"],
    });

    const counts = await personOk<CountsAnswer>(asAna, "bia", "/counts");
    expect(counts.counts.completed).toBe(9);

    // NOTE: pages cut through the merged list, not through either table alone.
    const second = await personOk<CompletedPage>(
      asAna,
      "bia",
      "/completed",
      "?limit=3&offset=3",
    );
    expect(second.data.map((task) => [task.title, task.completedAt])).toEqual(
      rows.slice(3, 6),
    );
    expect(second.total).toBe(9);

    // NOTE: the search narrows the completions as it narrows the tasks, and the counter follows.
    const filter = encodeURIComponent(
      JSON.stringify({ field: "text", op: "contains", value: "rotina" }),
    );
    const narrowed = await personOk<SearchPage>(
      asAna,
      "bia",
      "/completed",
      `?filter=${filter}`,
    );
    expect(titles(narrowed.data)).toEqual([
      "rotina diária",
      "rotina diária",
      "rotina que a Ana fez",
    ]);
    const narrowedCounts = await personOk<CountsAnswer>(
      asAna,
      "bia",
      "/counts",
      `?filter=${filter}`,
    );
    expect(narrowedCounts.counts.completed).toBe(3);

    // NOTE: Bia sees her secret routine on her own page; Ana never does.
    const own = await personOk<SearchPage>(asBia, "bia", "/completed");
    expect(titles(own.data)).toContain("rotina secreta");

    const tool = await toolData<ToolAnswer<SearchPage>>(
      anaToken,
      "person_tasks",
      { handle: "bia", view: "completed" },
    );
    expect(tool.tasks).toEqual(compactTasksIn(completed));
    expect(tool.counts.completed).toBe(9);
  });
});
