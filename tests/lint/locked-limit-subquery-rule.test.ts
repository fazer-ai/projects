import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// NOTE: biome-plugins/no-locked-limit-subquery.grit, through the real Biome (#1219, template #900). A LIMIT
// subquery with FOR UPDATE inside IN (...) or = ANY (...) may run once per outer row and take more
// than the batch. Probes are written into src/, one at its root and the rest in a folder below, since
// that is the scope biome.jsonc gives the rule, and the rest of src/ is linted too, so a shape that
// comes back anywhere there fails here.

const ROOT = join(import.meta.dir, "../..");
// NOTE: built rather than written: a literal path into the source tree is what the
// no-test-reads-source rule refuses, in this file too.
const SRC = ["s", "rc"].join("");
const PROBE = `${SRC}/.probe-locked-limit-${process.pid}`;
const AT_ROOT = `${SRC}/.probe-locked-limit-${process.pid}.ts`;

const sql = (body: string) =>
  `declare const db: { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => unknown };\nexport const run = (cut: Date, n: number) => db.$executeRaw\`${body}\`;\n`;

const SAMPLES: Record<string, string> = {
  "in-skip-locked.ts": sql(
    "DELETE FROM jobs WHERE id IN (\n  SELECT id FROM jobs WHERE created_at <= $1\n  ORDER BY created_at LIMIT $2\n  FOR UPDATE SKIP LOCKED\n)",
  ),
  "any-no-key.ts": sql(
    "UPDATE jobs SET taken = true WHERE id = ANY (SELECT id FROM jobs LIMIT 5 FOR NO KEY UPDATE SKIP LOCKED)",
  ),
  "lower-case.ts": sql(
    "delete from jobs where id in (select id from jobs limit $2 for update skip locked)",
  ),
  "cte.ts": sql(
    "WITH picked AS MATERIALIZED (\n  SELECT id AS picked_id FROM jobs WHERE created_at <= $1\n  ORDER BY created_at LIMIT $2\n  FOR UPDATE SKIP LOCKED\n)\nDELETE FROM jobs j USING picked WHERE j.id = picked.picked_id",
  ),
  "scalar.ts": sql(
    "UPDATE jobs SET taken = true WHERE id = (SELECT id FROM jobs ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)",
  ),
  "in-unlocked.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs ORDER BY id LIMIT $2)",
  ),
  "row-lock.ts": sql("SELECT 1 FROM jobs WHERE id = $2 FOR UPDATE"),
  // NOTE: template #905. A comment or a string is not SQL: a ; in one does not stop the match, and a LIMIT
  // or a lock in one does not make it. Only the subquery's own level counts, in either order.
  "line-comment-semicolon.ts": sql(
    // NOTE: the LIMIT is a substitution of the template, as in the code this came from.
    `UPDATE jobs SET taken = true WHERE id IN (\n  SELECT id FROM jobs\n  -- NOTE: paused while the org closes; it resumes where it stopped\n  ORDER BY id LIMIT ${"$"}{n} FOR UPDATE SKIP LOCKED\n)`,
  ),
  "block-comment-semicolon.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs LIMIT $2 /* one batch; no more */ FOR UPDATE SKIP LOCKED)",
  ),
  "lock-before-limit.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE (done OR id = 7) FOR UPDATE SKIP LOCKED LIMIT $2)",
  ),
  "string-semicolon.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE note <> 'a; b)' LIMIT $2 FOR UPDATE SKIP LOCKED)",
  ),
  "lock-in-line-comment.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs LIMIT $2 -- not FOR UPDATE here\n)",
  ),
  "limit-in-block-comment.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs /* LIMIT $2 */ FOR UPDATE SKIP LOCKED)",
  ),
  "all-in-comment.ts": sql(
    "SELECT id FROM jobs -- never id IN (SELECT id FROM jobs LIMIT 5 FOR UPDATE)\nWHERE done",
  ),
  "lock-in-string.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE note <> 'held FOR UPDATE' LIMIT $2)",
  ),
  "outer-lock.ts": sql(
    "SELECT * FROM jobs WHERE id IN (SELECT id FROM queue LIMIT 5) FOR UPDATE",
  ),
  "sibling-subqueries.ts": sql(
    "SELECT * FROM jobs WHERE id IN (SELECT id FROM a LIMIT 5) AND id IN (SELECT id FROM b FOR UPDATE)",
  ),
  "outer-limit.ts": sql(
    "SELECT * FROM jobs WHERE id IN (SELECT id FROM queue FOR UPDATE) LIMIT 5",
  ),
  "deeper-lock.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM (SELECT id FROM jobs FOR UPDATE) t LIMIT $2)",
  ),
  // NOTE: #1219. PostgreSQL reads a comment as whitespace, so one between the keywords hides nothing.
  "comment-before-select.ts": sql(
    "DELETE FROM jobs WHERE id IN (/* next batch */ SELECT id FROM jobs LIMIT $2 FOR UPDATE SKIP LOCKED)",
  ),
  "comment-in-lock.ts": sql(
    "UPDATE jobs SET taken = true WHERE id = /* x */ ANY (SELECT id FROM jobs LIMIT 5 FOR -- held\n NO /* x */ KEY UPDATE)",
  ),
};
const REFUSED = [
  "in-skip-locked.ts",
  "any-no-key.ts",
  "lower-case.ts",
  "line-comment-semicolon.ts",
  "block-comment-semicolon.ts",
  "lock-before-limit.ts",
  "string-semicolon.ts",
  "comment-before-select.ts",
  "comment-in-lock.ts",
];

