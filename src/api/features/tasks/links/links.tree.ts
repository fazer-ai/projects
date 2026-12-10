import type { TransactionClient } from "@/api/lib/tx";

// NOTE: The SUBTASK_OF tree's shared pieces, with no dependency on the application, so a writer
// outside the service (a CLI) takes the same lock and runs the same walk as `createTaskLink`.

// NOTE: Arbitrary fixed key for the transaction-scoped advisory lock every SUBTASK_OF write takes.
// The cycle check reads the tree and the insert changes it, and the check only holds while nobody
// else changes it: two writes that each pass against the same snapshot (A under B, B under A)
// would both commit and close a cycle. Exported so the test can hold it from outside.
export const TASK_LINK_TREE_LOCK_KEY = 727_502;

// NOTE: Whether `child SUBTASK_OF parent` would close a cycle: it does exactly when `child` is
// already `parent` or one of its ancestors. The walk follows every SUBTASK_OF row, whoever can see
// the tasks and whether or not they are in the trash, or a cycle could be closed through a task
// the caller cannot see (the same rule as the project tree). `UNION` discards ids already seen, so
// the walk terminates on any graph.
export async function closesSubtaskCycle(
  tx: TransactionClient,
  link: { fromId: bigint; toId: bigint },
): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ found: boolean }>>`
    WITH RECURSIVE "ancestors"("id") AS (
      SELECT "to_id" FROM "entity_links"
      WHERE "kind" = 'SUBTASK_OF' AND "from_type" = 'TASK' AND "to_type" = 'TASK' AND "from_id" = ${link.toId}
      UNION
      SELECT l."to_id" FROM "entity_links" l JOIN "ancestors" a ON l."from_id" = a."id"
      WHERE l."kind" = 'SUBTASK_OF' AND l."from_type" = 'TASK' AND l."to_type" = 'TASK'
    )
    SELECT EXISTS (SELECT 1 FROM "ancestors" WHERE "id" = ${link.fromId}) AS "found"
  `;
  return row?.found ?? false;
}
