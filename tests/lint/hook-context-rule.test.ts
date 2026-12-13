import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// NOTE: biome-plugins/no-hook-whole-context.grit, through the real Biome (fazer-ai/projects#1173, from
// fullstack-master#809). An Elysia hook whose callback takes the whole context made every route parse
// its body on the hub, and `/api/mcp`, which reads the raw request, answered "Parse error: Invalid
// JSON" to every call. Probes are written into src/api (where the rule applies) and into scripts/
// (where it does not).

const ROOT = join(import.meta.dir, "../..");
const RUN = `.probe-hook-context-${process.pid}`;
const INSIDE = `src/api/${RUN}`;
const OUTSIDE = `scripts/${RUN}`;

const HEAD = `import { Elysia } from "elysia";\nconst h = (x: unknown) => x;\n`;
const app = (chain: string) =>
  `${HEAD}export const app = new Elysia()${chain};\n`;

// NOTE: name -> [source, expected hits]. The refused shapes are the ones measured to make Elysia
// parse every body (a context handed on, a rest element), plus a bare parameter in each syntax.
const SAMPLES: Record<string, [string, number]> = {
  "on-error-context-passed.ts": [
    app(".onError((context) => { h(context); })"),
    1,
  ],
  "on-error-bare-arrow.ts": [app(".onError(context => { h(context); })"), 1],
  "on-error-async.ts": [app(".onError(async (ctx) => { h(ctx); })"), 1],
  "on-error-typed.ts": [app(".onError((ctx: unknown) => { h(ctx); })"), 1],
  "on-error-rest.ts": [
    app(".onError(({ error, ...rest }) => { h(rest); h(error); })"),
    1,
  ],
  "on-request-function.ts": [app(".onRequest(function (ctx) { h(ctx); })"), 1],
  "after-response-named.ts": [
    app(".onAfterResponse(function log(ctx) { h(ctx); })"),
    1,
  ],
  "derive-global.ts": [
    app('.derive({ as: "global" }, (ctx) => ({ x: h(ctx) }))'),
    1,
  ],
  "resolve-local.ts": [app(".resolve((ctx) => ({ x: h(ctx) }))"), 1],
  "on-error-with-options.ts": [
    app('.onError({ as: "global" }, (ctx) => { h(ctx); })'),
    1,
  ],
  "two-hooks.ts": [
    app(".onRequest((a) => { h(a); }).onError((b) => { h(b); })"),
    2,
  ],
  "on-error-destructured.ts": [
    app(".onError(({ error, set }) => { set.status = 500; h(error); })"),
    0,
  ],
  "on-error-no-params.ts": [app(".onError(() => undefined)"), 0],
  "derive-destructured.ts": [
    app('.derive({ as: "global" }, ({ request }) => ({ r: request }))'),
    0,
  ],
  "hook-by-reference.ts": [app(".onAfterHandle(h as never)"), 0],
  "route-handler.ts": [app('.post("/x", (ctx) => h(ctx))'), 0],
  "on-error-rest-with-default.ts": [
    app(".onError(({ error = null, ...rest }) => { h(rest); h(error); })"),
    1,
  ],
  "on-error-nested-rest.ts": [
    app(".onError(({ set: { ...headers } }) => { h(headers); })"),
    0,
  ],
  "promise-resolve-function.ts": [
    `${HEAD}export const p = Promise.resolve((n: number) => h(n));\n`,
    0,
  ],
  "not-a-hook.ts": [
    `${HEAD}export const a = [1].map((x) => h(x));\nexport const b = Promise.resolve(1);\n`,
    0,
  ],
};

const files: Record<string, string> = {};
for (const dir of [INSIDE, OUTSIDE]) {
  for (const [name, [body]] of Object.entries(SAMPLES)) {
    files[`${dir}/${name}`] = body;
  }
}

const MARK = "This hook takes the whole context.";
let hits: Map<string, number>;

beforeAll(() => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(ROOT, path, ".."), { recursive: true });
    writeFileSync(join(ROOT, path), body);
  }
  const run = Bun.spawnSync({
    cmd: [
      "bun",
      "biome",
      "lint",
      "--only=plugin",
      "--max-diagnostics=none",
      "--reporter=github",
      ...Object.keys(files),
    ],
    cwd: ROOT,
  });
  hits = new Map();
  for (const line of run.stdout.toString().split("\n")) {
    const m = line.match(/file=([^,]+),.*::(.*)$/);
    if (!m?.[1] || !m[2]?.startsWith(MARK)) continue;
    const file = m[1].startsWith(ROOT) ? m[1].slice(ROOT.length + 1) : m[1];
    hits.set(file, (hits.get(file) ?? 0) + 1);
  }
});

afterAll(() => {
  for (const dir of [INSIDE, OUTSIDE]) {
    rmSync(join(ROOT, dir), { recursive: true, force: true });
  }
});

const of = (path: string) => hits.get(path) ?? 0;

test.each(Object.entries(SAMPLES).map(([name, [, count]]) => [name, count]))(
  "%s is reported %i time(s)",
  (name, count) => {
    expect(of(`${INSIDE}/${name}`)).toBe(count as number);
  },
);

test("outside src/api the rule does not apply", () => {
  for (const name of Object.keys(SAMPLES))
    expect(of(`${OUTSIDE}/${name}`)).toBe(0);
});
