import { describe, expect, test } from "bun:test";
import { mockQueryRaw, setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();
const {
  backoffMs,
  claimBatch,
  registeredJobKinds,
  JOB_BACKOFF_BASE_MS,
  JOB_ERROR_MAX_LENGTH,
  registerJobHandler,
  jobHandlerFor,
  sanitizeJobError,
} = await import("@/api/features/core/jobs/jobs.service");

describe("backoffMs", () => {
  test("is 30 s x 2^attempts, within 20 % either way", () => {
    expect(JOB_BACKOFF_BASE_MS).toBe(30_000);
    for (const attempts of [1, 2, 3, 4]) {
      const nominal = 30_000 * 2 ** attempts;
      expect(backoffMs(attempts, () => 0)).toBe(Math.round(nominal * 0.8));
      expect(backoffMs(attempts, () => 0.5)).toBe(nominal);
      expect(backoffMs(attempts, () => 0.999999)).toBeLessThanOrEqual(
        nominal * 1.2,
      );
      expect(backoffMs(attempts, () => 0.999999)).toBeGreaterThan(
        nominal * 1.19,
      );
    }
  });

  test("grows with every attempt whatever the jitter draws", () => {
    for (let attempts = 1; attempts < 10; attempts++) {
      expect(backoffMs(attempts + 1, () => 0)).toBeGreaterThan(
        backoffMs(attempts, () => 0.999999),
      );
    }
  });

  test("stops growing at a ceiling instead of overflowing the date", () => {
    const huge = backoffMs(1_000, () => 0.5);
    expect(Number.isFinite(huge)).toBe(true);
    expect(Number.isFinite(new Date(Date.now() + huge).getTime())).toBe(true);
  });
});

describe("sanitizeJobError", () => {
  test("keeps the message of an Error, and says something for a throw with no message", () => {
    expect(sanitizeJobError(new Error("boom"))).toBe("boom");
    expect(sanitizeJobError("plain string")).toBe("plain string");
    expect(sanitizeJobError(new Error(""))).toBe("Error");
    expect(sanitizeJobError(undefined)).toBe("failed");
  });

  test("drops what Postgres refuses in text and bounds the length", () => {
    const cleaned = sanitizeJobError(
      new Error(`a\u0000b\ud800c${"x".repeat(5000)}`),
    );
    expect(cleaned.includes("\u0000")).toBe(false);
    expect(cleaned.startsWith("ab")).toBe(true);
    expect(cleaned.length).toBe(JOB_ERROR_MAX_LENGTH);
    expect(cleaned.isWellFormed()).toBe(true);
  });
});

describe("the handler registry", () => {
  test("registering hands back a restore that puts the previous handler back", () => {
    const original = () => ({ result: "done" as const });
    const replacement = () => ({ result: "done" as const });
    const removeOriginal = registerJobHandler("test.registry", original);
    const restore = registerJobHandler("test.registry", replacement);
    expect(jobHandlerFor("test.registry")).toBe(replacement);
    restore();
    expect(jobHandlerFor("test.registry")).toBe(original);
    removeOriginal();
    expect(jobHandlerFor("test.registry")).toBeUndefined();
  });
});

describe("JOBS_* configuration", () => {
  async function load(env: Record<string, string>) {
    const proc = Bun.spawn(
      [
        "bun",
        "--eval",
        'const { default: c } = await import("./src/config.ts"); console.log(JSON.stringify(c.jobs));',
      ],
      {
        env: { ...process.env, NODE_ENV: "development", ...env },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  test("defaults: on, a 1 s tick, batches of 10, a 5 min claim TTL", async () => {
    const { exitCode, stdout } = await load({
      JOBS_ENABLED: "",
      JOBS_TICK_MS: "",
      JOBS_BATCH: "",
      JOBS_CONCURRENCY: "",
      JOBS_CLAIM_TTL_MS: "",
    });
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      enabled: true,
      tickMs: 1000,
      batch: 10,
      concurrency: 4,
      claimTtlMs: 300_000,
    });
  });

  test("an unrecognised JOBS_ENABLED is refused at boot rather than read as off", async () => {
    const { exitCode, stderr } = await load({ JOBS_ENABLED: "sim" });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('JOBS_ENABLED must be "true" or "false"');
  });

  test("a zero or fractional tick, batch, concurrency or TTL is refused at boot", async () => {
    for (const name of [
      "JOBS_TICK_MS",
      "JOBS_BATCH",
      "JOBS_CONCURRENCY",
      "JOBS_CLAIM_TTL_MS",
    ]) {
      for (const value of ["0", "1.5", "abc"]) {
        const { exitCode, stderr } = await load({ [name]: value });
        expect(`${name}=${value}: exit ${exitCode}`).toBe(
          `${name}=${value}: exit 1`,
        );
        expect(`${name}=${value}: ${stderr.includes(name)}`).toBe(
          `${name}=${value}: true`,
        );
      }
    }
  });
});

// NOTE: fazer-ai/projects#93. The claim is filtered by the kinds the process can run; with none, it
// must not reach the database at all, since `kind = ANY('{}')` is exactly the kind of predicate a
// refactor turns into "no filter".
describe("claimBatch and the registered kinds", () => {
  test("an empty list of kinds returns nothing without querying", async () => {
    mockQueryRaw.mockClear();
    expect(await claimBatch(10, { kinds: [] })).toEqual([]);
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });

  test("with no kinds passed, the claim takes exactly the registered ones, sorted", async () => {
    const before = registeredJobKinds();
    const restoreB = registerJobHandler("test.kind-b", () => ({
      result: "done",
    }));
    const restoreA = registerJobHandler("test.kind-a", () => ({
      result: "done",
    }));
    try {
      const kinds = registeredJobKinds();
      expect(kinds).toEqual(
        [...new Set([...before, "test.kind-a", "test.kind-b"])].sort(),
      );
      mockQueryRaw.mockClear();
      mockQueryRaw.mockImplementationOnce(() => Promise.resolve([]));
      await claimBatch(5);
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      const values = (mockQueryRaw.mock.calls[0] as unknown[]).slice(1);
      expect(values).toContainEqual(kinds);
    } finally {
      restoreA();
      restoreB();
    }
    expect(registeredJobKinds()).toEqual(before);
  });
});
