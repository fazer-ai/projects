import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// NOTE: biome-plugins/require-paged-table.grit, through the real Biome (fazer-ai/projects#1255, from
// fullstack-master#880). A list that grows is paged by number, so a `<table>` in the client renders
// inside `<PagedListBoundary>`, and a table bounded by construction declares it with a suppression and
// its reason. Probes are written into the client tree (where the rule applies) and into src/api (where
// it does not).

const ROOT = join(import.meta.dir, "../..");
const RUN = `.probe-paged-table-${process.pid}`;
const INSIDE = `src/client/${RUN}`;
// NOTE: src/api and not scripts/, which Biome's `files.includes` leaves out for `.tsx`: a probe there
// would pass without being linted at all.
const OUTSIDE = `src/api/${RUN}`;

const component = (body: string) =>
  `import { PagedListBoundary } from "@/client/components/PagedListBoundary";\ndeclare const list: Parameters<typeof PagedListBoundary>[0]["list"];\nexport function X() {\n  return (\n    ${body}\n  );\n}\n`;

const SAMPLES: Record<string, string> = {
  "bare.tsx": component(`<table><tbody /></table>`),
  "self-closing.tsx": component(`<table />`),
  "in-a-div.tsx": component(
    `<div className="overflow-x-auto"><table className="w-full"><tbody /></table></div>`,
  ),
  "beside-the-boundary.tsx": component(
    `<div><PagedListBoundary list={list}><ul /></PagedListBoundary><table><tbody /></table></div>`,
  ),
  "paged.tsx": component(
    `<PagedListBoundary list={list}><table><tbody /></table></PagedListBoundary>`,
  ),
  "paged-deep.tsx": component(
    `<PagedListBoundary list={list}><div className="@container"><div><table className="w-full"><tbody /></table></div></div></PagedListBoundary>`,
  ),
  "bounded.tsx": component(
    `<div>\n      {/* biome-ignore lint/plugin/require-paged-table: one row per notification kind */}\n      <table><tbody /></table>\n    </div>`,
  ),
};
const REFUSED = [
  "bare.tsx",
  "self-closing.tsx",
  "in-a-div.tsx",
  "beside-the-boundary.tsx",
];

const files: Record<string, string> = {};
for (const dir of [INSIDE, OUTSIDE]) {
  for (const [name, body] of Object.entries(SAMPLES)) {
    files[`${dir}/${name}`] = body;
  }
}

let hits: Map<string, number>;
let messages: string[];
let suppressionNotices: string[];
let unusedOutside: Set<string>;

beforeAll(() => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(ROOT, path, ".."), { recursive: true });
    writeFileSync(join(ROOT, path), body);
  }
  // NOTE: fazer-ai/projects#1295. Every rule, not `--only=plugin` as the other plugin proofs: under
  // `--only` Biome checks no suppression, and the bounded probe's would read as used without being looked at.
  const run = Bun.spawnSync({
    cmd: [
      "bun",
      "biome",
      "lint",
      "--max-diagnostics=none",
      "--reporter=github",
      ...Object.keys(files),
    ],
    cwd: ROOT,
  });
  hits = new Map();
  messages = [];
  suppressionNotices = [];
  unusedOutside = new Set();
  for (const line of run.stdout.toString().split("\n")) {
    const m = line.match(/file=([^,]+),.*::(.*)$/);
    if (!m?.[1] || !m[2]) continue;
    const file = m[1].startsWith(ROOT) ? m[1].slice(ROOT.length + 1) : m[1];
    // NOTE: outside the client the suppression has no rule to suppress, so Biome calls it unused there.
    if (m[2].includes("uppression") && file.startsWith(INSIDE))
      suppressionNotices.push(line);
    if (m[2].includes("uppression") && file.startsWith(OUTSIDE))
      unusedOutside.add(file);
    if (!m[2].includes("<PagedListBoundary>")) continue;
    messages.push(m[2]);
    hits.set(file, (hits.get(file) ?? 0) + 1);
  }
  // NOTE: fazer-ai/projects#1295. One Biome run for every probe, bounded by its own deadline rather
  // than the suite's 5 s default, which a loaded CI shard passed.
}, 60_000);

afterAll(() => {
  for (const dir of [INSIDE, OUTSIDE]) {
    rmSync(join(ROOT, dir), { recursive: true, force: true });
  }
});

const of = (path: string) => hits.get(path) ?? 0;

test.each(REFUSED)(
  "a table outside <PagedListBoundary> is refused (%s)",
  (name) => {
    expect(of(`${INSIDE}/${name}`)).toBe(1);
  },
);

test.each(Object.keys(SAMPLES).filter((name) => !REFUSED.includes(name)))(
  "a paged table, or a bounded one suppressed with its reason, is allowed (%s)",
  (name) => {
    expect(of(`${INSIDE}/${name}`)).toBe(0);
  },
);

test("the suppression of a bounded table is used, not reported as unused or invalid", () => {
  expect(suppressionNotices).toEqual([]);
  // NOTE: fazer-ai/projects#1295. The same suppression outside the client has nothing to suppress, so
  // Biome reports it there: proof that this run checks suppressions at all, which the empty list above
  // cannot tell apart from a run that never looked.
  expect([...unusedOutside]).toEqual([`${OUTSIDE}/bounded.tsx`]);
});

test("outside the client the rule does not apply", () => {
  for (const name of Object.keys(SAMPLES))
    expect(of(`${OUTSIDE}/${name}`)).toBe(0);
});

test("the message names the paged list to use and the suppression for a bounded table", () => {
  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) {
    expect(message).toContain("usePagedList");
    expect(message).toContain("biome-ignore lint/plugin/require-paged-table");
  }
});
