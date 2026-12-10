// NOTE: fazer-ai/projects#260, Codex r3 on #262. Run as its own process with DATABASE_POOL_MAX=1
// (`integration-tests/reviews.pool.test.ts`): one pass of the planner with every planner the app
// registers, then one pass of the dispatcher. With a single connection, anything that opens a
// transaction from inside another one waits for a connection that is never free. Prints what the
// planner planned, as JSON, and exits 0 only if both passes went through.
import { runPlanner } from "@/api/features/core/jobs/jobs.service";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { registerAppJobs } from "@/api/jobs";
import prisma from "@/api/lib/prisma";

registerAppJobs();
const planned = await runPlanner();
const dispatched = await dispatchPending(new Date());
const jobs = await prisma.job.count();
console.log(JSON.stringify({ planned, dispatched, jobs }));
await prisma.$disconnect();
process.exit(0);
