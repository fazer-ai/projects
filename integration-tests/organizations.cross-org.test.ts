import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import { isCrossOrganizationRefusal } from "@/api/lib/errors";
import {
  appPrisma,
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import { createHuman } from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: fazer-ai/projects#645, slice S2b (docs/organizations.md, section 3.2). The database refuses a
// row that points into another organization, whatever wrote it: a composite foreign key for a child
// of an org-scoped parent, `assert_entity_org` for the polymorphic tables, `assert_row_org` for the
// references a composite key cannot carry, and a foreign key from every org_id to organizations.
// Each case writes past the application, in SQL, once in the right organization (which stores) and
// once in the other (which the database refuses with 23503, the foreign key's code).

const exec = (sql: string) => prisma.$executeRawUnsafe(sql);

async function refusal(
  sql: string,
  run: (sql: string) => Promise<unknown> = exec,
): Promise<string> {
  try {
    await run(sql);
  } catch (error) {
    const text = String(error);
    // NOTE: fazer-ai/projects#723: every refusal here is one the API answers as a 422, so the
    // recognizer must see each of them, keys and triggers alike.
    if (text.includes("23503") || /foreign key/i.test(text)) {
      return isCrossOrganizationRefusal(error)
        ? "23503"
        : `unrecognized: ${text}`;
    }
    return text;
  }
  return "stored";
}

async function one(sql: string): Promise<bigint> {
  const [row] = await prisma.$queryRawUnsafe<Array<{ id: bigint }>>(sql);
  if (!row) throw new Error(`no row: ${sql}`);
  return row.id;
}

describeIntegration(
  "a reference into another organization is refused by the database",
  () => {
    beforeAll(() => snapshotSeedStatuses());
    beforeEach(() => resetTaskFixtures());
    // NOTE: the cases store rows in organization 1 too (a status among them), which the next file
    // would otherwise photograph as its seed.
    afterEach(async () => {
      await dropOtherOrganizations();
      await resetTaskFixtures();
    });

    async function world() {
      const other = await openOrganization();
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const u = ana.id;
      const status1 = (
        await prisma.taskStatus.findFirstOrThrow({
          where: { orgId: 1n },
          select: { id: true },
        })
      ).id;
      const statusOf = (org: number) => (org === 1 ? status1 : other.status);
      const workflow1 = await defaultWorkflowId(1n, prisma);
      const workflowOf = (org: number) =>
        String(org === 1 ? workflow1 : other.workflowId);
      const project = async (org: number, title: string) =>
        one(
          `INSERT INTO projects (org_id, title, owner_id, sort_order, workflow_id, updated_at) VALUES (${org}, '${title}', ${u}, 1024, ${workflowOf(org)}, now()) RETURNING id`,
        );
      const task = async (org: number, projectId: bigint) =>
        one(
          `INSERT INTO tasks (org_id, project_id, status_id, title, timezone, created_by_id, created_via, sort_order, updated_at) VALUES (${org}, ${projectId}, ${statusOf(org)}, 't', 'America/Sao_Paulo', ${u}, 'WEB', 1024, now()) RETURNING id`,
        );
      const p1 = await project(1, "um");
      const p2 = await project(2, "dois");
      const p3 = await project(1, "tres");
      const t1 = await task(1, p1);
      const t2 = await task(2, p2);
      const l1 = await one(
        `INSERT INTO labels (org_id, title, updated_at) VALUES (1, 'l1', now()) RETURNING id`,
      );
      const c1 = await one(
        `INSERT INTO comments (org_id, entity_type, entity_id, author_id, author_via, body, updated_at) VALUES (1, 'TASK', ${t1}, ${u}, 'WEB', 'c', now()) RETURNING id`,
      );
      const r1 = await one(
        `INSERT INTO task_recurrences (org_id, task_id, rrule, dtstart, timezone, updated_at) VALUES (1, ${t1}, 'FREQ=DAILY', '2030-01-01', 'America/Sao_Paulo', now()) RETURNING id`,
      );
      const k1 = await one(
        `INSERT INTO task_completions (org_id, task_id, occurrence_due_at, completed_at, via, previous_dtstart) VALUES (1, ${t1}, now(), now(), 'WEB', '2030-01-01') RETURNING id`,
      );
      const a1 = await one(
        `INSERT INTO attachments (org_id, task_id, uploaded_via, storage_key, file_name, content_type, size, updated_at) VALUES (1, ${t1}, 'WEB', 'k-${crypto.randomUUID()}', 'f.txt', 'text/plain', 1, now()) RETURNING id`,
      );
      return {
        u,
        p1,
        p2,
        p3,
        t1,
        t2,
        l1,
        c1,
        r1,
        k1,
        a1,
        statusOf,
        workflowOf,
      };
    }

    test("a child of an org-scoped parent, by its composite key", async () => {
      const { u, p1, p2, t1, t2, l1, c1, statusOf, workflowOf } = await world();
      const cases: Record<string, (org: number) => string> = {
        "a project's workflow": (org) =>
          `INSERT INTO projects (org_id, title, owner_id, sort_order, workflow_id, updated_at) VALUES (${org}, 'w', ${u}, 4096, ${workflowOf(1)}, now())`,
        "a workflow's status": (org) =>
          `INSERT INTO task_statuses (org_id, workflow_id, name, category, updated_at) VALUES (${org}, ${workflowOf(1)}, 'Nova ${org}', 'TODO', now())`,
        "a task's status": (org) =>
          `INSERT INTO tasks (org_id, project_id, status_id, title, timezone, created_by_id, created_via, sort_order, updated_at) VALUES (${org}, ${org === 1 ? p1 : p2}, ${statusOf(1)}, 's', 'America/Sao_Paulo', ${u}, 'WEB', 4096, now())`,
        "a task in a project": (org) =>
          `INSERT INTO tasks (org_id, project_id, status_id, title, timezone, created_by_id, created_via, sort_order, updated_at) VALUES (${org}, ${p1}, ${statusOf(org)}, 'x', 'America/Sao_Paulo', ${u}, 'WEB', 2048, now())`,
        "a project under a parent": (org) =>
          `INSERT INTO projects (org_id, title, owner_id, parent_id, sort_order, workflow_id, updated_at) VALUES (${org}, 'filho', ${u}, ${p1}, 2048, ${workflowOf(org)}, now())`,
        "a project's member": (org) =>
          `INSERT INTO project_members (org_id, project_id, user_id) VALUES (${org}, ${p1}, ${u})`,
        "a task's label": (org) =>
          `INSERT INTO task_labels (org_id, task_id, label_id) VALUES (${org}, ${org === 1 ? t1 : t2}, ${l1})`,
        "a task's assignee": (org) =>
          `INSERT INTO task_assignees (org_id, task_id, user_id) VALUES (${org}, ${t1}, ${u})`,
        "a reminder": (org) =>
          `INSERT INTO reminders (org_id, task_id, user_id, kind, relative_to, relative_seconds, created_by_id) VALUES (${org}, ${t1}, ${u}, 'RELATIVE', 'DUE', -60, ${u})`,
        "a review request": (org) =>
          `INSERT INTO task_waits (org_id, task_id, requested_by_id, requested_via, approver_id) VALUES (${org}, ${t1}, ${u}, 'WEB', ${u})`,
        "a reply to a comment": (org) =>
          `INSERT INTO comments (org_id, entity_type, entity_id, author_id, author_via, body, parent_id, updated_at) VALUES (${org}, 'TASK', ${t1}, ${u}, 'WEB', 'r', ${c1}, now())`,
        "a reaction": (org) =>
          `INSERT INTO comment_reactions (org_id, comment_id, user_id, emoji) VALUES (${org}, ${c1}, ${u}, '👍')`,
      };
      const outcome: Record<string, [string, string]> = {};
      for (const [name, sql] of Object.entries(cases)) {
        // NOTE: the other organization first, so a refused row cannot be mistaken for a duplicate.
        const other = await refusal(sql(2));
        outcome[name] = [await refusal(sql(1)), other];
      }
      expect(outcome).toEqual(
        Object.fromEntries(
          Object.keys(cases).map((name) => [name, ["stored", "23503"]]),
        ),
      );
    });

    test("a polymorphic row, by assert_entity_org", async () => {
      const { u, p1, t1, t2 } = await world();
      const cases: Record<string, (org: number) => string> = {
        "a comment on a task": (org) =>
          `INSERT INTO comments (org_id, entity_type, entity_id, author_id, author_via, body, updated_at) VALUES (${org}, 'TASK', ${t1}, ${u}, 'WEB', 'c', now())`,
        "a link's far end": (org) =>
          `INSERT INTO entity_links (org_id, from_type, from_id, to_type, to_id, kind, created_by_id) VALUES (${org}, 'TASK', ${org === 1 ? t1 : t2}, 'TASK', ${org === 1 ? t2 : t1}, 'RELATED', ${u})`,
        "a subscription to a project": (org) =>
          `INSERT INTO entity_subscriptions (org_id, entity_type, entity_id, user_id, reasons, updated_at) VALUES (${org}, 'PROJECT', ${p1}, ${u}, ARRAY['MANUAL']::"SubscriptionReason"[], now())`,
        "an activity on a task": (org) =>
          `INSERT INTO activities (org_id, entity_type, entity_id, actor_via, action) VALUES (${org}, 'TASK', ${t1}, 'WEB', 'task.updated')`,
        "a notification about a task": (org) =>
          `INSERT INTO notifications (org_id, user_id, channel, kind, dedupe_key, entity_type, entity_id) VALUES (${org}, ${u}, 'WEB', 'comment', 'n-${org}', 'TASK', ${t1})`,
      };
      const outcome: Record<string, [string, string]> = {};
      for (const [name, sql] of Object.entries(cases)) {
        // NOTE: the other organization first, so a refused row cannot be mistaken for a duplicate.
        const other = await refusal(sql(2));
        outcome[name] = [await refusal(sql(1)), other];
      }
      // NOTE: a link between a task of 1 and a task of 2 is refused from either organization.
      expect(outcome).toEqual({
        "a comment on a task": ["stored", "23503"],
        "a link's far end": ["23503", "23503"],
        "a subscription to a project": ["stored", "23503"],
        "an activity on a task": ["stored", "23503"],
        "a notification about a task": ["stored", "23503"],
      });
      // NOTE: a person is no organization's, and an identity activity names none.
      expect(
        await refusal(
          `INSERT INTO activities (org_id, entity_type, entity_id, actor_via, action) VALUES (2, 'USER', ${u}, 'WEB', 'api_key.created')`,
        ),
      ).toBe("stored");
    });

    test("a reference a composite key cannot carry, by assert_row_org", async () => {
      const { u, p1, p2, p3, t1, t2, r1, k1, a1 } = await world();
      const i1 = crypto.randomUUID();
      await exec(
        `INSERT INTO profile_photos (id, org_id, project_id, storage) VALUES ('${i1}', 1, ${p1}, 'BUCKET')`,
      );
      const cases: Record<string, (org: number) => string> = {
        "a project merged into another": (org) =>
          `UPDATE projects SET merged_into_id = ${p1} WHERE id = ${org === 1 ? p3 : p2}`,
        "a completion of a recurrence": (org) =>
          `INSERT INTO task_completions (org_id, task_id, occurrence_due_at, completed_at, via, previous_dtstart, recurrence_id) VALUES (${org}, ${org === 1 ? t1 : t2}, now(), now(), 'WEB', '2030-01-02', ${r1})`,
        "a review answered by a completion": (org) =>
          `INSERT INTO task_waits (org_id, task_id, requested_by_id, requested_via, approver_id, completion_id) VALUES (${org}, ${org === 1 ? t1 : t2}, ${u}, 'WEB', ${u}, ${k1})`,
        "a project's icon": (org) =>
          `INSERT INTO profile_photos (id, org_id, project_id, storage) VALUES (gen_random_uuid(), ${org}, ${p1}, 'BUCKET')`,
        "a project's icon, from the project": (org) =>
          `UPDATE projects SET icon_id = '${i1}' WHERE id = ${org === 1 ? p3 : p2}`,
        "an attachment on a task": (org) =>
          `INSERT INTO attachments (org_id, task_id, uploaded_via, storage_key, file_name, content_type, size, updated_at) VALUES (${org}, ${t1}, 'WEB', 'k-${org}-${crypto.randomUUID()}', 'f.txt', 'text/plain', 1, now())`,
        "an attempt of an attachment": (org) =>
          `INSERT INTO attachment_attempts (org_id, attachment_id, key, writable_until) VALUES (${org}, ${a1}, 'a-${org}-${crypto.randomUUID()}', now())`,
      };
      const outcome: Record<string, [string, string]> = {};
      for (const [name, sql] of Object.entries(cases)) {
        // NOTE: the other organization first, so a refused row cannot be mistaken for a duplicate.
        const other = await refusal(sql(2));
        outcome[name] = [await refusal(sql(1)), other];
      }
      expect(outcome).toEqual(
        Object.fromEntries(
          Object.keys(cases).map((name) => [name, ["stored", "23503"]]),
        ),
      );
    });

    // NOTE: fazer-ai/projects#648. Row-level security hides the other organization's rows from the
    // app role, and a trigger that looked them up as the caller would find nothing and let the
    // reference through: the triggers look up as their owner, so the app writing in organization 2
    // is refused the rows of 1 it cannot see.
    test("as the app role in one organization, the triggers still see the other's rows they refuse", async () => {
      const { u, p1, p2, t1, t2, r1, k1, a1 } = await world();
      const asApp = (sql: string) =>
        inOrganization(2n, () => appPrisma.$executeRawUnsafe(sql));
      const cases: Record<string, string> = {
        "a comment on a task": `INSERT INTO comments (org_id, entity_type, entity_id, author_id, author_via, body, updated_at) VALUES (2, 'TASK', ${t1}, ${u}, 'WEB', 'c', now())`,
        "a link's far end": `INSERT INTO entity_links (org_id, from_type, from_id, to_type, to_id, kind, created_by_id) VALUES (2, 'TASK', ${t1}, 'TASK', ${t2}, 'RELATED', ${u})`,
        "a subscription to a project": `INSERT INTO entity_subscriptions (org_id, entity_type, entity_id, user_id, reasons, updated_at) VALUES (2, 'PROJECT', ${p1}, ${u}, ARRAY['MANUAL']::"SubscriptionReason"[], now())`,
        "a project merged into another": `UPDATE projects SET merged_into_id = ${p1} WHERE id = ${p2}`,
        "a completion of a recurrence": `INSERT INTO task_completions (org_id, task_id, occurrence_due_at, completed_at, via, previous_dtstart, recurrence_id) VALUES (2, ${t2}, now(), now(), 'WEB', '2030-01-02', ${r1})`,
        "a review answered by a completion": `INSERT INTO task_waits (org_id, task_id, requested_by_id, requested_via, approver_id, completion_id) VALUES (2, ${t2}, ${u}, 'WEB', ${u}, ${k1})`,
        "an attachment on a task": `INSERT INTO attachments (org_id, task_id, uploaded_via, storage_key, file_name, content_type, size, updated_at) VALUES (2, ${t1}, 'WEB', 'k-2-${crypto.randomUUID()}', 'f.txt', 'text/plain', 1, now())`,
        "an attempt of an attachment": `INSERT INTO attachment_attempts (org_id, attachment_id, key, writable_until) VALUES (2, ${a1}, 'a-2-${crypto.randomUUID()}', now())`,
      };
      const outcome: Record<string, string> = {};
      for (const [name, sql] of Object.entries(cases)) {
        outcome[name] = await refusal(sql, asApp);
      }
      expect(outcome).toEqual(
        Object.fromEntries(Object.keys(cases).map((name) => [name, "23503"])),
      );
      // NOTE: and the app in organization 2 still writes its own rows.
      expect(
        await refusal(
          `INSERT INTO comments (org_id, entity_type, entity_id, author_id, author_via, body, updated_at) VALUES (2, 'TASK', ${t2}, ${u}, 'WEB', 'c', now())`,
          asApp,
        ),
      ).toBe("stored");
    });

    test("an attachment outlives its task, and an organization that does not exist is refused", async () => {
      const { t1, a1 } = await world();
      await exec(`DELETE FROM attachments WHERE id <> ${a1}`);
      await exec(`DELETE FROM task_completions WHERE task_id = ${t1}`);
      await exec(`DELETE FROM task_recurrences WHERE task_id = ${t1}`);
      await exec(`DELETE FROM comments WHERE entity_id = ${t1}`);
      await exec(`DELETE FROM tasks WHERE id = ${t1}`);
      const [left] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM attachments WHERE id = ${a1}`,
      );
      expect(left?.n).toBe(1);
      expect(
        await refusal(
          `INSERT INTO labels (org_id, title, updated_at) VALUES (999, 'x', now())`,
        ),
      ).toBe("23503");
    });
  },
);
