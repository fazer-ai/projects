import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import type { Prisma } from "@/../generated/prisma/client";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  pinClock,
  releaseClock,
  type SearchPage,
  TODAY_FILTER,
  type TodayView,
  viewOk,
} from "./helpers/search";
import {
  createLabel,
  createTask,
  type Headers,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

const NOW = "2026-09-23T22:00:00-03:00";
const VIEWS = "/api/v1/saved-views";

interface SavedView {
  id: string;
  ownerId: string | null;
  shared: boolean;
  name: string;
  slug: string;
  filter: unknown;
  sort: Array<{ field: string; dir: string }>;
  groupBy: string | null;
  layout: string;
  externalId: string | null;
  createdAt: string;
  updatedAt: string;
}

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const admin = await createHuman({
    email: "admin@example.com",
    handle: "admin",
    role: "ADMIN",
  });
  return {
    gabriel,
    me: gabriel.id.toString(),
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    asAdmin: withCookie(await sessionCookieFor(admin)),
  };
}

const create = (headers: Headers, body: unknown, extra: Headers = {}) =>
  json(VIEWS, "POST", body, { ...headers, ...extra });

async function created(headers: Headers, body: unknown): Promise<SavedView> {
  return okJson<SavedView>(await create(headers, body), 201);
}

const ids = (list: Array<{ id: string }>) => list.map((item) => item.id);

