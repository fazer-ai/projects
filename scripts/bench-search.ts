#!/usr/bin/env bun
// Seeds the integration test database with a realistic task set (5,000 tasks in 40 projects by
// default), runs the searches the app actually makes (the three views, the counters, full text,
// a project with its children, date ranges) through the same service functions the routes call,
// and fails with exit code 1 when the p95 of those searches passes the budget (200 ms). It measures
// for real: `--max-p95-ms=1` fails. The database is emptied before seeding and after measuring, so
// it must be the `_test` one, and nothing else may be using it (the integration suite truncates it
// too).
//
//   bun scripts/bench-search.ts [--tasks=5000] [--projects=40] [--searches=50] [--max-p95-ms=200]
import { testDatabaseName } from "@/tests/utils/test-database-url";
import { TEST_ROLES, urlAsRole } from "@/tests/utils/test-roles";

function option(name: string, fallback: number): number {
  const raw = process.argv
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`bench-search: --${name} must be a positive number`);
    process.exit(2);
  }
  return value;
}

const TASKS = option("tasks", 5000);
const PROJECTS = option("projects", 40);
const SEARCHES = option("searches", 50);
const MAX_P95_MS = option("max-p95-ms", 200);
const WARMUP = 5;

const url = process.env.TEST_DATABASE_URL?.trim();
if (!url) {
  console.error("bench-search: TEST_DATABASE_URL is not set");
  process.exit(2);
}
try {
  testDatabaseName(url);
} catch (error) {
  console.error(`bench-search: ${(error as Error).message}`);
  process.exit(2);
}
// NOTE: Before anything reads the config: the app's Prisma client connects to DATABASE_URL, and it
// must be the test database here, never the developer's. As the suite does (tests/setup.ts), the
// searches run as the app role, which row-level security binds, in organization 1, and the seeding
// and the emptying go through the owner (fazer-ai/projects#648): a benchmark as the superuser would
// measure searches no policy ever reads.
process.env.DATABASE_URL = urlAsRole(url, TEST_ROLES.app);
process.env.MIGRATION_DATABASE_URL = urlAsRole(url, TEST_ROLES.owner);
process.env.LOG_LEVEL ??= "warn";

const { default: prisma } = await import("@/api/lib/system-prisma");
const { runInOrganization } = await import("@/api/lib/org-context");
const views = await import("@/api/features/tasks/views/views.service");
const { calendarDateIn } = await import("@/shared/dates");
const { defaultWorkflowId } = await import(
  "@/api/features/tasks/statuses/statuses.service"
);
type FilterContext =
  import("@/api/features/tasks/tasks/tasks.filter").FilterContext;
type FilterNode = import("@/shared/filter-dsl").FilterNode;

// NOTE: A seeded PRNG, so two runs seed the same data and measure the same searches.
let seed = 0x5eed;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(list: readonly T[]): T =>
  list[Math.floor(random() * list.length)] as T;

const WORDS = [
  "relatório",
  "cliente",
  "proposta",
  "reunião",
  "contrato",
  "revisar",
  "enviar",
  "financeiro",
  "deploy",
  "migração",
  "orçamento",
  "fatura",
  "agenda",
  "campanha",
  "suporte",
] as const;
const sentence = (n: number) =>
  Array.from({ length: n }, () => pick(WORDS)).join(" ");

async function empty(): Promise<void> {
  await prisma.$executeRaw`TRUNCATE TABLE "users" RESTART IDENTITY CASCADE`;
  await prisma.$executeRaw`DELETE FROM "labels"`;
}

