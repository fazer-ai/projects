import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { FILTER_FIELDS } from "@/shared/filter-dsl";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  type Counts,
  OPEN,
  pinClock,
  releaseClock,
  type SearchPage,
  search,
  searchOk,
  TODAY_FILTER,
  type TodayView,
  titles,
  UNDATED_FILTER,
  type UpcomingView,
  viewOk,
} from "./helpers/search";
import {
  completeTask,
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
} from "./helpers/tasks";

// NOTE: Every test runs at 22:00 of Wednesday 2026-09-23 in São Paulo, which is already 01:00 of
// Thursday in UTC: the hour where a "today" read on the wrong calendar picks the wrong day. The
// week is Monday 21 to Sunday 27.
const NOW = "2026-09-23T22:00:00-03:00";

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
    name: "Lucas",
  });
  return {
    gabriel,
    lucas,
    me: gabriel.id.toString(),
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
  };
}

const ids = (list: Array<{ id: string }>) => list.map((task) => task.id);

async function error422(res: Response) {
  const body = await res.text();
  expect(`${res.status} ${body}`).toStartWith("422");
  return JSON.parse(body) as { error: string; path?: string; code?: string };
}

describeIntegration("task search, views and counters", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(resetTaskFixtures);

  // NOTE: The issue's criterion 1 also says the 23:30 task moves to `overdue` with `tz=UTC`. It
  // cannot: `overdue` is `dueAt < today`, and in UTC that task is due at 02:30 of the 24th, which
  // is today there, not before it. What the definition does move is a task due EARLIER in the local
  // day: 20:00 in São Paulo is 23:00 of the 23rd in UTC, before the UTC today.
  test("at 22:00 in São Paulo a task due 23:30 is today's by its due date and not upcoming; with tz=UTC it is still today's, and one due 20:00 local is overdue", async () => {
    const { me, asGabriel } = await people();
    const late = await createTask(asGabriel, {
      title: "vence 23:30",
      dueAt: "2026-09-23T23:30:00-03:00",
      assigneeIds: [me],
    });
    await createTask(asGabriel, {
      title: "vence 20:00",
      dueAt: "2026-09-23T20:00:00-03:00",
    });

    const local = await viewOk<TodayView>(asGabriel, "today");
    expect(titles(local.today)).toEqual(["vence 20:00", "vence 23:30"]);
    expect(local.today.find((task) => task.id === late.id)?.reason).toBe("due");
    expect(local.overdue).toEqual([]);
    expect((await viewOk<UpcomingView>(asGabriel, "upcoming")).total).toBe(0);

    const utc = await viewOk<TodayView>(asGabriel, "today", "?tz=UTC");
    expect(titles(utc.today)).toEqual(["vence 23:30"]);
    expect(utc.today[0]?.reason).toBe("due");
    expect(titles(utc.overdue)).toEqual(["vence 20:00"]);
    expect(utc.overdue[0]?.reason).toBe("due");
    expect(
      (await viewOk<UpcomingView>(asGabriel, "upcoming", "?tz=UTC")).total,
    ).toBe(0);
  });

  test("the Inbox is exactly its DSL filter through tasks/search, and a task with only a start date is out of it and in Today by its start", async () => {
    const { me, lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const canceled = await statusNamed(asGabriel, "Cancelado");
    const shared = await createProject(asLucas, { title: "Compartilhado" });
    const secret = await createProject(asLucas, {
      title: "Privado do Lucas",
      isPrivate: true,
    });
    const base = { projectId: project.id };
    await createTask(asGabriel, {
      ...base,
      title: "atribuída a mim",
      assigneeIds: [me],
    });
    await createTask(asGabriel, { ...base, title: "criada sem responsável" });
    await createTask(asGabriel, {
      ...base,
      title: "criada para o lucas",
      assigneeIds: [lucas.id.toString()],
    });
    const started = await createTask(asGabriel, {
      ...base,
      title: "só com início",
      assigneeIds: [me],
      startAt: "2026-09-23T09:00:00-03:00",
    });
    await createTask(asGabriel, {
      ...base,
      title: "só com prazo",
      assigneeIds: [me],
      dueAt: "2026-10-10",
    });
    const done = await createTask(asGabriel, {
      ...base,
      title: "concluída",
      assigneeIds: [me],
    });
    await okJson(await completeTask(asGabriel, done.id));
    await createTask(asGabriel, {
      ...base,
      title: "cancelada",
      assigneeIds: [me],
      statusId: canceled.id,
    });
    await createTask(asLucas, {
      projectId: shared.id,
      title: "do lucas para mim",
      assigneeIds: [me],
    });
    await createTask(asLucas, {
      projectId: secret.id,
      title: "invisível para mim",
      assigneeIds: [me],
    });

    const searched = await searchOk(asGabriel, { filter: UNDATED_FILTER });
    expect(titles(searched.data)).toEqual([
      "atribuída a mim",
      "criada sem responsável",
      "do lucas para mim",
    ]);

    const today = await viewOk<TodayView>(asGabriel, "today");
    const byStart = today.today.find((task) => task.id === started.id);
    expect(byStart?.reason).toBe("start");
  });

  test("dueAt between [startOfWeek, endOfWeek] in São Paulo and the same interval in ISO select the same tasks, and meta.resolved shows Monday 00:00-03:00", async () => {
    const { me, asGabriel } = await people();
    for (const [title, dueAt] of [
      ["segunda 00:00", "2026-09-21T00:00:00-03:00"],
      ["quinta", "2026-09-24T12:00:00-03:00"],
      ["domingo 23:59:59.999", "2026-09-27T23:59:59.999-03:00"],
      ["segunda seguinte", "2026-09-28T00:00:00-03:00"],
      ["domingo anterior", "2026-09-20T23:59:59.999-03:00"],
    ] as const) {
      await createTask(asGabriel, { title, dueAt, assigneeIds: [me] });
    }
    await createTask(asGabriel, { title: "sem prazo", assigneeIds: [me] });

    const relative = await searchOk(asGabriel, {
      filter: {
        field: "dueAt",
        op: "between",
        value: ["startOfWeek", "endOfWeek"],
      },
      tz: "America/Sao_Paulo",
    });
    const explicit = await searchOk(asGabriel, {
      filter: {
        field: "dueAt",
        op: "between",
        value: ["2026-09-21T00:00:00-03:00", "2026-09-27T23:59:59.999-03:00"],
      },
    });
    expect(titles(relative.data)).toEqual([
      "domingo 23:59:59.999",
      "quinta",
      "segunda 00:00",
    ]);
    expect(ids(relative.data)).toEqual(ids(explicit.data));
    expect(relative.meta.resolved).toEqual({
      startOfWeek: "2026-09-21T00:00:00-03:00",
      endOfWeek: "2026-09-27T23:59:59.999-03:00",
    });
    expect(relative.meta.tz).toBe("America/Sao_Paulo");
    expect(explicit.meta.resolved).toEqual({});

    // NOTE: The same words in UTC are another week: it starts three hours earlier, so Sunday 20
    // late in São Paulo is already Monday 21 there, and Sunday 27 late is Monday 28.
    const utc = await searchOk(asGabriel, {
      filter: {
        field: "dueAt",
        op: "between",
        value: ["startOfWeek", "endOfWeek"],
      },
      tz: "UTC",
    });
    expect(utc.meta.resolved.startOfWeek).toBe("2026-09-21T00:00:00+00:00");
    expect(titles(utc.data)).toEqual([
      "domingo anterior",
      "quinta",
      "segunda 00:00",
    ]);
  });

  test("the counters match the lists for the same person and instant, and a task both overdue and in progress counts once, as overdue", async () => {
    const { me, lucas, asGabriel, asLucas } = await people();
    const inProgress = await statusNamed(asGabriel, "Em progresso");
    const canceled = await statusNamed(asGabriel, "Cancelado");
    const mine = { assigneeIds: [me] };
    const overdueAndStarted = await createTask(asGabriel, {
      ...mine,
      title: "atrasada e em andamento",
      dueAt: "2026-09-21T10:00:00-03:00",
      statusId: inProgress.id,
    });
    await createTask(asGabriel, {
      ...mine,
      title: "atrasada",
      dueAt: "2026-09-22",
    });
    await createTask(asGabriel, {
      ...mine,
      title: "vence hoje",
      dueAt: "2026-09-23T18:00:00-03:00",
    });
    await createTask(asGabriel, {
      ...mine,
      title: "começa hoje",
      startAt: "2026-09-23",
    });
    await createTask(asGabriel, {
      ...mine,
      title: "em andamento sem data",
      statusId: inProgress.id,
    });
    await createTask(asGabriel, {
      ...mine,
      title: "em andamento com prazo sábado",
      statusId: inProgress.id,
      dueAt: "2026-09-26",
    });
    await createTask(asGabriel, {
      ...mine,
      title: "vence amanhã",
      dueAt: "2026-09-24",
    });
    await createTask(asGabriel, {
      ...mine,
      title: "começa sábado",
      startAt: "2026-09-26",
    });
    await createTask(asGabriel, {
      ...mine,
      title: "vence em dez dias",
      dueAt: "2026-10-03",
    });
    await createTask(asGabriel, { ...mine, title: "sem data" });
    await createTask(asGabriel, { title: "sem data e sem responsável" });
    const done = await createTask(asGabriel, {
      ...mine,
      title: "concluída atrasada",
      dueAt: "2026-09-22",
    });
    await okJson(await completeTask(asGabriel, done.id));
    await createTask(asGabriel, {
      ...mine,
      title: "cancelada hoje",
      dueAt: "2026-09-23",
      statusId: canceled.id,
    });
    const shared = await createProject(asLucas, { title: "Do Lucas" });
    await createTask(asLucas, {
      projectId: shared.id,
      title: "do lucas, vence hoje",
      dueAt: "2026-09-23",
      assigneeIds: [lucas.id.toString()],
    });

    const counts = await viewOk<Counts>(asGabriel, "counts");
    const today = await viewOk<TodayView>(asGabriel, "today");
    const upcoming = await viewOk<UpcomingView>(asGabriel, "upcoming");

    const myTasks = await viewOk<
      SearchPage & { groups: { today: number; noDate: number } }
    >(asGabriel, "mine");
    expect(counts).toEqual({
      overdue: today.overdue.length,
      today: today.today.length,
      todayTotal: myTasks.groups.today,
      inProgress: today.inProgress.length,
      upcoming: upcoming.total,
      mine: myTasks.total,
      noDate: myTasks.groups.noDate,
      awaitingReview: 0,
      waitingOnOthers: 0,
    });
    expect(today.counts).toEqual({
      overdue: counts.overdue,
      today: counts.today,
      todayTotal: counts.todayTotal,
      inProgress: counts.inProgress,
      awaitingReview: 0,
      waiting: 0,
    });
    // NOTE: fazer-ai/projects#220. Today is overdue + today, never the in-progress bucket.
    expect(counts.todayTotal).toBe(today.overdue.length + today.today.length);
    // NOTE: The in-progress task with no date is in both Today (by its status) and the undated
    // search (open, mine, no date): different questions, and only Today's buckets are exclusive.
    expect(counts).toEqual({
      overdue: 2,
      today: 2,
      todayTotal: 4,
      inProgress: 2,
      upcoming: 3,
      mine: 11,
      // NOTE: the task that started by today with no due date is in My tasks' Today (#209), and the
      // one that starts this week with no due date is in Next 7 days, as in the Upcoming view (#216).
      noDate: 3,
      awaitingReview: 0,
      waitingOnOthers: 0,
    });
    const undated = await searchOk(asGabriel, { filter: UNDATED_FILTER });
    expect(titles(undated.data)).toEqual([
      "em andamento sem data",
      "sem data",
      "sem data e sem responsável",
    ]);
    expect(titles(today.overdue)).toEqual([
      "atrasada",
      "atrasada e em andamento",
    ]);
    expect(titles(today.today)).toEqual(["começa hoje", "vence hoje"]);
    expect(titles(today.inProgress)).toEqual([
      "em andamento com prazo sábado",
      "em andamento sem data",
    ]);
    expect(today.inProgress.every((task) => task.reason === "status")).toBe(
      true,
    );
    const everyBucket = [...today.overdue, ...today.today, ...today.inProgress];
    expect(
      everyBucket.filter((task) => task.id === overdueAndStarted.id),
    ).toHaveLength(1);
    expect(new Set(ids(everyBucket)).size).toBe(everyBucket.length);

    // NOTE: A saved Today view is the same filter, so its tasks are the three buckets flattened.
    const flattened = await searchOk(asGabriel, { filter: TODAY_FILTER });
    expect(flattened.total).toBe(
      counts.overdue + counts.today + counts.inProgress,
    );
    expect(new Set(ids(flattened.data))).toEqual(new Set(ids(everyBucket)));
  });

  test("upcoming covers [tomorrow, tomorrow + days) by due or start date, grouped by the caller's local date", async () => {
    const { me, asGabriel } = await people();
    await createTask(asGabriel, {
      title: "sexta 22:30",
      dueAt: "2026-09-25T22:30:00-03:00",
      assigneeIds: [me],
    });
    await createTask(asGabriel, {
      title: "começa quinta, vence domingo",
      startAt: "2026-09-24",
      dueAt: "2026-09-27",
      assigneeIds: [me],
    });

    const local = await viewOk<UpcomingView>(asGabriel, "upcoming", "?days=2");
    expect(local.days.map((day) => day.date)).toEqual([
      "2026-09-24",
      "2026-09-25",
    ]);
    expect(local.days.map((day) => titles(day.tasks))).toEqual([
      ["começa quinta, vence domingo"],
      ["sexta 22:30"],
    ]);
    expect(local.days[0]?.tasks[0]?.reason).toBe("start");
    expect(local.days[1]?.tasks[0]?.reason).toBe("due");
    expect(local.total).toBe(2);

    // NOTE: In UTC it is already Thursday, so the window starts Friday, and 22:30 of Friday in São
    // Paulo is 01:30 of Saturday there.
    const utc = await viewOk<UpcomingView>(
      asGabriel,
      "upcoming",
      "?days=2&tz=UTC",
    );
    expect(utc.days.map((day) => day.date)).toEqual([
      "2026-09-25",
      "2026-09-26",
    ]);
    expect(utc.days.map((day) => titles(day.tasks))).toEqual([
      [],
      ["sexta 22:30"],
    ]);

    // NOTE: With both dates in the window, the task is listed once, under the EARLIER one.
    const week = await viewOk<UpcomingView>(asGabriel, "upcoming");
    expect(week.days).toHaveLength(7);
    expect(week.total).toBe(2);
    expect(week.days.map((day) => titles(day.tasks))).toEqual([
      ["começa quinta, vence domingo"],
      ["sexta 22:30"],
      [],
      [],
      [],
      [],
      [],
    ]);
    expect(week.days[0]?.tasks[0]?.reason).toBe("start");
    for (const days of ["0", "61", "1.5", "x"]) {
      await error422(
        await api(`/api/v1/views/upcoming?days=${days}`, {
          headers: asGabriel,
        }),
      );
    }
  });

  test("project with includeChildren takes the descendants and without it only the project; text finds a word that is only in the description; someone else's private project answers total 0", async () => {
    const { gabriel, lucas, asGabriel, asLucas } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    const c = await createProject(asGabriel, { title: "C", parentId: b.id });
    const d = await createProject(asGabriel, { title: "D" });
    for (const project of [a, b, c, d]) {
      await createTask(asGabriel, {
        title: `em ${project.title}`,
        projectId: project.id,
      });
    }
    const only = await searchOk(asGabriel, {
      filter: { field: "project", op: "eq", value: a.id },
    });
    expect(titles(only.data)).toEqual(["em A"]);
    const tree = await searchOk(asGabriel, {
      filter: {
        field: "project",
        op: "eq",
        value: a.id,
        includeChildren: true,
      },
    });
    expect(titles(tree.data)).toEqual(["em A", "em B", "em C"]);
    const subtree = await searchOk(asGabriel, {
      filter: {
        field: "project",
        op: "in",
        value: [b.id, d.id],
        includeChildren: true,
      },
    });
    expect(titles(subtree.data)).toEqual(["em B", "em C", "em D"]);
    const outside = await searchOk(asGabriel, {
      filter: {
        field: "project",
        op: "nin",
        value: [a.id],
        includeChildren: true,
      },
    });
    expect(titles(outside.data)).toEqual(["em D"]);

    await createTask(asGabriel, {
      title: "Fechamento do mês",
      projectId: d.id,
      description: "Enviar o **relatório** até sexta",
    });
    await createTask(asGabriel, {
      title: "Outra coisa",
      projectId: d.id,
      description: "nada a ver",
    });
    const text = await searchOk(asGabriel, {
      filter: { field: "text", op: "contains", value: "relatório" },
    });
    expect(titles(text.data)).toEqual(["Fechamento do mês"]);
    const prefix = await searchOk(asGabriel, {
      filter: { field: "text", op: "contains", value: "fecha RELAT" },
    });
    expect(titles(prefix.data)).toEqual(["Fechamento do mês"]);

    // NOTE: round-5 review finding: splitting the query into words on any non-letter/non-digit
    // character (the previous approach) tore "contato@exemplo.example.net" into "contato", "exemplo" and
    // "com" before the search ever reached Postgres, and the task below has none of "exemplo" or
    // "com" as a standalone word, only as part of the address. A search for the address, verbatim
    // or by prefix, has to find it the same way the document's own tsvector tokenizes it.
    await createTask(asGabriel, {
      title: "Encaminhar para contato@exemplo.example.net",
      projectId: d.id,
    });
    const byEmail = await searchOk(asGabriel, {
      filter: {
        field: "text",
        op: "contains",
        value: "contato@exemplo.example.net",
      },
    });
    expect(titles(byEmail.data)).toEqual([
      "Encaminhar para contato@exemplo.example.net",
    ]);
    const byEmailPrefix = await searchOk(asGabriel, {
      filter: {
        field: "text",
        op: "contains",
        value: "contato@exemplo.example",
      },
    });
    expect(titles(byEmailPrefix.data)).toEqual([
      "Encaminhar para contato@exemplo.example.net",
    ]);

    // NOTE: round-6 review finding: `&` inside a query chunk has to be a SPLIT point, not a
    // character to delete, or "AT&T" glues into "att", a lexeme neither this task's tsvector (which
    // has the separate lexemes "at" and "t", the same way Postgres indexes any "&"-joined pair) nor
    // any real document ever has.
    await createTask(asGabriel, {
      title: "Ligar para AT&T amanhã",
      projectId: d.id,
    });
    const byAmpersand = await searchOk(asGabriel, {
      filter: { field: "text", op: "contains", value: "AT&T" },
    });
    expect(titles(byAmpersand.data)).toEqual(["Ligar para AT&T amanhã"]);

    // NOTE: round-7 review finding: `https://` is Postgres's own "protocol" token and contributes
    // no lexeme at all (verified with ts_debug), so a query built without stripping it needs a
    // `https:*` term no document can ever satisfy, and it is not even syntactically valid to leave
    // the scheme joined to what follows it (to_tsquery's own grammar rejects `https://...:*`
    // outright). A URL search has to find the task with that URL verbatim.
    await createTask(asGabriel, {
      title: "Ver https://example.com/path para detalhes",
      projectId: d.id,
    });
    const byUrl = await searchOk(asGabriel, {
      filter: {
        field: "text",
        op: "contains",
        value: "https://example.com/path",
      },
    });
    expect(titles(byUrl.data)).toEqual([
      "Ver https://example.com/path para detalhes",
    ]);

    const secret = await createProject(asLucas, {
      title: "Privado do Lucas",
      isPrivate: true,
    });
    const hidden = await createTask(asLucas, {
      title: "segredo com relatório",
      projectId: secret.id,
      assigneeIds: [lucas.id.toString()],
    });
    // NOTE: A child restricted to its own people, with this caller among them, is visible on its
    // own, but asking for the private root with its children must not reach it: the root does not
    // exist for this caller (fazer-ai/projects#204: an inheriting child would be hidden too).
    const publicChild = await createProject(asLucas, {
      title: "Filho restrito",
      parentId: secret.id,
      isPrivate: true,
      memberIds: [gabriel.id.toString()],
    });
    const visibleOnItsOwn = await createTask(asLucas, {
      title: "no filho público",
      projectId: publicChild.id,
    });
    const inSecret = await searchOk(asGabriel, {
      filter: {
        field: "project",
        op: "eq",
        value: secret.id,
        includeChildren: true,
      },
    });
    expect(inSecret.total).toBe(0);
    expect(inSecret.data).toEqual([]);
    const child = await searchOk(asGabriel, {
      filter: { field: "project", op: "eq", value: publicChild.id },
    });
    expect(ids(child.data)).toEqual([visibleOnItsOwn.id]);
    const byStatus = await searchOk(asGabriel, {
      filter: { field: "status", op: "eq", value: hidden.statusId },
      limit: 200,
    });
    expect(ids(byStatus.data)).not.toContain(hidden.id);
    const byText = await searchOk(asGabriel, {
      filter: { field: "text", op: "contains", value: "segredo" },
    });
    expect(byText.total).toBe(0);
    const everything = await searchOk(asGabriel, { limit: 200 });
    expect(ids(everything.data)).not.toContain(hidden.id);
  });

  // NOTE: Round-8 review finding: rounds 5, 6 and 7 each found `textQuery`'s own hand-written JS
  // tokenizer disagreeing with Postgres's `simple` parser on one more shape of input (a compound
  // word torn apart, an operator character deleted instead of split on, a URI scheme left in as an
  // unmatchable term), and round 8 found two more (a backslash glued two words together instead of
  // splitting them, and a URI scheme wrapped in leading punctuation was never stripped). The fix
  // replaces the whole family: `textQuery` no longer tokenizes anything itself, it reads the
  // input's own lexemes back from Postgres (`unnest(to_tsvector('simple', text))`), so it is
  // right by construction for whatever shape of text reaches it. This table is every one of those
  // five rounds' inputs plus quoting and punctuation-only, each searched for verbatim against a
  // task that has it, in one project so a single search sees them all.
  test("a verbatim search finds the task that has it, whatever punctuation, scheme or escape sits in the text", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Busca" });
    const cases = [
      {
        title: "Encaminhar para contato@empresa.com.example",
        query: "contato@empresa.com.example",
      },
      { title: "Revisão pós-lançamento do produto", query: "pós-lançamento" },
      { title: "Ligar para AT&T sobre o contrato", query: "AT&T" },
      {
        title: "Ver https://exemplo.com/pagina para detalhes",
        query: "https://exemplo.com/pagina",
      },
      {
        title: "Link (https://outro.com) no rodapé",
        query: "(https://outro.com)",
      },
      {
        title: "Arquivo salvo em C:\\Projetos\\relatorio final",
        query: "C:\\Projetos\\relatorio",
      },
      { title: "Reunião d'Ana amanhã de manhã", query: "d'Ana" },
    ];
    for (const { title } of cases) {
      await createTask(asGabriel, { title, projectId: project.id });
    }
    for (const { title, query } of cases) {
      const found = await searchOk(asGabriel, {
        filter: { field: "text", op: "contains", value: query },
      });
      expect(titles(found.data)).toEqual([title]);
    }
    // NOTE: punctuation with no lexeme at all (`tsvectorLexemes` returns an empty array) is an
    // empty result, not an error and not "matches everything": `textQuery` returning `null` short
    // circuits `matchText` to `[]`, same as the pre-existing "no word at all" case.
    const nothing = await searchOk(asGabriel, {
      filter: { field: "text", op: "contains", value: "!!! &&&" },
    });
    expect(nothing.data).toEqual([]);
  });

  test("a filter with an unknown field or an operator its field does not take is a 422 that points at the node, and so are a bad sort, limit, tz and query-string filter", async () => {
    const { asGabriel } = await people();
    const unknownField = await error422(
      await search(asGabriel, {
        filter: { and: [OPEN, { field: "colour", op: "eq", value: "red" }] },
      }),
    );
    expect(unknownField.path).toBe("/filter/and/1");
    expect(unknownField.code).toBe("unknownField");
    expect(unknownField.error).toContain("colour");

    const wrongOp = await error422(
      await search(asGabriel, {
        filter: {
          or: [OPEN, { not: { field: "dueAt", op: "contains", value: "x" } }],
        },
      }),
    );
    expect(wrongOp.path).toBe("/filter/or/1/not");
    expect(wrongOp.code).toBe("operatorNotAllowed");

    const tooMany = await search(asGabriel, { filter: OPEN, limit: 201 });
    expect(tooMany.status).toBe(422);
    expect(await tooMany.text()).toContain("limit");

    const badSort = await error422(
      await search(asGabriel, {
        filter: OPEN,
        sort: [
          { field: "dueAt", dir: "asc" },
          { field: "description", dir: "asc" },
        ],
      }),
    );
    expect(badSort.path).toBe("/sort/1/field");

    const badTz = await error422(
      await search(asGabriel, { filter: OPEN, tz: "Mars/Olympus_Mons" }),
    );
    expect(badTz.path).toBe("/tz");

    const notJson = await error422(
      await api("/api/v1/tasks?filter=%7Bnope", { headers: asGabriel }),
    );
    expect(notJson.path).toBe("/filter");
    const getWrongOp = await error422(
      await api(
        `/api/v1/tasks?filter=${encodeURIComponent(JSON.stringify({ field: "dueAt", op: "contains", value: "x" }))}`,
        { headers: asGabriel },
      ),
    );
    expect(getWrongOp.path).toBe("/filter");
    expect(getWrongOp.code).toBe("operatorNotAllowed");
    const getBadSort = await error422(
      await api("/api/v1/tasks?sort=-dueAt,colour", { headers: asGabriel }),
    );
    expect(getBadSort.path).toBe("/sort/1");
  });

  test("GET /tasks with the filter and sort in the query string answers what POST /tasks/search answers", async () => {
    const { me, asGabriel } = await people();
    for (let i = 1; i <= 5; i++) {
      await createTask(asGabriel, {
        title: `tarefa ${i}`,
        priority: i % 3,
        dueAt: `2026-09-2${i}`,
        assigneeIds: [me],
      });
    }
    const filter = { field: "dueAt", op: "gte", value: "yesterday" };
    const posted = await searchOk(asGabriel, {
      filter,
      sort: [
        { field: "priority", dir: "desc" },
        { field: "dueAt", dir: "asc" },
      ],
      limit: 2,
      offset: 1,
    });
    const query = new URLSearchParams({
      filter: JSON.stringify(filter),
      sort: "-priority,dueAt",
      limit: "2",
      offset: "1",
    });
    const got = await okJson<SearchPage>(
      await api(`/api/v1/tasks?${query}`, { headers: asGabriel }),
    );
    expect(got).toEqual(posted);
    expect(got.total).toBe(4);
    expect(got.limit).toBe(2);
    expect(got.offset).toBe(1);
    expect(got.meta.resolved).toEqual({
      yesterday: "2026-09-22T00:00:00-03:00",
    });
  });

  test("sort puts tasks without the date last in both directions, and the default is the manual order", async () => {
    const { me, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Ordem" });
    const make = (title: string, dueAt?: string) =>
      createTask(asGabriel, {
        title,
        projectId: project.id,
        assigneeIds: [me],
        ...(dueAt ? { dueAt } : {}),
      });
    await make("c sem prazo");
    await make("b dia 25", "2026-09-25");
    await make("a dia 24", "2026-09-24");
    const filter = { field: "project", op: "eq", value: project.id };
    const asc = await searchOk(asGabriel, {
      filter,
      sort: [{ field: "dueAt", dir: "asc" }],
    });
    expect(asc.data.map((task) => task.title)).toEqual([
      "a dia 24",
      "b dia 25",
      "c sem prazo",
    ]);
    const desc = await searchOk(asGabriel, {
      filter,
      sort: [{ field: "dueAt", dir: "desc" }],
    });
    expect(desc.data.map((task) => task.title)).toEqual([
      "b dia 25",
      "a dia 24",
      "c sem prazo",
    ]);
    const manual = await searchOk(asGabriel, { filter });
    expect(manual.data.map((task) => task.title)).toEqual([
      "c sem prazo",
      "b dia 25",
      "a dia 24",
    ]);
    const byTitle = await searchOk(asGabriel, {
      filter,
      sort: [{ field: "title", dir: "asc" }],
    });
    expect(byTitle.data.map((task) => task.title)).toEqual([
      "a dia 24",
      "b dia 25",
      "c sem prazo",
    ]);
  });

  test("not and neq are the complement of the condition, so they include the tasks without the date", async () => {
    const { me, asGabriel } = await people();
    await createTask(asGabriel, {
      title: "ontem",
      dueAt: "2026-09-22T10:00:00-03:00",
      assigneeIds: [me],
    });
    await createTask(asGabriel, {
      title: "semana que vem",
      dueAt: "2026-09-30",
      assigneeIds: [me],
    });
    await createTask(asGabriel, { title: "sem prazo", assigneeIds: [me] });
    const notOverdue = await searchOk(asGabriel, {
      filter: { not: { field: "dueAt", op: "lt", value: "today" } },
    });
    expect(titles(notOverdue.data)).toEqual(["sem prazo", "semana que vem"]);
    const notYesterday = await searchOk(asGabriel, {
      filter: {
        field: "dueAt",
        op: "neq",
        value: "2026-09-22T10:00:00-03:00",
      },
    });
    expect(titles(notYesterday.data)).toEqual(["sem prazo", "semana que vem"]);
    const noLabel = await searchOk(asGabriel, {
      filter: { not: { field: "label", op: "notEmpty" } },
    });
    expect(noLabel.total).toBe(3);
  });

  test("done eq false is the one definition of open: a cancelled task is closed, and the tree's openCount agrees with the search", async () => {
    const { me, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Aberta?" });
    const canceled = await statusNamed(asGabriel, "Cancelado");
    const base = { projectId: project.id, assigneeIds: [me] };
    await createTask(asGabriel, { ...base, title: "aberta" });
    await createTask(asGabriel, {
      ...base,
      title: "cancelada",
      statusId: canceled.id,
    });
    const done = await createTask(asGabriel, { ...base, title: "concluída" });
    await okJson(await completeTask(asGabriel, done.id));

    const inProject = { field: "project", op: "eq", value: project.id };
    const open = await searchOk(asGabriel, {
      filter: { and: [inProject, { field: "done", op: "eq", value: false }] },
    });
    const closed = await searchOk(asGabriel, {
      filter: { and: [inProject, { field: "done", op: "eq", value: true }] },
    });
    expect(titles(open.data)).toEqual(["aberta"]);
    expect(titles(closed.data)).toEqual(["cancelada", "concluída"]);
    const tree = await okJson<{
      data: Array<{ id: string; openCount: number }>;
    }>(await api("/api/v1/projects/tree", { headers: asGabriel }));
    expect(tree.data.find((node) => node.id === project.id)?.openCount).toBe(
      open.total,
    );
  });

  // NOTE: `recurring` was a #31 placeholder (no task could have a recurrence yet) that matched
  // nothing/everything by construction; issue #9 gave it the real `recurringWhere` predicate. This
  // is the scenario the acceptance verifier flagged as BLOCKED: the filter through the real
  // `POST /tasks/search` route, not just the unit-level `compileFilter` (`tasks.filter.test.ts`).
  test("recurring finds only the task with a rule through the real search route", async () => {
    const { me, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Rotina" });
    const base = { projectId: project.id, assigneeIds: [me] };
    const plain = await createTask(asGabriel, { ...base, title: "avulsa" });
    const recurring = await createTask(asGabriel, {
      ...base,
      title: "diária",
      dueAt: "2026-09-24",
    });
    await okJson(
      await json(
        `/api/v1/tasks/${recurring.id}/recurrence`,
        "PUT",
        { spec: "daily" },
        asGabriel,
      ),
    );

    const inProject = { field: "project", op: "eq", value: project.id };
    const recurringOnly = await searchOk(asGabriel, {
      filter: {
        and: [inProject, { field: "recurring", op: "eq", value: true }],
      },
    });
    const plainOnly = await searchOk(asGabriel, {
      filter: {
        and: [inProject, { field: "recurring", op: "eq", value: false }],
      },
    });
    expect(ids(recurringOnly.data)).toEqual([recurring.id]);
    expect(ids(plainOnly.data)).toEqual([plain.id]);
  });

  // NOTE: Issue #6 reads `amanhã` in a task's input and this issue reads it in a filter; both go
  // through one parser and the same clock, so a task created "for tomorrow" at 22:00 is found by
  // the filter's tomorrow and shows up under tomorrow in Upcoming.
  test("a task created due amanhã is found by the filter's amanhã and listed under tomorrow in Upcoming", async () => {
    // NOTE: A day far from the real one, so a task input that read the process clock instead of
    // the API's would land on another date and fail here whatever day the suite runs.
    pinClock("2031-05-20T22:00:00-03:00");
    const { me, asGabriel } = await people();
    const task = await createTask(asGabriel, {
      title: "para amanhã",
      dueAt: "amanhã",
      assigneeIds: [me],
    });
    expect(task.dueAt).toBe("2031-05-21T12:00:00-03:00");
    const found = await searchOk(asGabriel, {
      filter: {
        and: [
          { field: "dueAt", op: "gte", value: "amanhã" },
          { field: "dueAt", op: "lt", value: "amanhã+1d" },
        ],
      },
    });
    expect(ids(found.data)).toEqual([task.id]);
    const upcoming = await viewOk<UpcomingView>(asGabriel, "upcoming");
    expect(upcoming.days[0]?.date).toBe("2031-05-21");
    expect(ids(upcoming.days[0]?.tasks ?? [])).toEqual([task.id]);
  });

  // NOTE: Every operator of every field, compiled and run against PostgreSQL: a `where` Prisma
  // refuses (`not: null` on a column that cannot be null, say) is a 500 no unit test can see.
  test("every operator of every field compiles to a query the database runs", async () => {
    const { me, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Todos" });
    await createTask(asGabriel, {
      title: "uma",
      projectId: project.id,
      assigneeIds: [me],
      dueAt: "2026-09-24",
      startAt: "2026-09-23",
    });
    const sample: Record<string, unknown> = {
      id: project.id,
      user: "me",
      bool: false,
      int: 3,
      date: "today",
      string: "trello:1",
      text: "uma",
    };
    const conditions: Array<Record<string, unknown>> = [];
    for (const [field, spec] of Object.entries(FILTER_FIELDS)) {
      const scalar =
        spec.kind === "enum" ? (spec.values?.[0] as string) : sample[spec.kind];
      for (const op of spec.ops) {
        const value =
          op === "empty" || op === "notEmpty"
            ? undefined
            : op === "in" || op === "nin"
              ? [scalar]
              : op === "between"
                ? [scalar, "startOfMonth+1m"].slice(0, 2)
                : scalar;
        const condition = {
          field,
          op,
          ...(value === undefined ? {} : { value }),
        };
        if (op === "between" && spec.kind === "int") condition.value = [1, 4];
        conditions.push(condition);
      }
    }
    expect(conditions.length).toBeGreaterThan(90);
    // NOTE: A few searches at a time instead of 90-odd one after another, which took most of the
    // 30s on a loaded machine (fazer-ai/projects#96). Each one is still its own request.
    const BATCH = 8;
    for (let i = 0; i < conditions.length; i += BATCH) {
      const batch = conditions.slice(i, i + BATCH);
      const statuses = await Promise.all(
        batch.map(async (condition) => {
          const res = await search(asGabriel, { filter: { not: condition } });
          return `${condition.field} ${condition.op}: ${res.status}`;
        }),
      );
      expect(statuses).toEqual(
        batch.map((condition) => `${condition.field} ${condition.op}: 200`),
      );
    }
  });

  test("the time zone defaults to the caller's and `me` is the caller", async () => {
    const { me, lucas, asGabriel, asLucas } = await people();
    const shared = await createProject(asGabriel, { title: "Time" });
    const mine = await createTask(asGabriel, {
      title: "minha",
      projectId: shared.id,
      assigneeIds: [me],
    });
    const his = await createTask(asGabriel, {
      title: "dele",
      projectId: shared.id,
      assigneeIds: [lucas.id.toString()],
    });
    const filter = { field: "assignee", op: "eq", value: "me" };
    const asMe = await searchOk(asGabriel, { filter });
    const asHim = await searchOk(asLucas, { filter });
    expect(ids(asMe.data)).toEqual([mine.id]);
    expect(ids(asHim.data)).toEqual([his.id]);
    expect(asMe.meta.tz).toBe("America/Sao_Paulo");
    const utc = await searchOk(asGabriel, { filter, tz: "UTC" });
    expect(utc.meta.tz).toBe("UTC");
  });
});