describeIntegration("saved views", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(async () => {
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test("a saved view with the Today filter lists what /views/today lists, flattened", async () => {
    const { me, asGabriel } = await people();
    await createTask(asGabriel, {
      title: "atrasada",
      dueAt: "2026-09-21",
      assigneeIds: [me],
    });
    await createTask(asGabriel, {
      title: "vence hoje",
      dueAt: "2026-09-23T23:30:00-03:00",
      assigneeIds: [me],
    });
    await createTask(asGabriel, {
      title: "começa hoje",
      startAt: "2026-09-23",
    });
    await createTask(asGabriel, {
      title: "semana que vem",
      dueAt: "2026-09-30",
      assigneeIds: [me],
    });
    const view = await created(asGabriel, {
      name: "Meu hoje",
      filter: TODAY_FILTER,
      sort: [{ field: "dueAt", dir: "asc" }],
    });
    expect(view).toMatchObject({
      ownerId: me,
      shared: false,
      name: "Meu hoje",
      slug: "meu-hoje",
      filter: TODAY_FILTER,
      layout: "list",
      groupBy: null,
    });
    const tasks = await okJson<SearchPage>(
      await api(`${VIEWS}/${view.id}/tasks`, { headers: asGabriel }),
    );
    const today = await viewOk<TodayView>(asGabriel, "today");
    const flattened = [...today.overdue, ...today.today, ...today.inProgress];
    expect(tasks.total).toBe(3);
    expect(new Set(ids(tasks.data))).toEqual(new Set(ids(flattened)));
    expect(tasks.data.map((task) => task.title)).toEqual([
      "atrasada",
      "vence hoje",
      "começa hoje",
    ]);
    expect(tasks.meta.resolved.tomorrow).toBe("2026-09-24T00:00:00-03:00");
    const utc = await okJson<SearchPage>(
      await api(`${VIEWS}/${view.id}/tasks?tz=UTC&limit=1&offset=1`, {
        headers: asGabriel,
      }),
    );
    expect(utc.meta.resolved.tomorrow).toBe("2026-09-25T00:00:00+00:00");
    expect(utc.limit).toBe(1);
    expect(utc.offset).toBe(1);
    expect(utc.data).toHaveLength(1);
  });

  test("a slug repeated for the same owner is a 409; another owner, or the shared namespace, may use it", async () => {
    const { asGabriel, asLucas, asAdmin } = await people();
    const filter = { field: "done", op: "eq", value: false };
    await created(asGabriel, { name: "Abertas", filter });
    const again = await create(asGabriel, {
      name: "Outra",
      slug: "abertas",
      filter,
    });
    expect(again.status).toBe(409);
    const byName = await create(asGabriel, { name: "ABERTAS", filter });
    expect(byName.status).toBe(409);
    await created(asLucas, { name: "Abertas", filter });
    const shared = await created(asAdmin, {
      name: "Abertas",
      filter,
      shared: true,
    });
    expect(shared.ownerId).toBeNull();
    expect(shared.shared).toBe(true);
    const sharedAgain = await create(asAdmin, {
      name: "Abertas de novo",
      slug: "abertas",
      filter,
      shared: true,
    });
    expect(sharedAgain.status).toBe(409);
    // NOTE: A deleted view frees its slug.
    const listed = await okJson<{ data: SavedView[] }>(
      await api(VIEWS, { headers: asGabriel }),
    );
    const abertas = listed.data.find((view) => view.slug === "abertas");
    await okJson(
      await api(`${VIEWS}/${abertas?.id}`, {
        method: "DELETE",
        headers: asGabriel,
      }),
    );
    await created(asGabriel, { name: "Abertas", filter });
    const renamed = await created(asGabriel, { name: "Segunda", filter });
    const clash = await json(
      `${VIEWS}/${renamed.id}`,
      "PATCH",
      { slug: "abertas" },
      asGabriel,
    );
    expect(clash.status).toBe(409);
  });

  // NOTE: The API checks the slug before inserting, so only the database can settle two creations
  // racing past that check, and only `NULLS NOT DISTINCT` makes it settle them for shared views.
  test("the database itself refuses a second shared view with the same slug", async () => {
    await people();
    const row = { orgId: 1n, name: "Time", slug: "time", filter: { and: [] } };
    await prisma.savedView.create({ data: row });
    const again = await prisma.savedView
      .create({ data: row })
      .then(() => "created")
      .catch((error: { code?: string }) => error.code);
    expect(again).toBe("P2002");
  });

  test("someone else's view is a 404 everywhere; a shared one is visible to everyone and only an admin creates or changes it", async () => {
    const { me, asGabriel, asLucas, asAdmin } = await people();
    const filter = { field: "assignee", op: "eq", value: "me" };
    const mine = await created(asGabriel, { name: "Minhas", filter });
    for (const res of [
      await api(`${VIEWS}/${mine.id}`, { headers: asLucas }),
      await api(`${VIEWS}/${mine.id}/tasks`, { headers: asLucas }),
      await json(`${VIEWS}/${mine.id}`, "PATCH", { name: "x" }, asLucas),
      await api(`${VIEWS}/${mine.id}`, { method: "DELETE", headers: asLucas }),
      await api(`${VIEWS}/${mine.id}`, { method: "DELETE", headers: asAdmin }),
    ]) {
      expect(res.status).toBe(404);
    }
    const refused = await create(asGabriel, {
      name: "Do time",
      filter,
      shared: true,
    });
    expect(refused.status).toBe(403);
    const shared = await created(asAdmin, {
      name: "Do time",
      filter,
      shared: true,
    });

    const lucasList = await okJson<{ data: SavedView[] }>(
      await api(VIEWS, { headers: asLucas }),
    );
    expect(ids(lucasList.data)).toEqual([shared.id]);
    const gabrielList = await okJson<{ data: SavedView[] }>(
      await api(VIEWS, { headers: asGabriel }),
    );
    expect(new Set(ids(gabrielList.data))).toEqual(
      new Set([mine.id, shared.id]),
    );

    // NOTE: A shared view is read with the READER's `me`, not the admin's who saved it.
    const task = await createTask(asGabriel, {
      title: "minha",
      assigneeIds: [me],
    });
    const asReader = await okJson<SearchPage>(
      await api(`${VIEWS}/${shared.id}/tasks`, { headers: asGabriel }),
    );
    expect(ids(asReader.data)).toEqual([task.id]);

    const forbidden = await json(
      `${VIEWS}/${shared.id}`,
      "PATCH",
      { name: "meu agora" },
      asGabriel,
    );
    expect(forbidden.status).toBe(403);
    const forbiddenDelete = await api(`${VIEWS}/${shared.id}`, {
      method: "DELETE",
      headers: asGabriel,
    });
    expect(forbiddenDelete.status).toBe(403);
    const renamed = await okJson<SavedView>(
      await json(
        `${VIEWS}/${shared.id}`,
        "PATCH",
        { name: "Do time todo" },
        asAdmin,
      ),
    );
    expect(renamed.name).toBe("Do time todo");
  });

  // NOTE: The ledger matches the person, not the key. An admin's session records the creation of a
  // shared view; the same person's key without the admin scope must not get it replayed.
  test("a recorded creation of a shared view does not replay for a key without the admin scope", async () => {
    const { asAdmin } = await people();
    const key = { "Idempotency-Key": "shared-1" };
    const body = { name: "Do time", filter: { and: [] }, shared: true };
    expect((await create(asAdmin, body, key)).status).toBe(201);
    const writer = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "sem admin",
      scopes: ["read", "write"],
    });
    const replay = await create(withBearer(writer.token), body, key);
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
  });

  test("the filter and the sort are validated on write, with the path of the invalid node", async () => {
    const { asGabriel } = await people();
    const badFilter = await create(asGabriel, {
      name: "Ruim",
      filter: { and: [{ field: "dueAt", op: "contains", value: "x" }] },
    });
    expect(badFilter.status).toBe(422);
    const body = (await badFilter.json()) as { path: string; code: string };
    expect(body.path).toBe("/filter/and/0");
    expect(body.code).toBe("operatorNotAllowed");
    const badSort = await create(asGabriel, {
      name: "Ruim",
      filter: { and: [] },
      sort: [{ field: "colour", dir: "asc" }],
    });
    expect(badSort.status).toBe(422);
    expect(((await badSort.json()) as { path: string }).path).toBe(
      "/sort/0/field",
    );
    const badLayout = await create(asGabriel, {
      name: "Ruim",
      filter: { and: [] },
      layout: "calendar",
    });
    expect(badLayout.status).toBe(422);
    const badSlug = await create(asGabriel, {
      name: "Ruim",
      slug: "Não Vale",
      filter: { and: [] },
    });
    expect(badSlug.status).toBe(422);
    expect(await prisma.savedView.count()).toBe(0);
  });

  test("PATCH is partial, every write records its activity in the same transaction, and an Idempotency-Key replays the creation", async () => {
    const { me, gabriel, asGabriel } = await people();
    const key = { "Idempotency-Key": "view-1" };
    const body = {
      name: "Kanban",
      filter: { field: "assignee", op: "eq", value: "me" },
      layout: "kanban",
      groupBy: "status",
    };
    const first = await create(asGabriel, body, key);
    const second = await create(asGabriel, body, key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    const view = (await first.json()) as SavedView;
    expect(((await second.json()) as SavedView).id).toBe(view.id);
    expect(await prisma.savedView.count()).toBe(1);

    const patched = await okJson<SavedView>(
      await json(`${VIEWS}/${view.id}`, "PATCH", { groupBy: null }, asGabriel),
    );
    expect(patched).toMatchObject({
      name: "Kanban",
      layout: "kanban",
      groupBy: null,
      filter: body.filter,
    });
    const unchanged = await okJson<SavedView>(
      await json(`${VIEWS}/${view.id}`, "PATCH", { name: "Kanban" }, asGabriel),
    );
    expect(unchanged.updatedAt).toBe(patched.updatedAt);
    await okJson(
      await api(`${VIEWS}/${view.id}`, {
        method: "DELETE",
        headers: asGabriel,
      }),
    );
    expect(
      (await api(`${VIEWS}/${view.id}`, { headers: asGabriel })).status,
    ).toBe(404);

    const activities = await prisma.activity.findMany({
      where: { entityType: "SAVED_VIEW", entityId: BigInt(view.id) },
      orderBy: { id: "asc" },
    });
    expect(activities.map((row) => row.action)).toEqual([
      "saved_view.created",
      "saved_view.updated",
      "saved_view.deleted",
    ]);
    expect(activities[1]?.before).toEqual({ groupBy: "status" });
    expect(activities[1]?.after).toEqual({ groupBy: null });
    expect(activities.every((row) => row.actorId === gabriel.id)).toBe(true);
    expect(me).toBe(gabriel.id.toString());
  });

  // NOTE: fazer-ai/projects#1236. A view saved from a project's board with its sub-projects in keeps
  // the subtree in its filter and the grouping by subproject, and reads back the same.
  test("a view grouped by subproject saves and reads back with its subtree filter", async () => {
    const { asGabriel } = await people();
    const filter = {
      field: "project",
      op: "eq",
      value: "1",
      includeChildren: true,
    };
    const view = await created(asGabriel, {
      name: "Esteira",
      filter,
      layout: "kanban",
      groupBy: "subproject",
    });
    const read = await okJson<SavedView>(
      await api(`${VIEWS}/${view.id}`, { headers: asGabriel }),
    );
    expect(read).toMatchObject({ groupBy: "subproject", filter });
    // NOTE: stored as a flag beside a null `group_by`, never an enum value a version from before it
    // (the one serving during the swap, or a rollback's) would fail to read (Codex r1).
    const [row] = await prisma.$queryRaw<
      { group_by: string | null; group_by_subproject: boolean }[]
    >`SELECT "group_by"::text, "group_by_subproject" FROM "saved_views" WHERE "id" = ${BigInt(view.id)}`;
    expect(row).toEqual({ group_by: null, group_by_subproject: true });
    const regrouped = await json(
      `${VIEWS}/${view.id}`,
      "PATCH",
      { groupBy: "status" },
      asGabriel,
    );
    expect(regrouped.status).toBe(200);
    expect(
      await prisma.savedView.findUniqueOrThrow({
        where: { id: BigInt(view.id) },
        select: { groupBy: true, groupBySubproject: true },
      }),
    ).toEqual({ groupBy: "status", groupBySubproject: false });
    const activity = await prisma.activity.findFirstOrThrow({
      where: { entityType: "SAVED_VIEW", action: "saved_view.updated" },
    });
    expect([activity.before, activity.after]).toEqual([
      { groupBy: "subproject" },
      { groupBy: "status" },
    ]);
    const bad = await json(
      `${VIEWS}/${view.id}`,
      "PATCH",
      { groupBy: "project" },
      asGabriel,
    );
    expect(bad.status).toBe(422);
  });

  test("a DELETE replayed with its Idempotency-Key still answers the recorded 200, not a 404", async () => {
    const { asGabriel } = await people();
    const view = await created(asGabriel, {
      name: "Descartável",
      filter: { and: [] },
    });
    const key = { "Idempotency-Key": "delete-1" };
    const first = await api(`${VIEWS}/${view.id}`, {
      method: "DELETE",
      headers: { ...asGabriel, ...key },
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true });
    const replay = await api(`${VIEWS}/${view.id}`, {
      method: "DELETE",
      headers: { ...asGabriel, ...key },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({ success: true });
    expect(
      await prisma.activity.count({
        where: { entityType: "SAVED_VIEW", action: "saved_view.deleted" },
      }),
    ).toBe(1);
    // NOTE: A genuinely new delete of the same, already-gone view (no replay) is still a 404: the
    // pre-ledger authorize above checks ownership, not deletion, so this 404 comes from
    // `deleteSavedView`'s own `assertWritable`, inside its transaction.
    const again = await api(`${VIEWS}/${view.id}`, {
      method: "DELETE",
      headers: asGabriel,
    });
    expect(again.status).toBe(404);
  });

  test("/changes shows a person their own views and the shared ones, never someone else's, deleted or not", async () => {
    const { asGabriel, asLucas, asAdmin } = await people();
    const filter = { and: [] };
    const mine = await created(asGabriel, { name: "Minha", filter });
    const gone = await created(asGabriel, { name: "Apagada", filter });
    await okJson(
      await api(`${VIEWS}/${gone.id}`, {
        method: "DELETE",
        headers: asGabriel,
      }),
    );
    const shared = await created(asAdmin, {
      name: "Do time",
      filter,
      shared: true,
    });
    await ageChanges();
    const seen = async (headers: Headers) => {
      const res = await api("/api/v1/changes?since=0&limit=500", { headers });
      const { data } = (await res.json()) as {
        data: Array<{ entityType: string; entityId: string; action: string }>;
      };
      return data
        .filter((row) => row.entityType === "SAVED_VIEW")
        .map((row) => `${row.entityId} ${row.action}`);
    };
    expect(await seen(asLucas)).toEqual([`${shared.id} saved_view.created`]);
    expect(await seen(asGabriel)).toEqual([
      `${mine.id} saved_view.created`,
      `${gone.id} saved_view.created`,
      `${gone.id} saved_view.deleted`,
      `${shared.id} saved_view.created`,
    ]);
    // NOTE: SAVED_VIEW is a valid entityType to filter by, not just a value that shows up in the
    // unfiltered feed: the query schema has its own literal list, easy to forget when the Prisma
    // enum gains a member the feed itself already emits.
    const filtered = await api(
      "/api/v1/changes?since=0&limit=500&entityType=SAVED_VIEW",
      { headers: asGabriel },
    );
    expect(filtered.status).toBe(200);
    const { data } = (await filtered.json()) as {
      data: Array<{ entityType: string }>;
    };
    expect(data.length).toBeGreaterThan(0);
    expect(data.every((row) => row.entityType === "SAVED_VIEW")).toBe(true);
  });

  // NOTE: fazer-ai/projects#1049. As the import writes it (imports.test.ts): a label and a status with
  // no match here, inside a `not` and a list.
  test("an incomplete view says what is missing, answers no tasks, and is completed only with a label and a status of this organization", async () => {
    const { gabriel, asGabriel, asLucas } = await people();
    const label = await createLabel(asGabriel, { title: "urgente" });
    const kept = await createTask(asGabriel, { title: "Sem etiqueta" });
    await createTask(asGabriel, { title: "Marcada", labelIds: [label.id] });
    const status = await prisma.taskStatus.findFirstOrThrow({
      where: { orgId: 1n, isDefault: true, workflow: { isDefault: true } },
      select: { id: true },
    });
    type Operand = Prisma.InputJsonValue;
    const filterWith = (one: Operand, other: Operand) => ({
      and: [
        { not: { field: "label", op: "eq", value: one } },
        { field: "status", op: "in", value: [other] },
      ],
    });
    const { id } = await prisma.savedView.create({
      data: {
        orgId: 1n,
        ownerId: gabriel.id,
        name: "Importada",
        slug: "importada",
        filter: filterWith(
          { missing: 1, name: "Urgente", workflow: null },
          { missing: 2, name: "Em prova", workflow: "Time" },
        ),
      },
      select: { id: true },
    });
    const at = `${VIEWS}/${id}`;
    const read = async () =>
      okJson<{ missing: unknown[] }>(await api(at, { headers: asGabriel }));
    const missing = [
      {
        ref: 1,
        field: "label",
        name: "Urgente",
        workflow: null,
        excluded: true,
      },
      {
        ref: 2,
        field: "status",
        name: "Em prova",
        workflow: "Time",
        excluded: false,
      },
    ];
    expect((await read()).missing).toEqual(missing);
    const tasks = await api(`${at}/tasks`, { headers: asGabriel });
    expect(tasks.status).toBe(422);
    const refused = (await tasks.json()) as { error: string };
    expect(refused.error).toContain('label "Urgente", status "Em prova"');
    expect(refused).not.toHaveProperty("data");

    const patch = (body: unknown, headers = asGabriel) =>
      json(at, "PATCH", body, headers);
    const elsewhere = await openOrganization(2n, "outra");
    const foreign = await prisma.label.create({
      data: { orgId: 2n, title: "de lá", color: "#123456" },
      select: { id: true },
    });
    const good = status.id.toString();
    for (const body of [
      { filter: filterWith(foreign.id.toString(), good) },
      { filter: filterWith(label.id, elsewhere.status.toString()) },
      { filter: filterWith(label.id, "99999999999999999999") },
      { filter: filterWith(label.id, { missing: 2, name: null }) },
    ])
      expect((await patch(body)).status).toBe(422);
    const sorted = await patch({ sort: [{ field: "dueAt", dir: "asc" }] });
    expect(sorted.status).toBe(422);
    expect(await sorted.json()).toEqual(refused);
    expect((await patch({ filter: { and: [] } }, asLucas)).status).toBe(404);
    // NOTE: what is not the filter changes with the view still incomplete.
    expect((await patch({ name: "Trazida" })).status).toBe(200);
    expect((await read()).missing).toEqual(missing);

    const done = await patch({ filter: filterWith(label.id, good) });
    expect(((await okJson(done)) as { missing: unknown }).missing).toEqual([]);
    const page = await okJson<SearchPage>(
      await api(`${at}/tasks`, { headers: asGabriel }),
    );
    expect(ids(page.data)).toEqual([kept.id]);
  });

  test("an agent's key reads and writes its own views, and a read-only key cannot write", async () => {
    const { asGabriel } = await people();
    const cookie = asGabriel.Cookie as string;
    const reader = await createKeyByCookie(cookie, {
      name: "leitura",
      scopes: ["read"],
    });
    const refused = await create(withBearer(reader.token), {
      name: "x",
      filter: { and: [] },
    });
    expect(refused.status).toBe(403);
    const list = await api(VIEWS, { headers: withBearer(reader.token) });
    expect(list.status).toBe(200);
  });
});
