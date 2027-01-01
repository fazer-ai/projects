#!/usr/bin/env bun
// Operate the job queue from a shell (docs/jobs.md):
//
//   bun jobs list [--status PENDING|CLAIMED|DONE|FAILED|DEAD] [--kind <kind>] [--limit <n>]
//   bun jobs retry <id>
//   bun jobs tick
//
// `tick` is one round of the runtime (reaper, claim, handlers) with no timer, against DATABASE_URL:
// useful where JOBS_ENABLED=false, in a test, or to drain the queue by hand. Like the runtime, it
// only claims the kinds it has handlers for, and names the due jobs it left for another replica. Unlike `bun set-admin`
// and `bun mint-agent-key`, this imports the application on purpose: `tick` runs the app's own
// handlers, so it runs where the app runs (inside its container, with its environment).
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  JOB_STATUSES,
  JobNotFoundError,
  JobNotRetryableError,
  type JobRow,
  type JobStatus,
  listJobs,
  retryJob,
  unhandledDueKinds,
} from "@/api/features/core/jobs/jobs.service";
import { registerAppJobs } from "@/api/jobs";
import {
  closeErrorReporting,
  initErrorReporting,
} from "@/api/lib/error-reporting";
import prisma from "@/api/lib/prisma";
import { parseId } from "@/shared/ids";
import { DEFAULT_ORGANIZATION_ID } from "@/shared/organizations";

const USAGE =
  "Usage: bun jobs list [--status <status>] [--kind <kind>] [--limit <n>] | retry <id> | tick";

class UsageError extends Error {}

function parseFlags(argv: string[]): {
  positional: string[];
  flags: Record<string, string>;
} {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [key, inline] = arg.slice(2).split("=", 2);
    const value = inline ?? argv[++i];
    if (!key || value === undefined) {
      throw new UsageError(`Missing value for ${arg}.`);
    }
    flags[key] = value;
  }
  return { positional, flags };
}

function describe(job: JobRow): string {
  return [
    job.id.toString(),
    job.status,
    job.kind,
    job.dedupeKey,
    job.runAt.toISOString(),
    `${job.attempts}/${job.maxAttempts}`,
    job.lastError ?? "",
  ].join("\t");
}

async function list(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv);
  const status = flags.status?.toUpperCase();
  if (status && !(JOB_STATUSES as readonly string[]).includes(status)) {
    throw new UsageError(
      `Unknown status "${flags.status}". Known: ${JOB_STATUSES.join(", ")}.`,
    );
  }
  const limit = flags.limit === undefined ? 50 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new UsageError("--limit must be a whole number from 1 to 200.");
  }
  const page = await listJobs({
    status: status as JobStatus | undefined,
    kind: flags.kind,
    limit,
  });
  console.log(
    [
      "id",
      "status",
      "kind",
      "dedupeKey",
      "runAt",
      "attempts",
      "lastError",
    ].join("\t"),
  );
  for (const job of page.data) console.log(describe(job));
  console.log(`${page.data.length} of ${page.total} job(s)`);
  return 0;
}

async function retry(argv: string[]): Promise<number> {
  const { positional } = parseFlags(argv);
  const raw = positional[0];
  if (!raw) throw new UsageError("Missing <id>.");
  const id = parseId(raw);
  if (id === null) {
    console.error(`Job ${raw} not found.`);
    return 1;
  }
  try {
    // NOTE: No principal behind a shell: the activity records the retry as the system's, in
    // organization 1, the one a shell on the instance acts in until operators get their own path.
    const job = await retryJob(id, {
      id: null,
      via: "SYSTEM",
      orgId: DEFAULT_ORGANIZATION_ID,
    });
    console.log(`Job ${job.id} is PENDING again, due now.`);
    console.log(describe(job));
    return 0;
  } catch (error) {
    if (
      error instanceof JobNotFoundError ||
      error instanceof JobNotRetryableError
    ) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

async function tick(): Promise<number> {
  // NOTE: a process of its own: the jobs it gives up on are reported here, not by the server.
  await initErrorReporting();
  registerAppJobs();
  const s = await runTickOnce({ awaitRenewing: true });
  console.log(
    `ran ${s.ran} job(s) (done ${s.done}, rescheduled ${s.rescheduled}, retrying ${s.retrying}, dead ${s.dead}, rearmed ${s.rearmed}, superseded ${s.superseded}); reaped ${s.reaped}; abandoned ${s.abandoned}`,
  );
  // NOTE: The claim only takes the kinds this process has handlers for, so a due job of any other
  // kind is left PENDING for a replica that knows it. Said out loud, or a kind nobody can run
  // would sit in the queue with nothing pointing at it.
  const left = await unhandledDueKinds();
  if (left.length > 0) {
    console.log(
      `left ${left.reduce((sum, k) => sum + k.count, 0)} due job(s) of kinds this process has no handler for: ${left.map((k) => `${k.kind} (${k.count})`).join(", ")}`,
    );
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "list") return await list(rest);
    if (command === "retry") return await retry(rest);
    if (command === "tick") return await tick();
    throw new UsageError(command ? `Unknown command "${command}".` : "");
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (error.message) console.error(error.message);
    console.error(USAGE);
    return 1;
  }
}

let code = 1;
try {
  code = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
} finally {
  await closeErrorReporting();
  await prisma.$disconnect();
}
// NOTE: Explicit, because the logger's transport keeps a worker thread alive after the work is done.
process.exit(code);
