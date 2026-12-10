// NOTE: Codex r1 on fazer-ai/projects#373. Run as its own process with DATABASE_POOL_MAX=1
// (`integration-tests/feed.hidden-project-ids.test.ts`): one task's history read for one reader.
// `listTaskActivity` holds a transaction, so a lookup made outside it waits for the one connection
// that transaction holds. Prints the `task.moved` rows' `before.projectId`, as JSON, and exits 0
// only if the read went through.
import { listTaskActivity } from "@/api/features/tasks/tasks/tasks.activity";
import prisma from "@/api/lib/prisma";

const userId = BigInt(process.env.READER_ID as string);
const page = await listTaskActivity(
  { userId, visibleAs: userId, isAdmin: false, orgId: 1n },
  BigInt(process.env.TASK_ID as string),
  { limit: 50, offset: 0 },
);
const moved = (page?.data ?? [])
  .filter((row) => row.action === "task.moved")
  .map((row) => (row.before as { projectId?: unknown } | null)?.projectId);
console.log(JSON.stringify({ moved }));
await prisma.$disconnect();
process.exit(0);
