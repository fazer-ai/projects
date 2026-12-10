import {
  GROWTH_FACTOR,
  type GrowthCase,
  growthRatio,
  LINEAR_GROWTH,
} from "./growth";

declare const self: Worker;

// NOTE: Runs one `GrowthCase` off the test's thread, so `measureGrowthInWorker` can terminate it
// when it never finishes. The outputs at both sizes are what the test compares exactly: a regex
// whose backtracking is cut off fails its match, which changes the result even where the cost
// looks flat.
self.onmessage = async (
  event: MessageEvent<{ casesModule: string; name: string }>,
) => {
  const { casesModule, name } = event.data;
  const { growthCases } = (await import(casesModule)) as {
    growthCases: Record<string, GrowthCase>;
  };
  const growthCase = growthCases[name];
  if (!growthCase) throw new Error(`no growth case named ${name}`);
  const {
    size,
    input,
    run,
    observe = (output: unknown) => output,
  } = growthCase;
  const inputs = new Map<number, string>();
  const inputAt = (at: number) => {
    let known = inputs.get(at);
    if (known === undefined) {
      known = input(at);
      inputs.set(at, known);
    }
    return known;
  };
  const ratio = growthRatio((at) => {
    run(inputAt(at));
  }, size);
  const outputs: [unknown, unknown] | undefined =
    ratio < LINEAR_GROWTH.max
      ? [
          observe(run(inputAt(size))),
          observe(run(inputAt(size * GROWTH_FACTOR))),
        ]
      : undefined;
  postMessage({ ratio, outputs });
};
