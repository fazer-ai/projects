import { expect, test } from "bun:test";
import { Glob } from "bun";

// The frontend bundle follows every runtime import out of `src/client`, `src/shared` included, and
// a `node:` module anywhere on that path makes Bun pack a browser polyfill for it (measured on
// fazer-ai/projects#82: one constant imported from `api-key-token.ts`, which imports `node:crypto`,
// added about 500 KB to the JavaScript every page loads). `import type` is erased and does not
// count. The walk follows first-party code only; packages are the bundler's business.

const ROOT = new URL("../../", import.meta.url).pathname;
const RUNTIME_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;

async function resolveFirstParty(
  specifier: string,
  fromFile: string,
): Promise<string | null> {
  let path: string;
  if (specifier.startsWith("@/../")) return null;
  if (specifier.startsWith("@/")) {
    path = `src/${specifier.slice(2)}`;
  } else if (specifier.startsWith(".")) {
    const dir = fromFile.split("/").slice(0, -1);
    for (const part of specifier.split("/")) {
      if (part === "." || part === "") continue;
      if (part === "..") dir.pop();
      else dir.push(part);
    }
    path = dir.join("/");
  } else {
    return null;
  }
  for (const candidate of [
    path,
    `${path}.ts`,
    `${path}.tsx`,
    `${path}/index.ts`,
    `${path}/index.tsx`,
  ]) {
    if (
      /\.tsx?$/.test(candidate) &&
      (await Bun.file(`${ROOT}${candidate}`).exists())
    ) {
      return candidate;
    }
  }
  return null;
}

test("no runtime import path out of src/client reaches a node: module", async () => {
  const entries = [
    ...new Glob("src/client/**/*.{ts,tsx}").scanSync({ cwd: ROOT }),
  ];
  const pathTo = new Map<string, string[]>(entries.map((e) => [e, [e]]));
  const queue = [...entries];
  const violations: string[] = [];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const source = await Bun.file(`${ROOT}${file}`).text();
    for (const match of source.matchAll(RUNTIME_IMPORT_RE)) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;
      const chain = pathTo.get(file) as string[];
      if (specifier.startsWith("node:")) {
        violations.push([...chain, specifier].join(" -> "));
        continue;
      }
      const resolved = await resolveFirstParty(specifier, file);
      if (!resolved || pathTo.has(resolved)) continue;
      pathTo.set(resolved, [...chain, resolved]);
      queue.push(resolved);
    }
  }
  // NOTE: a sanity check on the walker: it must have left src/client, or it reports clean for
  // anything.
  expect([...pathTo.keys()].some((f) => f.startsWith("src/shared/"))).toBe(
    true,
  );
  expect(violations).toEqual([]);
});
