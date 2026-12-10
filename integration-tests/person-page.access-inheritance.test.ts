import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { pinClock, releaseClock } from "./helpers/search";
import {
  adminKeyOf,
  completeTask,
  createProject,
  createTask,
  type Headers,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: A person's page under inherited access (fazer-ai/projects#248 over #204). The page shows
// the person's tasks by the READER's access, and that access is now inherited down the tree: a
// sub-project that inherits from a private branch is seen by the branch's people, a restricted one
// only by its own. Every test runs at 22:00 of Wednesday 2026-09-23 in São Paulo.
const NOW = "2026-09-23T22:00:00-03:00";

interface Row {
  title: string;
  projectId: string;
}
interface Counts {
  overdue: number;
  today: number;
  todayTotal: number;
  upcoming: number;
  all: number;
  completed: number;
}
interface Page {
  all: string[];
  today: string[];
  overdue: string[];
  upcoming: string[];
  completed: string[];
  counts: Counts;
  raw: string;
}
interface Upcoming {
  days: Array<{ tasks: Row[] }>;
}
interface ToolAnswer {
  counts: Counts;
  tasks: unknown;
}

const sorted = (rows: Row[]) => rows.map((row) => row.title).sort();

// NOTE: the whole page as REST answers it: every list and the counters, plus the raw text of all
// five answers for the leak check.
async function restPage(headers: Headers, handle = "bia"): Promise<Page> {
  const read = async <T>(view: string) =>
    okJson<T>(await api(`/api/v1/people/${handle}/tasks${view}`, { headers }));
  const all = await read<{ data: Row[]; total: number }>("");
  const today = await read<{ overdue: Row[]; today: Row[] }>("/today");
  const upcoming = await read<Upcoming>("/upcoming");
  const completed = await read<{ data: Row[]; total: number }>("/completed");
  const counts = await read<{ counts: Counts }>("/counts");
  expect(all.total).toBe(all.data.length);
  expect(completed.total).toBe(completed.data.length);
  return {
    all: sorted(all.data),
    today: sorted(today.today),
    overdue: sorted(today.overdue),
    upcoming: sorted(upcoming.days.flatMap((day) => day.tasks)),
    completed: sorted(completed.data),
    counts: counts.counts,
    raw: JSON.stringify([all, today, upcoming, completed, counts]),
  };
}

// NOTE: the same page through `person_tasks`, one call per view.
async function mcpPage(token: string, handle = "bia"): Promise<Page> {
  const read = async <T>(view: string) =>
    toolData<ToolAnswer & { tasks: T }>(token, "person_tasks", {
      handle,
      view,
    });
  const all = await read<{ data: Row[] }>("all");
  const today = await read<{ overdue: Row[]; today: Row[] }>("today");
  const upcoming = await read<Upcoming>("upcoming");
  const completed = await read<{ data: Row[] }>("completed");
  for (const answer of [today, upcoming, completed]) {
    expect(answer.counts).toEqual(all.counts);
  }
  return {
    all: sorted(all.tasks.data),
    today: sorted(today.tasks.today),
    overdue: sorted(today.tasks.overdue),
    upcoming: sorted(upcoming.tasks.days.flatMap((day) => day.tasks)),
    completed: sorted(completed.tasks.data),
    counts: all.counts,
    raw: JSON.stringify([all, today, upcoming, completed]),
  };
}

const lists = ({ raw: _raw, ...rest }: Page) => rest;

const NOTHING = {
  all: [],
  today: [],
  overdue: [],
  upcoming: [],
  completed: [],
  counts: {
    overdue: 0,
    today: 0,
    todayTotal: 0,
    upcoming: 0,
    all: 0,
    completed: 0,
  },
};

// NOTE: Bia owns a private branch and every project under it, so every task below is hers to see.
// "Ramo fechado" (private root, member Carla) has four projects below: "Herda" inherits and has a
// grandchild "Neta" that inherits too; "Restrito" is restricted to its own member, Dani; "Herda com
// a Eva" inherits and adds Eva as a member of its own. Ana is in none of them.
async function fixture() {
  const human = async (handle: string, role?: "ADMIN") => {
    const user = await createHuman({
      email: `${handle}@example.com`,
      handle,
      name: handle,
      ...(role ? { role } : {}),
    });
    const cookie = await sessionCookieFor(user);
    const key = await createKeyByCookie(cookie, {
      name: "claude",
      scopes: ["read"],
    });
    return {
      id: user.id.toString(),
      as: withCookie(cookie),
      token: key.token,
    };
  };
  const ana = await human("ana");
  const bia = await human("bia");
  const carla = await human("carla");
  const dani = await human("dani");
  const eva = await human("eva");
  const admin = await human("admin", "ADMIN");

  const branch = await createProject(bia.as, {
    title: "Ramo fechado",
    isPrivate: true,
    memberIds: [carla.id],
  });
  const inherits = await createProject(bia.as, {
    title: "Herda",
    parentId: branch.id,
  });
  const grandchild = await createProject(bia.as, {
    title: "Neta",
    parentId: inherits.id,
  });
  const restricted = await createProject(bia.as, {
    title: "Restrito",
    parentId: branch.id,
    access: "RESTRICTED",
    memberIds: [dani.id],
  });
  const withEva = await createProject(bia.as, {
    title: "Herda com a Eva",
    parentId: branch.id,
    memberIds: [eva.id],
  });
  const hers = { assigneeIds: [bia.id] };
  await createTask(bia.as, {
    projectId: branch.id,
    ...hers,
    title: "do ramo",
    dueAt: "2026-09-23",
  });
  await createTask(bia.as, {
    projectId: inherits.id,
    ...hers,
    title: "herdada de hoje",
    dueAt: "2026-09-23",
  });
  await createTask(bia.as, {
    projectId: grandchild.id,
    ...hers,
    title: "neta atrasada",
    dueAt: "2026-09-22",
  });
  await createTask(bia.as, {
    projectId: restricted.id,
    ...hers,
    title: "restrita de amanhã",
    dueAt: "2026-09-24",
  });
  await createTask(bia.as, {
    projectId: withEva.id,
    ...hers,
    title: "com a eva",
    dueAt: "2026-09-25",
  });
  for (const [projectId, title] of [
    [inherits.id, "herdada entregue"],
    [restricted.id, "restrita entregue"],
  ] as const) {
    const task = await createTask(bia.as, { projectId, ...hers, title });
    await okJson(await completeTask(bia.as, task.id));
  }
  await prisma.task.updateMany({
    where: { doneAt: { not: null } },
    data: { doneAt: new Date("2026-09-23T10:00:00-03:00") },
  });
  return {
    ana,
    bia,
    carla,
    dani,
    eva,
    admin,
    branch,
    inherits,
    grandchild,
    restricted,
    withEva,
  };
}

const EVERYTHING = {
  all: [
    "com a eva",
    "do ramo",
    "herdada de hoje",
    "neta atrasada",
    "restrita de amanhã",
  ],
  today: ["do ramo", "herdada de hoje"],
  overdue: ["neta atrasada"],
  upcoming: ["com a eva", "restrita de amanhã"],
  completed: ["herdada entregue", "restrita entregue"],
  counts: {
    overdue: 1,
    today: 2,
    todayTotal: 3,
    upcoming: 2,
    all: 5,
    completed: 2,
  },
};

describeIntegration("a person's page under inherited access", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(resetTaskFixtures);

  test("a sub-project that inherits from a private branch the reader is not in shows nothing: no row, no number, no title, in REST and MCP", async () => {
    const f = await fixture();
    const hiddenWords = [
      "ramo",
      "herdada",
      "neta",
      "restrita",
      "com a eva",
      "Ramo fechado",
      "Herda",
      "Neta",
      "Restrito",
    ];
    const hiddenIds = [
      f.branch.id,
      f.inherits.id,
      f.grandchild.id,
      f.restricted.id,
      f.withEva.id,
    ];
    for (const page of [await restPage(f.ana.as), await mcpPage(f.ana.token)]) {
      expect(lists(page)).toEqual(NOTHING);
      for (const word of hiddenWords) expect(page.raw).not.toContain(word);
      for (const id of hiddenIds) {
        expect(page.raw).not.toContain(`"projectId":"${id}"`);
      }
    }

    // NOTE: a word that only hidden tasks carry counts nothing either, so a search is no probe.
    const probed = await okJson<{ counts: Counts }>(
      await api(
        `/api/v1/people/bia/tasks/counts?filter=${encodeURIComponent(
          JSON.stringify({ field: "text", op: "contains", value: "herdada" }),
        )}`,
        { headers: f.ana.as },
      ),
    );
    expect(probed.counts).toEqual(NOTHING.counts);
  });

  test("a member of the private branch sees what inherits from it, at any depth, and not the restricted sub-project", async () => {
    const f = await fixture();
    const expected = {
      all: ["com a eva", "do ramo", "herdada de hoje", "neta atrasada"],
      today: ["do ramo", "herdada de hoje"],
      overdue: ["neta atrasada"],
      upcoming: ["com a eva"],
      completed: ["herdada entregue"],
      counts: {
        overdue: 1,
        today: 2,
        todayTotal: 3,
        upcoming: 1,
        all: 4,
        completed: 1,
      },
    };
    for (const page of [
      await restPage(f.carla.as),
      await mcpPage(f.carla.token),
    ]) {
      expect(lists(page)).toEqual(expected);
      expect(page.raw).not.toContain("restrita");
      expect(page.raw).not.toContain("Restrito");
      expect(page.raw).not.toContain(`"projectId":"${f.restricted.id}"`);
    }
  });

  test("a member of the restricted sub-project alone sees its tasks and nothing of the branch above", async () => {
    const f = await fixture();
    const expected = {
      ...NOTHING,
      all: ["restrita de amanhã"],
      upcoming: ["restrita de amanhã"],
      completed: ["restrita entregue"],
      counts: { ...NOTHING.counts, upcoming: 1, all: 1, completed: 1 },
    };
    for (const page of [
      await restPage(f.dani.as),
      await mcpPage(f.dani.token),
    ]) {
      expect(lists(page)).toEqual(expected);
      for (const word of ["Ramo fechado", "herdada", "neta", "do ramo"]) {
        expect(page.raw).not.toContain(word);
      }
    }
  });

  test("a member added to one inheriting sub-project sees that one, not its siblings nor the branch", async () => {
    const f = await fixture();
    const expected = {
      ...NOTHING,
      all: ["com a eva"],
      upcoming: ["com a eva"],
      counts: { ...NOTHING.counts, upcoming: 1, all: 1 },
    };
    for (const page of [await restPage(f.eva.as), await mcpPage(f.eva.token)]) {
      expect(lists(page)).toEqual(expected);
      for (const word of ["Ramo fechado", "herdada", "neta", "restrita"]) {
        expect(page.raw).not.toContain(word);
      }
    }
  });

  test("the person and an admin see every sub-project; an admin's key without the admin scope sees as anyone else", async () => {
    const f = await fixture();
    const adminKey = await adminKeyOf(f.admin.as);
    const adminToken = (adminKey.Authorization as string).replace(
      "Bearer ",
      "",
    );
    for (const page of [
      await restPage(f.bia.as),
      await mcpPage(f.bia.token),
      await restPage(f.admin.as),
      await restPage(adminKey),
      await mcpPage(adminToken),
    ]) {
      expect(lists(page)).toEqual(EVERYTHING);
    }
    // NOTE: admin is the credential's scope: the same admin's read-only key is in no project here.
    expect(lists(await restPage(withBearer(f.admin.token)))).toEqual(NOTHING);
    expect(lists(await mcpPage(f.admin.token))).toEqual(NOTHING);
  });

  test("the page follows the tree as it changes: joining the branch, restricting a sub-project, moving one out", async () => {
    const f = await fixture();
    const patch = async (id: string, body: Record<string, unknown>) =>
      okJson(await json(`/api/v1/projects/${id}`, "PATCH", body, f.bia.as));

    await patch(f.branch.id, { addMemberIds: [f.ana.id] });
    const joined = await restPage(f.ana.as);
    expect(joined.all).toEqual([
      "com a eva",
      "do ramo",
      "herdada de hoje",
      "neta atrasada",
    ]);
    expect(joined.counts.all).toBe(4);
    expect(joined.counts.completed).toBe(1);
    expect((await mcpPage(f.ana.token)).counts).toEqual(joined.counts);

    // NOTE: restricting "Herda" cuts the branch's people off it and off "Neta", which inherits it.
    await patch(f.inherits.id, { access: "RESTRICTED" });
    for (const page of [await restPage(f.ana.as), await mcpPage(f.ana.token)]) {
      expect(page.all).toEqual(["com a eva", "do ramo"]);
      expect(page.counts.all).toBe(2);
      expect(page.counts.completed).toBe(0);
      expect(page.raw).not.toContain("herdada");
      expect(page.raw).not.toContain("neta");
    }

    // NOTE: moved to the root as a public project, "Neta" is everyone's, the branch still is not.
    await patch(f.branch.id, { removeMemberIds: [f.ana.id] });
    expect(lists(await restPage(f.ana.as))).toEqual(NOTHING);
    await okJson(
      await json(
        `/api/v1/projects/${f.grandchild.id}/move`,
        "POST",
        { parentId: null },
        f.bia.as,
      ),
    );
    for (const page of [await restPage(f.ana.as), await mcpPage(f.ana.token)]) {
      expect(page.all).toEqual(["neta atrasada"]);
      expect(page.overdue).toEqual(["neta atrasada"]);
      expect(page.counts).toEqual({
        ...NOTHING.counts,
        overdue: 1,
        todayTotal: 1,
        all: 1,
      });
    }
  });
});
