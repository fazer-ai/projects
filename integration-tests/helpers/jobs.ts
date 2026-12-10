import { afterAll, beforeEach } from "bun:test";
import type { JobStatus } from "@/api/features/core/jobs/jobs.service";
import { dbUp, prisma } from "@/tests/utils/integration-db";

// NOTE: `jobs` has no foreign key to `users`, so the reset that isolates every integration test
// (`resetUsers`) does not reach it. Every jobs file registers this on top of `describeIntegration`.
export async function truncateJobs(): Promise<void> {
  await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
}

export function cleanJobsBetweenTests(): void {
  if (!dbUp) return;
  beforeEach(truncateJobs);
  afterAll(truncateJobs);
}

// NOTE: Rows in any state, written straight to the table. The service only ever produces the states
// its own transitions reach, and several tests need to start from one it would take a whole run to
// get to (a claim older than the TTL, a job already DEAD).
export async function seedJob(data: {
  kind: string;
  dedupeKey: string;
  runAt: Date;
  payload?: Record<string, unknown>;
  status?: JobStatus;
  attempts?: number;
  maxAttempts?: number;
  claimedAt?: Date | null;
  claimSeq?: number;
  lastError?: string | null;
}) {
  return prisma.job.create({
    data: {
      kind: data.kind,
      dedupeKey: data.dedupeKey,
      runAt: data.runAt,
      payload: (data.payload ?? {}) as never,
      status: data.status ?? "PENDING",
      attempts: data.attempts ?? 0,
      maxAttempts: data.maxAttempts ?? 5,
      claimedAt: data.claimedAt ?? null,
      claimSeq: data.claimSeq ?? 0,
      lastError: data.lastError ?? null,
    },
  });
}

export async function jobRow(kind: string, dedupeKey: string) {
  return prisma.job.findUnique({
    where: { kind_dedupeKey: { kind, dedupeKey } },
  });
}

// NOTE: A handler that counts its executions per job id, so "nothing ran twice" is a count and not
// an inference from the final status.
export function countingHandler() {
  const runs = new Map<string, number>();
  return {
    runs,
    total: () => [...runs.values()].reduce((a, b) => a + b, 0),
    handler: (job: { id: bigint }) => {
      const key = job.id.toString();
      runs.set(key, (runs.get(key) ?? 0) + 1);
      return { result: "done" as const };
    },
  };
}

export const at = (iso: string) => new Date(iso);
export const plusMs = (date: Date, ms: number) => new Date(date.getTime() + ms);
