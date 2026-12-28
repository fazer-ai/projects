import { expect } from "bun:test";
import { prisma } from "@/tests/utils/integration-db";
import { api, createKeyByCookie, json, withBearer } from "./principals";

// NOTE: Shared fixtures for the task integration files. Statuses are global rows seeded by the
// migration and labels have no owner, so neither is emptied by the per-test reset of `users`:
// a file that changes them puts the seed back itself.

export type Headers = Record<string, string>;

export const TASKS = "/api/v1/tasks";

export interface Status {
  id: string;
  workflowId: string;
  name: string;
  category: "BACKLOG" | "TODO" | "IN_PROGRESS" | "DONE" | "CANCELED";
  color: string | null;
  sortOrder: number;
  isDefault: boolean;
  externalId: string | null;
}

export interface Label {
  id: string;
  title: string;
  color: string | null;
}

export interface Task {
  id: string;
  projectId: string;
  project: { id: string; title: string; kind: string };
  statusId: string;
  status: {
    id: string;
    workflowId: string;
    name: string;
    category: string;
    color: string | null;
  };
  title: string;
  description: string | null;
  descriptionFormat: string;
  descriptionText: string | null;
  mentionUserIds: string[];
  priority: number;
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  timezone: string;
  doneAt: string | null;
  doneById: string | null;
  isOpen: boolean;
  sortOrder: number;
  createdById: string;
  createdBy: {
    id: string;
    handle: string;
    kind: string;
    name: string | null;
    avatarUrl: string | null;
    owner: { id: string; handle: string; name: string | null } | null;
  };
  createdVia: string;
  assignees: Array<{
    id: string;
    handle: string;
    name: string | null;
    kind: string;
    avatarUrl: string | null;
    ownerId?: string | null;
    owner?: {
      id: string;
      handle: string;
      name: string | null;
      avatarUrl: string | null;
    } | null;
  }>;
  labels: Label[];
  recurrence: Recurrence | null;
  links: Array<{
    id: string;
    kind: string;
    direction: "out" | "in";
    task: {
      id: string;
      title: string;
      projectId: string;
      doneAt: string | null;
    };
    createdAt: string;
  }>;
  linksCount: number;
  commentsCount: number;
  attachmentsCount: number;
  completionsCount: number;
  lastApproval: {
    by: { id: string; handle: string; name: string | null; kind: string };
    approvedAt: string;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface Recurrence {
  rrule: string;
  shorthand: string | null;
  dtstart: string;
  timezone: string;
  offsetDays: number;
  mode: "CALENDAR" | "FROM_COMPLETION";
  lastRolledAt: string | null;
}

// NOTE: The seven statuses the migration seeds, in order. Restoring them by id keeps the ids every
// other file sees stable.
export const SEEDED_STATUSES: Array<
  Pick<Status, "name" | "category" | "isDefault">
> = [
  { name: "Backlog", category: "BACKLOG", isDefault: false },
  { name: "A fazer", category: "TODO", isDefault: true },
  { name: "Planejando", category: "TODO", isDefault: false },
  { name: "Em progresso", category: "IN_PROGRESS", isDefault: false },
  { name: "Review", category: "IN_PROGRESS", isDefault: false },
  { name: "Concluído", category: "DONE", isDefault: false },
  { name: "Cancelado", category: "CANCELED", isDefault: false },
];

type StatusRow = Record<string, unknown>;
let seedSnapshot: StatusRow[] = [];

// NOTE: Raw SQL and a `to_regclass` guard rather than the Prisma models, so a checkout without the
// tables (the base branch of the red proof) fails in each test instead of in a hook.
async function hasTable(name: string): Promise<boolean> {
  const [row] = await prisma.$queryRaw<Array<{ found: boolean }>>`
    SELECT to_regclass(${name}) IS NOT NULL AS found
  `;
  return row?.found ?? false;
}

// NOTE: fazer-ai/projects#284. An empty table is not a seed: photographed, it was put back empty by
// every later run, and every task creation failed with 500 until the database was made again. The
// client is the test's own transaction when it checks this without emptying the shared table.
export async function snapshotSeedStatuses(
  client: Pick<typeof prisma, "$queryRaw"> = prisma,
): Promise<void> {
  if (!(await hasTable("task_statuses"))) return;
  const rows = await client.$queryRaw<StatusRow[]>`
    SELECT * FROM "task_statuses" ORDER BY "id"
  `;
  if (rows.length === 0) {
    throw new Error(
      "task_statuses is empty in the test database, so there is no seed to restore after each test (a run stopped mid-reset leaves it so). Drop the test database and run `bun run db:test:setup` to make it again (fazer-ai/projects#284).",
    );
  }
  seedSnapshot = rows;
}

export async function resetTaskFixtures(): Promise<void> {
  if (await hasTable("labels")) {
    await prisma.$executeRaw`DELETE FROM "labels"`;
  }
  if (seedSnapshot.length === 0) return;
  // NOTE: fazer-ai/projects#284. One transaction: a run stopped, or failing, between emptying the
  // table and putting the seed back leaves the seed where it was.
  await prisma.$transaction([
    prisma.$executeRaw`TRUNCATE TABLE "task_statuses" RESTART IDENTITY CASCADE`,
    prisma.$executeRaw`
      INSERT INTO "task_statuses"
      SELECT * FROM json_populate_recordset(NULL::"task_statuses", ${JSON.stringify(seedSnapshot, (_key, value) => (typeof value === "bigint" ? value.toString() : value))}::json)
    `,
    prisma.$executeRaw`SELECT setval(pg_get_serial_sequence('task_statuses', 'id'), (SELECT max("id") FROM "task_statuses"))`,
  ]);
  // NOTE: A workflow a test created, other than the default the migration seeded, goes too: the
  // statuses above are back to the seed (the default workflow's), and the projects still on such a
  // workflow move to the default first, since a workflow in use cannot be deleted.
  if (await hasTable("task_workflows")) {
    await prisma.$transaction([
      prisma.$executeRaw`UPDATE "projects" p SET "workflow_id" = w."id" FROM "task_workflows" w WHERE w."org_id" = 1 AND w."is_default" AND p."org_id" = 1 AND p."workflow_id" <> w."id"`,
      prisma.$executeRaw`DELETE FROM "task_workflows" WHERE "org_id" = 1 AND NOT "is_default"`,
    ]);
  }
}

export async function createTask(
  headers: Headers,
  body: Record<string, unknown>,
): Promise<Task> {
  const res = await json(TASKS, "POST", body, headers);
  if (res.status !== 201) {
    throw new Error(`task creation failed: ${res.status} ${await res.text()}`);
  }
  // NOTE: the task alone, as every read answers it: `withoutAccess` belongs to the write
  // (fazer-ai/projects#1126).
  const { withoutAccess: _, ...task } = (await res.json()) as Task & {
    withoutAccess: unknown[];
  };
  return task;
}

export const getTask = (headers: Headers, id: string) =>
  api(`${TASKS}/${id}`, { headers });
export const patchTask = (headers: Headers, id: string, body: unknown) =>
  json(`${TASKS}/${id}`, "PATCH", body, headers);
export const completeTask = (
  headers: Headers,
  id: string,
  body: unknown = {},
) => json(`${TASKS}/${id}/complete`, "POST", body, headers);
export const reopenTask = (headers: Headers, id: string, body: unknown = {}) =>
  json(`${TASKS}/${id}/reopen`, "POST", body, headers);
export const moveTask = (headers: Headers, id: string, projectId: string) =>
  json(`${TASKS}/${id}/move`, "POST", { projectId }, headers);
export const reorderTasks = (headers: Headers, body: unknown) =>
  json(`${TASKS}/reorder`, "POST", body, headers);
export const deleteTask = (headers: Headers, id: string) =>
  api(`${TASKS}/${id}`, { method: "DELETE", headers });
export const listProjectTasks = (
  headers: Headers,
  projectId: string,
  query = "",
) => api(`/api/v1/projects/${projectId}/tasks${query}`, { headers });

export async function readTask(headers: Headers, id: string): Promise<Task> {
  const res = await getTask(headers, id);
  if (res.status !== 200) {
    throw new Error(`task read failed: ${res.status} ${await res.text()}`);
  }
  // NOTE: who follows it comes with this read alone (fazer-ai/projects#736), so it is left out for a
  // test to compare the task with a write's answer or a list's row.
  const { followers: _, ...task } = (await res.json()) as Task & {
    followers: unknown[];
  };
  return task;
}

export async function okJson<T>(res: Response, status = 200): Promise<T> {
  const body = await res.text();
  if (res.status !== status) {
    throw new Error(`expected ${status}, got ${res.status}: ${body}`);
  }
  return JSON.parse(body) as T;
}

export async function listStatuses(headers: Headers): Promise<Status[]> {
  return (
    await okJson<{ data: Status[] }>(await api("/api/v1/statuses", { headers }))
  ).data;
}

export async function statusNamed(
  headers: Headers,
  name: string,
): Promise<Status> {
  const status = (await listStatuses(headers)).find((s) => s.name === name);
  if (!status) throw new Error(`no status named ${name}`);
  return status;
}

export async function createLabel(
  headers: Headers,
  body: Record<string, unknown>,
): Promise<Label> {
  return okJson<Label>(
    await json("/api/v1/labels", "POST", body, headers),
    201,
  );
}

export async function createProject(
  headers: Headers,
  body: Record<string, unknown>,
): Promise<{ id: string; title: string }> {
  return okJson(await json("/api/v1/projects", "POST", body, headers), 201);
}

export async function inboxOf(headers: Headers): Promise<string> {
  const res = await api("/api/v1/projects/tree", { headers });
  const tree = (
    await okJson<{ data: Array<{ id: string; kind: string }> }>(res)
  ).data;
  const inbox = tree.find((p) => p.kind === "PERSONAL");
  if (!inbox) throw new Error("no Inbox in the tree");
  return inbox.id;
}

export async function taskActivities(taskId: string, action?: string) {
  return prisma.activity.findMany({
    where: {
      entityType: "TASK",
      entityId: BigInt(taskId),
      ...(action ? { action } : {}),
    },
    orderBy: { id: "asc" },
  });
}

// NOTE: An agent of the person whose session `asOwner` is (fazer-ai/projects#80), created and
// credentialed by its owner through the owner's routes. It sees exactly what the owner sees, and
// what it writes is authored by the agent.
export async function agentWithKey(asOwner: Headers, handle: string) {
  const created = await json(
    "/api/v1/agents",
    "POST",
    { handle, name: handle },
    asOwner,
  );
  expect(created.status).toBe(201);
  const agent = (await created.json()) as { id: string };
  const minted = await json(
    `/api/v1/agents/${agent.id}/api-keys`,
    "POST",
    { name: "agent-key", scopes: ["read", "write"] },
    asOwner,
  );
  expect(minted.status).toBe(201);
  const { token } = (await minted.json()) as { token: string };
  return {
    id: agent.id,
    headers: { Authorization: `Bearer ${token}` } as Headers,
  };
}

// NOTE: A key of an ADMIN's default agent that holds `admin`, which always carries an expiry (7 days
// at most).
export async function adminKeyOf(asAdmin: Headers): Promise<Headers> {
  const { token } = await createKeyByCookie(asAdmin.Cookie as string, {
    name: "com-admin",
    scopes: ["read", "write", "admin"],
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  });
  return withBearer(token);
}

// NOTE: A chain of `depth` projects, each the parent of the next, written in ONE statement: the ids
// are drawn from the sequence in order and each row's parent is the one before it. The depth tests
// used to insert them one round trip at a time (1,000 and more), which alone took most of their 30s
// on a loaded machine (fazer-ai/projects#96). Returns the ids from the root down.
export async function createProjectChain(
  ownerId: bigint,
  depth: number,
  titlePrefix: string,
): Promise<bigint[]> {
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    WITH ids AS (
      SELECT nextval(pg_get_serial_sequence('projects', 'id')) AS id, g
      FROM generate_series(0, ${depth - 1}::int) AS g
      ORDER BY g
    )
    INSERT INTO projects (id, org_id, workflow_id, kind, owner_id, parent_id, title, sort_order, updated_at)
    SELECT id, 1, (SELECT w.id FROM task_workflows w WHERE w.org_id = 1 AND w.is_default),
           'STANDARD'::"ProjectKind", ${ownerId}, lag(id) OVER (ORDER BY g),
           ${titlePrefix} || g::text, (g + 1) * 1024, now()
    FROM ids
    RETURNING id
  `;
  return rows.map((row) => row.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
