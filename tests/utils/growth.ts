// NOTE: How a function's cost grows with its input, for the tests that guard against pathological
// complexity (fazer-ai/projects#96). A budget in milliseconds fails on a loaded machine, whatever
// its margin; a ratio does not. `growthRatio` runs `run` at `size` and at `GROWTH_FACTOR * size`
// and divides the two costs: about 32 for linear code, 1,024 for quadratic code and far more for
// anything worse. `LINEAR_GROWTH` accepts an exponent between 0.5 and 1.6, a ratio of 5.7 to 256.
// The factor is 32 and not 8 because at 8 a quadratic pass that is still small at `n` grew only
// 32 to 42 times, straddling a limit of 32. At 32 the worst linear case, micromark's code span
// scanner at an exponent near 1.37, measured up to 118 (idle or under load), and a quadratic pass
// that is still small at `n` well over 400, so the limit of 256 sits about twice away from each.
// The floor catches the opposite failure: a cost that barely grows is a fixed cost that swamps the
// work, which is what a regex whose backtracking JSC cuts off at a fixed step count looks like
// (about 245ms at any size).
//
// Each cost is the CPU time of this thread (`process.threadCpuUsage`), not the wall clock: time
// spent waiting for a core while other processes run is not counted, which is what kept the old
// budgets from holding under load, and neither is the work of the JIT's and the GC's own threads,
// which the whole process's `cpuUsage` counted (measured: a JIT tier-up during the small run made
// it cost more than the large one). A sample repeats the call until it has spent
// `MIN_SAMPLE_MICROS` and divides, because a call that costs a fraction of a millisecond is
// mostly rounding (one run at 0.46ms read as a ratio of 34). It is the best of three interleaved
// samples, after a warm-up, so one GC pause or one compilation does not decide it.
//
// The large size is reached a doubling at a time, one sample at 4n, 8n and 16n, and the climb stops
// as soon as the exponent seen so far is past `EARLY_EXPONENT` on two samples of that step (one
// stall on a single sample, a GC pause or a compilation, read 745 for linear code in CI,
// fazer-ai/projects#448, so a step past it is sampled once more and the best of the two decides): a quadratic pass over 200,000
// characters costs seconds a call, and five such calls per case took a whole file past two
// minutes before failing. The ratio reported then is that exponent carried to `GROWTH_FACTOR`,
// well above `LINEAR_GROWTH.max`; linear code (about 1.0 to 1.35 measured) never stops early. The
// 16n sample is the warm-up of the large size, and two large samples whose best is still more than
// twice `LINEAR_GROWTH.max` end it too: the best of three can only bring it down further, and one
// stall on the first large sample alone used to end it the same way (#448). Without both, a quadratic pass that is still
// small at `n` ran four calls at 32n and reached the hang ceiling under load instead of failing on
// its ratio.

export const GROWTH_FACTOR = 32;
export const LINEAR_GROWTH = {
  min: GROWTH_FACTOR ** 0.5,
  max: GROWTH_FACTOR ** 1.6,
};
const SAMPLES = 3;
const MIN_SAMPLE_MICROS = 5_000;
const EARLY_EXPONENT = 1.75;

function costPerCall(run: (size: number) => void, size: number): number {
  const start = process.threadCpuUsage();
  let calls = 0;
  let spent = 0;
  do {
    run(size);
    calls += 1;
    const used = process.threadCpuUsage(start);
    spent = used.user + used.system;
  } while (spent < MIN_SAMPLE_MICROS);
  return spent / calls;
}

export function growthRatio(run: (size: number) => void, size: number): number {
  run(size);
  let small = Number.POSITIVE_INFINITY;
  for (let i = 0; i < SAMPLES; i++)
    small = Math.min(small, costPerCall(run, size));
  for (let step = 4; step < GROWTH_FACTOR; step *= 2) {
    let cost = costPerCall(run, size * step);
    const exponentOf = (at: number) => Math.log(at / small) / Math.log(step);
    if (exponentOf(cost) > EARLY_EXPONENT)
      cost = Math.min(cost, costPerCall(run, size * step));
    if (exponentOf(cost) > EARLY_EXPONENT)
      return GROWTH_FACTOR ** exponentOf(cost);
  }
  let large = Number.POSITIVE_INFINITY;
  for (let i = 0; i < SAMPLES; i++) {
    small = Math.min(small, costPerCall(run, size));
    large = Math.min(large, costPerCall(run, size * GROWTH_FACTOR));
    if (i > 0 && large / small > 2 * LINEAR_GROWTH.max) break;
  }
  return large / small;
}

// NOTE: A case measured in a worker (`measureGrowthInWorker`): the input at a size, the call whose
// cost is measured, and what of its result the test compares (the whole result by default).
export type GrowthCase = {
  size: number;
  input: (size: number) => string;
  run: (input: string) => unknown;
  observe?: (output: unknown) => unknown;
};

// NOTE: `outputs` is left out when the ratio already failed, since the output at the large size would
// cost as much as the blowup the ratio caught.
export type GrowthMeasure = { ratio: number; outputs?: [unknown, unknown] };

// NOTE: A ceiling on a hang, not a performance budget. A synchronous exponential blowup never
// yields, so Bun's per-test timeout cannot interrupt it and the runner hung until something outside
// killed it; in a worker it can be terminated. Measured legitimate cases take well under a second of
// CPU each, so this only ever fires on a blowup, and the tests that wait on it declare a timeout
// just above it so the failure is this message rather than Bun's.
export const HANG_CEILING_MS = 30_000;
export const HANG_TEST_TIMEOUT_MS = HANG_CEILING_MS + 10_000;

export function measureGrowthInWorker(
  casesModule: string,
  name: string,
): Promise<GrowthMeasure> {
  const worker = new Worker(
    new URL("./growth-worker.ts", import.meta.url).href,
  );
  return new Promise((resolve, reject) => {
    const ceiling = setTimeout(() => {
      worker.terminate();
      reject(
        new Error(
          `${name} did not finish within ${HANG_CEILING_MS / 1000}s: super-linear blowup`,
        ),
      );
    }, HANG_CEILING_MS);
    worker.onmessage = (event: MessageEvent<GrowthMeasure>) => {
      clearTimeout(ceiling);
      worker.terminate();
      resolve(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      clearTimeout(ceiling);
      worker.terminate();
      reject(event.error ?? new Error(event.message));
    };
    worker.postMessage({ casesModule, name });
  });
}
