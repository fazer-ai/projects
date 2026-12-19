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
  // NOTE: #1176 (fullstack-master#819), the forms the reviews of the ports found unseen, each measured
  // to turn the body inference on when it hands the context on, beside the destructured form that
  // must still pass.
  "map-derive.ts": [app(".mapDerive((ctx) => ({ x: h(ctx) }))"), 1],
  "map-resolve.ts": [app(".mapResolve((ctx) => ({ x: h(ctx) }))"), 1],
  "on-event.ts": [app('.on("error", (ctx) => { h(ctx); })'), 1],
  "on-event-destructured.ts": [
    app('.on("error", ({ error }) => { h(error); })'),
    0,
  ],
  "on-error-array.ts": [app(".onError([(ctx) => { h(ctx); }])"), 1],
  "on-error-array-second.ts": [
    app(".onError([({ error }) => { h(error); }, (ctx) => { h(ctx); }])"),
    1,
  ],
  "on-error-array-destructured.ts": [
    app(".onError([({ error }) => { h(error); }])"),
    0,
  ],
  "on-error-return-type.ts": [app(".onError((ctx): void => { h(ctx); })"), 1],
  "on-error-async-return-type.ts": [
    app(".onError(async (ctx): Promise<void> => { h(ctx); })"),
    1,
  ],
  "on-error-function-return-type.ts": [
    app(".onError(function (ctx): void { h(ctx); })"),
    1,
  ],
  "after-response-named-return-type.ts": [
    app(".onAfterResponse(async function log(ctx): Promise<void> { h(ctx); })"),
    1,
  ],
  "on-error-async-bare.ts": [app(".onError(async ctx => { h(ctx); })"), 1],
  "on-request-async-function.ts": [
    app(".onRequest(async function (ctx) { h(ctx); })"),
    1,
  ],
  "on-parse-two-params.ts": [
    app(".onParse((ctx, contentType) => h([ctx, contentType]))"),
    1,
  ],
  "on-parse-destructured-two-params.ts": [
    app(".onParse(({ request }, contentType) => h([request, contentType]))"),
    0,
  ],
  "on-error-rest-beside-nested.ts": [
    app(".onError(({ set: { status }, ...rest }) => { h(rest); h(status); })"),
    1,
  ],
  "on-error-nested-rest-beside-field.ts": [
    app(
      ".onError(({ error, set: { ...headers } }) => { h(headers); h(error); })",
    ),
    0,
  ],
  "on-start.ts": [app('.on("start", (app) => { h(app); })'), 0],
  "on-error-nested-rest-first.ts": [
    app(
      ".onError(({ set: { ...headers }, error }) => { h(headers); h(error); })",
    ),
    0,
  ],
  "guard-before-handle.ts": [
    app(".guard({ beforeHandle: (ctx) => { h(ctx); } })"),
    1,
  ],
  "guard-with-run.ts": [
    app(".guard({ transform: (ctx) => { h(ctx); } }, (app) => app)"),
    1,
  ],
  "guard-array.ts": [app(".guard({ beforeHandle: [(ctx) => h(ctx)] })"), 1],
  "guard-destructured.ts": [
    app(".guard({ beforeHandle: ({ set }) => { h(set); } })"),
    0,
  ],
  "on-event-elysia-variable.ts": [
    `${HEAD}export const app = new Elysia();\napp.on("error", (ctx) => { h(ctx); });\n`,
    1,
  ],
  "on-event-elysia-variable-with-options.ts": [
    `${HEAD}export const app = new Elysia({ name: "x" }).get("/", () => 1);\napp.on("error", (ctx) => { h(ctx); });\n`,
    1,
  ],
  "event-emitter-beside-elysia.ts": [
    `${HEAD}export const app = new Elysia();\nconst c = { on: (_e: string, _f: unknown) => c };\nc.on("error", (err) => h(err));\n`,
    0,
  ],
  "on-event-imported-elysia.ts": [
    `${HEAD}import { app } from "./on-event-elysia-variable";\napp.on("error", (ctx) => { h(ctx); });\n`,
    1,
  ],
  "on-event-undeclared.ts": [
    `${HEAD}// @ts-nocheck\napp.on("error", (ctx) => h(ctx));\n`,
    1,
  ],
  // NOTE: the price of seeing an imported Elysia: a listener on an emitter this file does not
  // declare (a parameter here) is refused too, and destructuring the error is the way out.
  "on-event-emitter-parameter.ts": [
    `${HEAD}export const f = (s: { on: (e: string, cb: unknown) => void }) => s.on("error", (err) => h(err));\n`,
    1,
  ],
  "group-on-callback-parameter.ts": [
    app('.group("/x", (g) => g.on("beforeHandle", (ctx) => { h(ctx); }))'),
    1,
  ],
  "group-options.ts": [
    app('.group("/x", { beforeHandle: (ctx) => { h(ctx); } }, (g) => g)'),
    1,
  ],
  "group-options-destructured.ts": [
    app('.group("/x", { beforeHandle: ({ set }) => { h(set); } }, (g) => g)'),
    0,
  ],
  "guard-method.ts": [app(".guard({ beforeHandle(ctx) { h(ctx); } })"), 1],
  "guard-async-method.ts": [
    app(".guard({ async beforeHandle(ctx) { h(ctx); } })"),
    1,
  ],
  "guard-method-destructured.ts": [
    app(".guard({ beforeHandle({ set }) { h(set); } })"),
    0,
  ],
  "guard-nested-schema-error.ts": [
    app(".guard({ query: { id: { error: (issue) => h(issue) } } })"),
    0,
  ],
  "guard-run-body-not-options.ts": [
    app(
      '.guard({}, (g) => g.get("/", () => ({ error: (issue: unknown) => h(issue) })))',
    ),
    0,
  ],
  "on-event-template-literal.ts": [
    app('.group("/x", (g) => g.on(`error`, (ctx) => { h(ctx); }))'),
    1,
  ],
  "on-event-template-literal-not-request.ts": [
    app(".on(`customEvent`, (ctx) => { h(ctx); })"),
    0,
  ],
  "event-emitter-typed.ts": [
    `${HEAD}type C = { on: (e: string, f: unknown) => C };\nconst c: C = { on: (_e, _f) => c };\nc.on("error", (err) => h(err));\n`,
    0,
  ],
  "event-emitter-typed-let-template.ts": [
    `${HEAD}type C = { on: (e: string, f: unknown) => C };\nlet c: C = { on: (_e, _f) => c };\nc = c.on(\`error\`, (err) => h(err));\n`,
    0,
  ],
  "event-emitter-let.ts": [
    `${HEAD}let c = { on: (_e: string, _f: unknown) => c };\nc = c.on("error", (err) => h(err));\n`,
    0,
  ],
  "event-emitter-var.ts": [
    `${HEAD}var c = { on: (_e: string, _f: unknown) => c };\nc = c.on("error", (err) => h(err));\n`,
    0,
  ],
  "on-event-elysia-declared-later.ts": [
    `${HEAD}// @ts-nocheck\nlet app: Elysia;\napp = new Elysia();\napp.on("error", (ctx) => { h(ctx); });\n`,
    1,
  ],
  "on-event-typed-elysia-factory.ts": [
    `${HEAD}const makeApp = () => new Elysia();\nexport const app: Elysia = makeApp();\napp.on("error", (ctx) => { h(ctx); });\n`,
    1,
  ],
  "on-event-elysia-assigned-later.ts": [
    `${HEAD}// @ts-nocheck\nlet app;\napp = new Elysia();\napp.on("error", (ctx) => { h(ctx); });\n`,
    1,
  ],
  "on-event-typed-elysia-variable.ts": [
    `${HEAD}export const app: Elysia = new Elysia();\napp.on(\`error\`, (ctx) => { h(ctx); });\n`,
    1,
  ],
  // NOTE: #826, the exemption looks only at a receiver declared at the top of the module, and a
  // name a function or block binds again (a parameter or a local) is not that receiver.
  "on-elysia-beside-local-emitter.ts": [
    `${HEAD}export const app = new Elysia();\nexport function f() {\n  const app = { on: (_e: string, _f: unknown) => app };\n  return app;\n}\napp.on("error", (ctx) => { h(ctx); });\n`,
    1,
  ],
  "group-parameter-shadows-top-level-emitter.ts": [
    `${HEAD}const g = { on: (_e: string, _f: unknown) => g };\nexport const x = g;\nexport const app = new Elysia().group("/x", (g) => g.on("beforeHandle", (ctx) => { h(ctx); }));\n`,
    1,
  ],
  "local-elysia-shadows-top-level-emitter.ts": [
    `${HEAD}const app = { on: (_e: string, _f: unknown) => app };\nexport const x = app;\nexport function f() {\n  const app = new Elysia();\n  app.on("error", (ctx) => { h(ctx); });\n  return app;\n}\n`,
    1,
  ],
  "group-bare-parameter-shadows-top-level-emitter.ts": [
    `${HEAD}const g = { on: (_e: string, _f: unknown) => g };\nexport const x = g;\nexport const app = new Elysia().group("/x", g => g.on("beforeHandle", (ctx) => { h(ctx); }));\n`,
    1,
  ],
  "rest-with-line-comment.ts": [
    app(
      ".onError(({ error, ...rest // remaining context\n }) => { h(error); h(rest); })",
    ),
    1,
  ],
  "block-elysia-shadows-top-level-emitter.ts": [
    `${HEAD}const c = { on: (_e: string, _f: unknown) => c };\nexport const x = c;\n{\n  const c = new Elysia();\n  c.on("error", (ctx) => { h(ctx); });\n}\n`,
    1,
  ],
  "local-emitter-in-function.ts": [
    `${HEAD}export function f() {\n  const c = { on: (_e: string, _f: unknown) => c };\n  c.on("error", (err) => h(err));\n}\n`,
    1,
  ],
  "exported-top-level-emitter.ts": [
    `${HEAD}export const c = { on: (_e: string, _f: unknown) => c };\nc.on("error", (err) => h(err));\n`,
    0,
  ],
  "top-level-emitter-used-in-function.ts": [
    `${HEAD}const c = { on: (_e: string, _f: unknown) => c };\nexport function f() {\n  c.on("error", (err) => h(err));\n}\n`,
    0,
  ],
  "rest-with-comment.ts": [
    app(
      ".onError(({ error, ...rest /* remaining context */ }) => { h(error); h(rest); })",
    ),
    1,
  ],
  "guard-method-rest-with-comment.ts": [
    app(
      ".guard({ beforeHandle({ set, ...rest /* remaining context */ }) { h(set); h(rest); } })",
    ),
    1,
  ],
  "group-method-rest-with-comment.ts": [
    app(
      '.group("/x", { beforeHandle({ set, ...rest /* remaining context */ }) { h(set); h(rest); } }, (g) => g)',
    ),
    1,
  ],
  "rest-comment-before-name.ts": [
    app(
      ".onError(({ error, ... /* remaining */ rest }) => { h(error); h(rest); })",
    ),
    1,
  ],
  "rest-line-comment-before-name.ts": [
    app(
      ".onError(({ error, ... // remaining\n rest }) => { h(error); h(rest); })",
    ),
    1,
  ],
  "rest-alone-comments-around.ts": [
    app(
      ".onError(({ /* all */ ... /* of it */ rest /* here */ }) => { h(rest); })",
    ),
    1,
  ],
  "guard-method-rest-comment-before-name.ts": [
    app(
      ".guard({ beforeHandle({ set, ... /* remaining */ rest }) { h(set); h(rest); } })",
    ),
    1,
  ],
  "group-method-rest-comment-before-name.ts": [
    app(
      '.group("/x", { beforeHandle({ set, ... /* remaining */ rest }) { h(set); h(rest); } }, (g) => g)',
    ),
    1,
  ],
  "dots-only-in-comment.ts": [
    app(".onError(({ error /* ... the rest */ }) => { h(error); })"),
    0,
  ],
  "event-emitter-on.ts": [
    `${HEAD}const c = { on: (_e: string, _f: unknown) => c };\nc.on("error", (err) => h(err));\nc.on("data", (chunk: Uint8Array) => h(chunk));\n`,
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
  // NOTE: fazer-ai/projects#1295. The Biome run has its own deadline, not the suite's 5 s default.
}, 60_000);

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