async function seedData(now: Temporal.Instant) {
  await empty();
  const timezone = "America/Sao_Paulo";
  const people = [];
  for (const handle of ["bench", "ana", "lucas", "bia"]) {
    people.push(
      await prisma.user.create({
        data: {
          handle,
          email: `${handle}@example.com`,
          timezone,
          passwordHash: "bench-no-login",
        },
        select: { id: true },
      }),
    );
  }
  const me = people[0]?.id as bigint;
  const others = people.slice(1).map((person) => person.id);
  const statuses = await prisma.taskStatus.findMany({
    select: { id: true, category: true },
  });
  const byCategory = (category: string) =>
    statuses.filter((status) => status.category === category);
  const open = [
    ...byCategory("TODO"),
    ...byCategory("IN_PROGRESS"),
    ...byCategory("BACKLOG"),
  ];
  const done = byCategory("DONE")[0];
  const canceled = byCategory("CANCELED")[0];
  if (!done || !canceled || open.length === 0) {
    throw new Error(
      "the seeded statuses are missing; run bun run db:test:setup",
    );
  }
  const labels: Array<{ id: bigint }> = [];
  for (let i = 0; i < 10; i++) {
    labels.push(
      await prisma.label.create({
        data: { orgId: 1n, title: `label-${i}` },
        select: { id: true },
      }),
    );
  }
  // NOTE: A tree of roots with children, and a few private projects of someone else, which the
  // searching person must never see.
  const projects: Array<{ id: bigint; parentId: bigint | null }> = [];
  const roots = Math.max(1, Math.round(PROJECTS / 5));
  for (let i = 0; i < PROJECTS; i++) {
    const parent = i < roots ? null : (projects[i % roots]?.id ?? null);
    const isPrivate = i >= PROJECTS - Math.min(4, Math.floor(PROJECTS / 10));
    const project = await prisma.project.create({
      data: {
        orgId: 1n,
        workflowId: await defaultWorkflowId(1n, prisma),
        title: `Projeto ${i}`,
        parentId: parent,
        isPrivate,
        ownerId: isPrivate ? (others[0] as bigint) : me,
        sortOrder: (i + 1) * 1024,
      },
      select: { id: true, parentId: true },
    });
    projects.push(project);
  }
  const dayMs = 86_400_000;
  const nowMs = now.epochMilliseconds;
  const rows = Array.from({ length: TASKS }, (_, i) => {
    const roll = random();
    const status = roll < 0.2 ? done : roll < 0.28 ? canceled : pick(open);
    const due =
      random() < 0.6 ? new Date(nowMs + (random() * 120 - 60) * dayMs) : null;
    const start =
      random() < 0.3 ? new Date(nowMs + (random() * 60 - 30) * dayMs) : null;
    const description = sentence(8 + Math.floor(random() * 20));
    return {
      orgId: 1n,
      projectId: pick(projects).id,
      statusId: status.id,
      title: `Tarefa ${i}: ${sentence(3)}`,
      description,
      descriptionText: description,
      priority: Math.floor(random() * 6),
      dueAt: due,
      startAt: start,
      timezone,
      doneAt: status === done ? new Date(nowMs - random() * 30 * dayMs) : null,
      doneById: status === done ? me : null,
      sortOrder: (i + 1) * 1024,
      createdById: random() < 0.7 ? me : pick(others),
      createdVia: "WEB" as const,
    };
  });
  const ids: bigint[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const created = await prisma.task.createManyAndReturn({
      data: rows.slice(i, i + 500),
      select: { id: true },
    });
    ids.push(...created.map((row) => row.id));
  }
  const assignees = ids.flatMap((taskId) => {
    const roll = random();
    if (roll < 0.15) return [];
    return [{ orgId: 1n, taskId, userId: roll < 0.6 ? me : pick(others) }];
  });
  const taskLabels = ids
    .filter(() => random() < 0.3)
    .map((taskId) => ({ orgId: 1n, taskId, labelId: pick(labels).id }));
  for (let i = 0; i < assignees.length; i += 2000) {
    await prisma.taskAssignee.createMany({
      data: assignees.slice(i, i + 2000),
    });
  }
  for (let i = 0; i < taskLabels.length; i += 2000) {
    await prisma.taskLabel.createMany({ data: taskLabels.slice(i, i + 2000) });
  }
  await prisma.$executeRaw`ANALYZE`;
  return { me, root: projects[0]?.id as bigint };
}

const now = Temporal.Now.instant();
const started = performance.now();
const { me, root } = await seedData(now);
console.log(
  `bench-search: seeded ${TASKS} tasks in ${PROJECTS} projects in ${Math.round(performance.now() - started)} ms`,
);

