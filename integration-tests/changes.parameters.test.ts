import { afterEach, expect, test } from "bun:test";
import pg from "pg";
import { listChanges } from "@/api/features/core/activity/activity.service";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { createHuman } from "./helpers/principals";

// NOTE: fazer-ai/projects#22. What one `/changes` read sends to PostgreSQL must not grow with how
// much of the history the reader cannot see: every statement the Prisma adapter sends goes through
// pg's `Client.query`, which this wraps to count each statement's parameters. With thousands of
// hidden tasks, the previous design (a module asked about a batch of candidate ids) bound one
// parameter per candidate, 2,006 in one statement; the feed now decides visibility in SQL and binds
// only the reader's ids, the cursor, the cutoff and the page size.
const HIDDEN_TASKS = 2500;

const original = pg.Client.prototype.query;
afterEach(() => {
  pg.Client.prototype.query = original;
});

function countParameters(): number[] {
  const counts: number[] = [];
  const query = original as (this: unknown, ...args: unknown[]) => unknown;
  (pg.Client.prototype as unknown as { query: typeof query }).query = function (
    this: unknown,
    ...args: unknown[]
  ) {
    const first = args[0] as { values?: unknown[] } | string | undefined;
    const values = Array.isArray(args[1])
      ? args[1]
      : typeof first === "object"
        ? (first?.values ?? [])
        : [];
    counts.push(values.length);
    return query.apply(this, args);
  };
  return counts;
}

describeIntegration("the parameters one /changes read sends", () => {
  test("do not grow with the thousands of tasks the reader cannot see", async () => {
    const owner = await createHuman({
      email: "dono@x.example",
      handle: "dono",
    });
    const reader = await createHuman({
      email: "leitor@x.example",
      handle: "leitor",
    });
    const secret = await prisma.project.create({
      data: {
        orgId: 1n,
        workflowId: await defaultWorkflowId(1n, prisma),
        title: "Segredo",
        isPrivate: true,
        ownerId: owner.id,
      },
    });
    const status = await prisma.taskStatus.findFirstOrThrow({
      orderBy: { id: "asc" },
    });
    await prisma.$executeRaw`
      INSERT INTO tasks (org_id, project_id, status_id, title, timezone, created_by_id, created_via, updated_at)
      SELECT 1, ${secret.id}, ${status.id}, 'Oculta ' || g, 'America/Sao_Paulo', ${owner.id}, 'WEB', now()
      FROM generate_series(1, ${HIDDEN_TASKS}) g`;
    await prisma.$executeRaw`
      INSERT INTO activities (org_id, entity_type, entity_id, actor_id, actor_via, action)
      SELECT 1, 'TASK', t.id, ${owner.id}, 'WEB', 'task.created'
      FROM tasks t WHERE t.project_id = ${secret.id} ORDER BY t.id`;
    await ageChanges();

    const counts = countParameters();
    const page = await listChanges({
      since: 0n,
      limit: 100,
      viewer: {
        user: reader,
        via: "API_KEY",
        scopes: ["read"],
        keyId: null,
      } as never,
    });
    pg.Client.prototype.query = original;

    expect(page.data.filter((row) => row.entityType === "TASK")).toEqual([]);
    expect(counts.length).toBeGreaterThan(0);
    // NOTE: a few dozen at most: the page size bounds the hydration, and nothing else is per row.
    expect(Math.max(...counts)).toBeLessThan(100);
  });
});
