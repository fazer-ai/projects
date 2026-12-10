import { expect, test } from "bun:test";
import { selectTests } from "@/../scripts/lib/test-selection";
import { COMMIT_INDEX, readIndex } from "@/../scripts/test-staged";

// NOTE: fazer-ai/projects#280, Codex r3 on #301. The hook's selection follows every local import
// (relative, or through a tsconfig alias) to a file of the index; one it cannot resolve makes every
// test that reaches it run on every commit, which is safe but quietly wide. This fails on any such
// import in the repository, source and tests alike, so the next way of spelling a path breaks here
// instead of costing every commit or, worse, being read wrong.
test("every local import in the index resolves to a file of the index", async () => {
  // NOTE: under the hook, the index being committed (`git commit -a` commits a temporary one).
  const files = await readIndex(process.env[COMMIT_INDEX]);
  const { unresolved } = selectTests({ files, staged: [] });
  expect(
    unresolved.map(({ file, specifier }) => `${file}: ${specifier}`),
  ).toEqual([]);
});

// NOTE: the fence's own negative control (Codex r4 on #301): a computed import with one branch the
// selector cannot follow is reported, even though its other branch names a file.
test("a computed import with one opaque branch is reported", () => {
  const files = new Map<string, string | undefined>([
    ["src/a.ts", "export const a = 1;"],
    [
      "tests/x.test.ts",
      'const flag = Math.random() > 0.5;\nawait import(flag ? "../src/a" : (process.env.MODULE as string));',
    ],
  ]);
  expect(selectTests({ files, staged: [] }).unresolved).toEqual([
    { file: "tests/x.test.ts", specifier: "<computed path>" },
  ]);
});