const ctx: FilterContext = {
  viewer: { userId: me, visibleAs: me, isAdmin: false, orgId: 1n },
  timeZone: "America/Sao_Paulo",
  now,
};
const page = { limit: 50, offset: 0 };
const search = (
  filter: FilterNode,
  sort?: Parameters<typeof views.searchTasks>[1]["sort"],
) => views.searchTasks(ctx, { filter, sort, ...page });

const KINDS: Array<[string, () => Promise<unknown>]> = [
  ["views/today", () => views.todayView(ctx)],
  ["views/upcoming", () => views.upcomingView(ctx, 7)],
  ["views/counts", () => views.countsView(ctx)],
  ["text", () => search({ field: "text", op: "contains", value: "relatório" })],
  [
    "text, two words",
    () => search({ field: "text", op: "contains", value: "cliente propo" }),
  ],
  [
    "project with children",
    () =>
      search({
        field: "project",
        op: "eq",
        value: root.toString(),
        includeChildren: true,
      }),
  ],
  [
    "dueAt this week",
    () =>
      search({
        field: "dueAt",
        op: "between",
        value: ["startOfWeek", "endOfWeek"],
      }),
  ],
  [
    "dueAt this month, by date",
    () =>
      search(
        {
          and: [
            { field: "done", op: "eq", value: false },
            {
              field: "dueAt",
              op: "between",
              value: ["startOfMonth", "endOfMonth"],
            },
          ],
        },
        [{ field: "dueAt", dir: "asc" }],
      ),
  ],
  [
    "mine, high priority",
    () =>
      search(
        {
          and: [
            { field: "assignee", op: "eq", value: "me" },
            { field: "priority", op: "gte", value: 3 },
          ],
        },
        [{ field: "priority", dir: "desc" }],
      ),
  ],
];

const inOrg1 = <T>(fn: () => Promise<T>) => runInOrganization(1n, me, fn);
// NOTE: the searches must see the seeded tasks, or the benchmark times queries that return nothing
// (a context the policies read as no organization does exactly that).
const mine = await inOrg1(() => views.countsView(ctx));
if (mine.mine === 0) {
  console.error("bench-search: the searches see none of the seeded tasks");
  process.exit(2);
}
for (let i = 0; i < WARMUP; i++)
  await inOrg1(async () => (KINDS[i % KINDS.length]?.[1] ?? (() => null))());

const timings: Array<{ kind: string; ms: number }> = [];
for (let i = 0; i < SEARCHES; i++) {
  const [kind, run] = KINDS[i % KINDS.length] as [
    string,
    () => Promise<unknown>,
  ];
  const t0 = performance.now();
  await inOrg1(run);
  timings.push({ kind, ms: performance.now() - t0 });
}

// NOTE: Nearest-rank percentile: the smallest value at least `p` of the sample is under.
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
}

const fmt = (ms: number) => `${ms.toFixed(1)} ms`;
for (const [kind] of KINDS) {
  const own = timings.filter((row) => row.kind === kind).map((row) => row.ms);
  if (own.length === 0) continue;
  console.log(
    `  ${kind.padEnd(28)} n=${String(own.length).padStart(3)}  p50 ${fmt(percentile(own, 0.5)).padStart(9)}  p95 ${fmt(percentile(own, 0.95)).padStart(9)}  max ${fmt(Math.max(...own)).padStart(9)}`,
  );
}
const all = timings.map((row) => row.ms);
const p95 = percentile(all, 0.95);
console.log(
  `bench-search: ${all.length} searches, p50 ${fmt(percentile(all, 0.5))}, p95 ${fmt(p95)}, max ${fmt(Math.max(...all))} (budget ${fmt(MAX_P95_MS)}, ${calendarDateIn(new Date(now.epochMilliseconds), ctx.timeZone)})`,
);

await empty();
await prisma.$disconnect();

if (p95 > MAX_P95_MS) {
  console.error(
    `bench-search: FAIL, p95 ${fmt(p95)} is over ${fmt(MAX_P95_MS)}`,
  );
  process.exit(1);
}
console.log(`bench-search: PASS, p95 ${fmt(p95)} is within ${fmt(MAX_P95_MS)}`);
