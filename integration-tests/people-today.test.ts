import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import pg from "pg";
import type { peopleTodayView } from "@/api/features/tasks/views/person-views.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createAgentFor,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { pinClock, releaseClock, type TodayView } from "./helpers/search";
import {
  createProject,
  createTask,
  type Headers,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: Today of many people in one read (fazer-ai/projects#870), at 22:00 of Wednesday 2026-09-23 in
// São Paulo, already Thursday in UTC.
const NOW = "2026-09-23T22:00:00-03:00";

type Answer = Awaited<ReturnType<typeof peopleTodayView>>;
type Entry = Answer["data"][number];

const ask = (headers: Headers, handles: unknown, query = "") =>
  api(`/api/v1/people/tasks/today${query}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ handles }),
  });
const people = async (headers: Headers, handles: string[], query = "") =>
  okJson<Answer>(await ask(headers, handles, query));
const titlesOf = (entry: Entry | undefined) => ({
  overdue: entry?.overdue.map((task) => task.title),
  today: entry?.today.map((task) => task.title),
});

async function person(handle: string) {
  const user = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: `Pessoa ${handle}`,
  });
  const cookie = await sessionCookieFor(user);
  return { user, id: user.id.toString(), cookie, headers: withCookie(cookie) };
}

async function fixture() {
  const ana = await person("ana");
  const bia = await person("bia");
  const caio = await person("caio");
  const open = await createProject(bia.headers, { title: "Operação" });
  const secret = await createProject(bia.headers, {
    title: "Segredo da Bia",
    isPrivate: true,
  });
  const task = (
    title: string,
    dates: Record<string, unknown>,
    assigneeIds: string[],
    projectId = open.id,
  ) => createTask(bia.headers, { projectId, title, assigneeIds, ...dates });
  return { ana, bia, caio, open, secret, task };
}

describeIntegration("Today of several people in one read", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await dropOtherOrganizations();
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(async () => {
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test("each entry has the overdue and today of the person's own endpoint, with the caller's visibility", async () => {
    const { ana, bia, caio, open, secret, task } = await fixture();
    await task("de hoje", { dueAt: "2026-09-23" }, [bia.id]);
    await task("atrasada nova", { dueAt: "2026-09-22" }, [bia.id]);
    await task("atrasada velha", { dueAt: "2026-09-01" }, [bia.id, caio.id]);
    await task("começou", { startAt: "2026-09-20" }, [bia.id]);
    await task("amanhã", { dueAt: "2026-09-24" }, [bia.id]);
    await task("sem data", {}, [bia.id]);
    await task("secreta", { dueAt: "2026-09-02" }, [bia.id], secret.id);
    await createTask(bia.headers, {
      title: "pessoal",
      dueAt: "2026-09-03",
      assigneeIds: [bia.id],
    });

    const handles = ["caio", "bia", "ana"];
    const seen = await people(ana.headers, handles);
    expect(seen.meta).toEqual({ tz: "America/Sao_Paulo" });
    expect(seen.data.map((entry) => entry.handle)).toEqual(handles);
    expect(seen.data.map((entry) => entry.counts)).toEqual([
      { overdue: 1, today: 0, todayTotal: 1 },
      { overdue: 2, today: 2, todayTotal: 4 },
      { overdue: 0, today: 0, todayTotal: 0 },
    ]);
    expect(seen.data[1]?.person).toEqual({
      id: bia.id,
      handle: "bia",
      name: "Pessoa bia",
    });
    expect(titlesOf(seen.data[1])).toEqual({
      overdue: ["atrasada velha", "atrasada nova"],
      today: ["de hoje", "começou"],
    });
    expect(JSON.stringify(seen)).not.toMatch(/secreta|pessoal|Segredo/);
    const row = seen.data[0]?.overdue[0];
    expect(row).toEqual({
      id: expect.any(String),
      title: "atrasada velha",
      project: { id: open.id, title: "Operação" },
      dueAt: "2026-09-01T12:00:00-03:00",
      startAt: null,
      allDay: true,
      timezone: "America/Sao_Paulo",
      status: { name: expect.any(String), category: expect.any(String) },
    });

    // NOTE: whoever asks, the same numbers and the same rows as one person at a time.
    for (const headers of [ana.headers, bia.headers]) {
      const many = await people(headers, handles);
      for (const entry of many.data) {
        const one = await okJson<TodayView>(
          await api(`/api/v1/people/${entry.handle}/tasks/today`, { headers }),
        );
        const { overdue, today, todayTotal } = one.counts;
        expect(entry.counts).toEqual({ overdue, today, todayTotal });
        expect(entry.overdue.map(({ id }) => id)).toEqual(
          one.overdue.map(({ id }) => id),
        );
        expect(entry.today.map(({ id }) => id)).toEqual(
          one.today.map(({ id }) => id),
        );
      }
    }
    expect((await people(bia.headers, ["bia"])).data[0]?.counts?.overdue).toBe(
      4,
    );
  });

  test("the counts are of everything and only the first 10 tasks are listed, overdue first", async () => {
    const { ana, bia, caio, task } = await fixture();
    for (let day = 1; day <= 12; day++)
      await task(
        `a${day}`,
        { dueAt: `2026-08-${String(day).padStart(2, "0")}` },
        [bia.id],
      );
    await task("hoje da bia", { dueAt: "2026-09-23" }, [bia.id]);
    for (let n = 1; n <= 8; n++)
      await task(`c${n}`, { dueAt: `2026-08-0${n}` }, [caio.id]);
    // NOTE: the last one is Ana's too, first in her list and past the 10 of his.
    for (const n of [1, 2, 3])
      await task(
        `h${n}`,
        { dueAt: "2026-09-23" },
        n === 3 ? [caio.id, ana.id] : [caio.id],
      );

    const { data } = await people(ana.headers, ["bia", "caio", "ana"]);
    expect(data.map((entry) => entry.counts)).toEqual([
      { overdue: 12, today: 1, todayTotal: 13 },
      { overdue: 8, today: 3, todayTotal: 11 },
      { overdue: 0, today: 1, todayTotal: 1 },
    ]);
    expect(titlesOf(data[0])).toEqual({
      overdue: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10"],
      today: [],
    });
    expect(titlesOf(data[1])).toEqual({
      overdue: ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"],
      today: ["h1", "h2"],
    });
    expect(titlesOf(data[2])).toEqual({ overdue: [], today: ["h3"] });
  });

  test("a handle nobody has, a deactivated account and someone of another organization come empty; a repeated one answers twice", async () => {
    const { ana, bia, caio, task } = await fixture();
    await task("atrasada", { dueAt: "2026-09-22" }, [bia.id, caio.id]);
    const bot = await createAgentFor(bia.user.id, {
      handle: "bia-bot",
      name: "Bot",
    });
    await task("do bot", { dueAt: "2026-09-23" }, [bot.id.toString()]);
    await prisma.user.update({
      where: { id: caio.user.id },
      data: { deactivatedAt: new Date() },
    });
    const other = await openOrganization();
    const away = await person("fora");
    await prisma.organizationMember.updateMany({
      where: { userId: away.user.id },
      data: { orgId: other.id },
    });

    const asked = ["ninguem", "@Bia", "caio", "fora", "bia", "bia-bot"];
    const { data } = await people(ana.headers, asked);
    expect(data.map((entry) => entry.handle)).toEqual(asked);
    const empty = { person: null, counts: null, overdue: [], today: [] };
    for (const at of [0, 2, 3])
      expect(data[at]).toEqual({ handle: asked[at] as string, ...empty });
    expect(data[1]).toEqual({ ...(data[4] as Entry), handle: "@Bia" });
    expect(data[4]?.counts?.overdue).toBe(1);
    expect(data[4]?.counts?.today).toBe(0);
    expect(titlesOf(data[5])).toEqual({ overdue: [], today: ["do bot"] });

    expect((await people(ana.headers, ["ninguem"])).data).toEqual([
      { handle: "ninguem", ...empty },
    ]);
  });

  test("the dates are the ones of the person's own endpoint, a whole day of another time zone included", async () => {
    const { ana, bia, task } = await fixture();
    await task(
      "de Auckland",
      { dueAt: "2026-09-23", timezone: "Pacific/Auckland" },
      [bia.id],
    );
    await task("com início", { startAt: "2026-09-20T09:00:00-03:00" }, [
      bia.id,
    ]);
    const { data } = await people(ana.headers, ["bia"]);
    const one = await okJson<TodayView>(
      await api("/api/v1/people/bia/tasks/today", { headers: ana.headers }),
    );
    const dates = (rows: unknown[]) =>
      (rows as Record<string, unknown>[]).map(
        ({ title, dueAt, startAt, allDay, timezone }) => ({
          title,
          dueAt,
          startAt,
          allDay,
          timezone,
        }),
      );
    const seen = [...(data[0]?.overdue ?? []), ...(data[0]?.today ?? [])];
    expect(dates(seen)).toEqual(dates([...one.overdue, ...one.today]));
    expect(dates(seen)).toContainEqual({
      title: "de Auckland",
      dueAt: "2026-09-23T12:00:00+12:00",
      startAt: null,
      allDay: true,
      timezone: "Pacific/Auckland",
    });
  });

  test("the day is the caller's, or the one of tz", async () => {
    const { ana, bia, task } = await fixture();
    await task("da noite", { dueAt: "2026-09-23T20:00:00-03:00" }, [bia.id]);
    const here = await people(ana.headers, ["bia"]);
    expect(here.data[0]?.counts).toEqual({
      overdue: 0,
      today: 1,
      todayTotal: 1,
    });
    const utc = await people(ana.headers, ["bia"], "?tz=UTC");
    expect(utc.meta.tz).toBe("UTC");
    expect(utc.data[0]?.counts).toEqual({
      overdue: 1,
      today: 0,
      todayTotal: 1,
    });
  });

  test("the queries do not grow with the handles", async () => {
    const { ana, bia, caio, task } = await fixture();
    await task("dos dois", { dueAt: "2026-09-22" }, [bia.id, caio.id]);
    await task("dos três", { dueAt: "2026-09-23" }, [ana.id, bia.id, caio.id]);
    const queries = async (handles: string[]) => {
      const spy = spyOn(pg.Client.prototype, "query");
      try {
        await people(ana.headers, handles);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    await queries(["bia"]);
    const one = await queries(["bia"]);
    expect(one).toBeGreaterThan(3);
    expect(await queries(["ana", "bia", "caio"])).toBe(one);
  });

  test("no handle, more than 50, an empty one and an unknown time zone are 422, and it takes a credential", async () => {
    const { ana } = await fixture();
    const fifty = Array.from({ length: 50 }, (_, n) => `p${n}`);
    for (const handles of [[], [...fifty, "a"], [""], "ana", undefined])
      expect((await ask(ana.headers, handles)).status).toBe(422);
    expect((await ask(ana.headers, ["ana"], "?tz=Marte")).status).toBe(422);
    expect((await people(ana.headers, fifty)).data).toHaveLength(50);
    expect((await ask({}, ["ana"])).status).toBe(401);
  });

  test("a read key asks it, and people_today answers the same", async () => {
    const { ana, bia, task } = await fixture();
    await task("atrasada", { dueAt: "2026-09-22" }, [bia.id]);
    const { token } = await createKeyByCookie(ana.cookie, {
      name: "leitura",
      scopes: ["read"],
    });
    const rest = await people(withBearer(token), ["bia", "ninguem"]);
    expect(rest.data[0]?.counts?.overdue).toBe(1);
    expect(
      await toolData<Answer>(token, "people_today", {
        handles: ["bia", "ninguem"],
      }),
    ).toEqual(rest);
    expect(
      (await toolError(token, "people_today", { handles: [] })).code,
    ).toBeString();
  });
});