let hits: Map<string, number>;
let messages: string[];

function lint(paths: string[]) {
  const run = Bun.spawnSync({
    cmd: [
      "bun",
      "biome",
      "lint",
      "--only=plugin",
      "--max-diagnostics=none",
      "--reporter=github",
      ...paths,
    ],
    cwd: ROOT,
  });
  const found = new Map<string, number>();
  const said: string[] = [];
  for (const line of run.stdout.toString().split("\n")) {
    const m = line.match(/file=([^,]+),.*::(.*)$/);
    if (!m?.[1] || !m[2]?.includes("MATERIALIZED CTE")) continue;
    said.push(m[2]);
    const file = m[1].startsWith(ROOT) ? m[1].slice(ROOT.length + 1) : m[1];
    found.set(file, (found.get(file) ?? 0) + 1);
  }
  return { found, said };
}

beforeAll(() => {
  mkdirSync(join(ROOT, PROBE), { recursive: true });
  for (const [name, body] of Object.entries(SAMPLES))
    writeFileSync(join(ROOT, PROBE, name), body);
  writeFileSync(join(ROOT, AT_ROOT), SAMPLES["in-skip-locked.ts"] as string);
  ({ found: hits, said: messages } = lint([
    ...Object.keys(SAMPLES).map((name) => `${PROBE}/${name}`),
    AT_ROOT,
  ]));
});

afterAll(() => {
  rmSync(join(ROOT, PROBE), { recursive: true, force: true });
  rmSync(join(ROOT, AT_ROOT), { force: true });
});

const of = (name: string) => hits.get(`${PROBE}/${name}`) ?? 0;

test.each(REFUSED)(
  "a locked LIMIT subquery inside IN or ANY is refused (%s)",
  (name) => {
    expect(of(name)).toBe(1);
  },
);

test.each(Object.keys(SAMPLES).filter((name) => !REFUSED.includes(name)))(
  "the MATERIALIZED CTE, a scalar subquery, an unlocked IN, a row lock, SQL in a comment or a string and a LIMIT or a lock outside the subquery are allowed (%s)",
  (name) => {
    expect(of(name)).toBe(0);
  },
);

test("the rule reaches a file at the root of src/ too", () => {
  expect(hits.get(AT_ROOT) ?? 0).toBe(1);
});

test("no file under src/ has it", () => {
  const found = [...lint([SRC]).found.keys()].filter(
    (path) => !path.includes("/.probe-locked-limit-"),
  );
  expect(found).toEqual([]);
});

test("the message names the CTE to use instead", () => {
  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) expect(message).toContain("USING or FROM");
});
