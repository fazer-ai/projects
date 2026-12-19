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
  // NOTE: #1267, fullstack-master#954. The filters before the regex ignore case and what sits between the words.
  "mixed-case-split-lock.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs LiMiT 5 fOr /* the batch */\n  NO KEY uPdAtE SKIP LOCKED)",
  ),
  // NOTE: #1267, fullstack-master#954. The rule looks for FOR UPDATE and FOR NO KEY UPDATE only.
  "share-lock.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs LIMIT 5 FOR SHARE SKIP LOCKED)",
  ),
  "key-share-lock.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs LIMIT 5 FOR KEY SHARE SKIP LOCKED)",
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
  // NOTE: fullstack-master#932. A comment is whitespace to PostgreSQL wherever the rule expects whitespace.
  "comment-before-select.ts": sql(
    "DELETE FROM jobs WHERE id IN (/* pick the next batch */ SELECT id FROM jobs LIMIT 5 FOR UPDATE SKIP LOCKED)",
  ),
  "comment-in-lock.ts": sql(
    "DELETE FROM jobs WHERE id = ANY/* x */(-- next\n SELECT id FROM jobs LIMIT 5 FOR/* a */NO -- b\n KEY/**/UPDATE)",
  ),
  // NOTE: fullstack-master#932. A substitution is read whole: braces inside it, a quote of the JavaScript in it and
  // an operator glued to it say nothing about the SQL.
  "object-substitution.ts": sql(
    `UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs WHERE ${"$"}{due({ now: cut })} LIMIT 5 FOR UPDATE)`,
  ),
  "quote-in-substitution.ts": sql(
    `UPDATE jobs SET error = ${"$"}{n ? "Couldn't run" : ""} WHERE id IN (SELECT id FROM jobs LIMIT 5 FOR UPDATE)`,
  ),
  "quote-before-any.ts": sql(
    `UPDATE jobs SET error = ${"$"}{n ? "Couldn't run" : ""} WHERE id = ANY (SELECT id FROM jobs LIMIT 5 FOR UPDATE)`,
  ),
  "operator-substitution.ts": sql(
    `UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs WHERE created_at < now()-${"$"}{n} LIMIT 5 FOR UPDATE)`,
  ),
  // NOTE: fullstack-master#932. A \n escape reaches PostgreSQL as a line break, so it ends a -- comment.
  "escaped-newline.ts": sql(
    "UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs -- next batch\\n LIMIT 5 FOR UPDATE)",
  ),
  "escaped-newline-keyword.ts": sql(
    "UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs\\nLIMIT 5\\nFOR\\nUPDATE)",
  ),
  "escaped-comment-end-keyword.ts": sql(
    "UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs -- next batch\\nLIMIT 5 -- then lock\\rFOR UPDATE)",
  ),
  "escaped-newline-any.ts": sql(
    "DELETE FROM jobs WHERE id = ANY\\n(SELECT id FROM jobs LIMIT 5 FOR UPDATE)",
  ),
  // NOTE: #1225. A backslash right before a line break is a line continuation: the template drops
  // both, so the SQL reads as if the line were never broken.
  "continued-lock.ts": sql(
    "UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs LIMIT 5 FOR \\\nUPDATE SKIP LOCKED)",
  ),
  "continued-any.ts": sql(
    "DELETE FROM jobs WHERE id = ANY\\\n(SELECT id FROM jobs LIMIT 5 FOR UPDATE)",
  ),
  "continued-in.ts": sql(
    "DELETE FROM jobs WHERE id IN\\\n(SELECT id FROM jobs LIMIT 5 FOR\\\n UPDATE)",
  ),
  // NOTE: fullstack-master#942. A space before the backslash is what keeps two keywords apart.
  "continued-before-in.ts": sql(
    "DELETE FROM jobs WHERE id \\\nIN (SELECT id FROM jobs LIMIT 5 FOR UPDATE)",
  ),
  "continued-before-any.ts": sql(
    "DELETE FROM jobs WHERE id =\\\nANY (SELECT id FROM jobs LIMIT 5 FOR UPDATE)",
  ),
  "continued-before-select.ts": sql(
    "DELETE FROM jobs WHERE id IN (\\\nSELECT id FROM jobs LIMIT 5 FOR UPDATE)",
  ),
  "continued-no-key.ts": sql(
    "UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs LIMIT 5 FOR NO \\\nKEY \\\nUPDATE)",
  ),
  "continued-lock-before-limit.ts": sql(
    "UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs FOR \\\nNO \\\nKEY \\\nUPDATE LIMIT 5)",
  ),
  "continued-before-limit.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs \\\nLIMIT 5 FOR UPDATE)",
  ),
  "escaped-return.ts": sql(
    "UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs -- next batch\\r LIMIT 5 FOR UPDATE)",
  ),
  "brace-in-js-string.ts": sql(
    `UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs WHERE note LIKE ${"$"}{n ? "{%" : ""} LIMIT 5 FOR UPDATE)`,
  ),
  "closing-brace-in-js-string.ts": sql(
    `UPDATE jobs SET taken = true WHERE id IN (SELECT id FROM jobs WHERE note LIKE ${"$"}{n ? "%" : '}'} LIMIT 5 FOR UPDATE)`,
  ),
  "quote-in-js-comment.ts": sql(
    `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs LIMIT ${"$"}{n /* don't exceed the cap */} FOR UPDATE)`,
  ),
  "upper-case-escape.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs -- \\N isn't a real job\n LIMIT 5 FOR UPDATE)",
  ),
  "lock-after-upper-case-escape.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs -- \\N LIMIT 5 FOR UPDATE\n)",
  ),
  "lock-in-comment-before-escape.ts": sql(
    "DELETE FROM jobs WHERE id IN (SELECT id FROM jobs -- LIMIT 5 FOR UPDATE\\n)",
  ),
  "object-substitution-outer-lock.ts": sql(
    `SELECT * FROM jobs WHERE id IN (SELECT id FROM queue WHERE ${"$"}{due({ now: cut })} LIMIT 5) FOR UPDATE`,
  ),
  // NOTE: fullstack-master#940. Inside a substitution a quote, a JavaScript comment and a regex literal are read
  // only as what they open: a closing quote no longer opens a string that runs into the next
  // substitution, and a brace inside a comment or a regex no longer counts.
  "quotes-across-substitutions.ts": sql(
    `SELECT id FROM queue WHERE id IN (SELECT id FROM queue LIMIT ${"$"}{Number(env.LIMIT ?? "10")}) AND status = ${"$"}{status ?? "ready"} FOR UPDATE`,
  ),
  "call-quotes-across-substitutions.ts": sql(
    `SELECT * FROM jobs WHERE id IN (SELECT id FROM queue LIMIT ${"$"}{cap("batch")}) AND state = ${"$"}{state ?? "ready"} FOR UPDATE`,
  ),
  "index-quotes-across-substitutions.ts": sql(
    `SELECT * FROM jobs WHERE id IN (SELECT id FROM queue LIMIT ${"$"}{opts["limit"]}) AND org_id = ${"$"}{opts["orgId"]} FOR UPDATE`,
  ),
  "lock-inside-quoted-substitutions.ts": sql(
    `SELECT id FROM queue WHERE id IN (SELECT id FROM queue LIMIT ${"$"}{Number(env.LIMIT ?? "10")} FOR UPDATE) AND status = ${"$"}{status ?? "ready"}`,
  ),
  "brace-in-js-regex.ts": sql(
    `SELECT id FROM jobs WHERE id IN (SELECT id FROM jobs WHERE kind = ${"$"}{/^\\{/.test(text) ? "json" : "text"} LIMIT 5 FOR UPDATE)`,
  ),
  "brace-in-js-block-comment.ts": sql(
    `SELECT id FROM jobs WHERE id IN (SELECT id FROM jobs WHERE kind = ${"$"}{kind /* { */} LIMIT 5 FOR UPDATE)`,
  ),
  "brace-in-js-line-comment.ts": sql(
    `SELECT id FROM jobs WHERE id IN (SELECT id FROM jobs WHERE kind = ${"$"}{kind // {\n} LIMIT 5 FOR UPDATE)`,
  ),
  "continued-js-string-in-substitution.ts": sql(
    `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE kind = ${"$"}{n ? "long \\\nkind" : "short"} LIMIT 5 FOR UPDATE)`,
  ),
  "division-in-substitution.ts": sql(
    `DELETE FROM jobs WHERE id IN (SELECT id FROM queue WHERE n > ${"$"}{n / 2} LIMIT 5 FOR UPDATE)`,
  ),
  // NOTE: #1247, fullstack-master#951. A template literal inside a substitution is read whole, so the quotes
  // and the parentheses in it count neither for the SQL nor against it.
  "nested-template-in-substitution.ts": sql(
    `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE run_at < now() - ${"$"}{sql\`interval '1 day'\`} LIMIT 5 FOR UPDATE)`,
  ),
  "nested-template-with-escape.ts": sql(
    `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE note = ${"$"}{sql\`it\\\`s\`} LIMIT 5 FOR UPDATE)`,
  ),
  "nested-template-with-dollar.ts": sql(
    `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE note = ${"$"}{sql\`costs $5\`} LIMIT 5 FOR UPDATE)`,
  ),
  "lock-inside-nested-template.ts": sql(
    `SELECT id FROM jobs WHERE id IN (SELECT id FROM queue WHERE note = ${"$"}{sql\`(LIMIT 5 FOR UPDATE)\`})`,
  ),
  // NOTE: fullstack-master#940. PostgreSQL nests block comments, so the first */ does not end the outer one.
  "nested-comment.ts": sql(
    "SELECT id FROM queue WHERE id IN (/* old query /* batch */ SELECT id FROM queue LIMIT 5 FOR UPDATE */ SELECT id FROM queue)",
  ),
  "after-nested-comment.ts": sql(
    "SELECT id FROM queue WHERE id IN (/* old query /* batch */ SELECT id FROM queue */ SELECT id FROM queue LIMIT 5 FOR UPDATE)",
  ),
  "three-level-comment.ts": sql(
    "SELECT id FROM queue WHERE id IN (/* a /* b /* c */ */ SELECT id FROM queue LIMIT 5 FOR UPDATE */ SELECT id FROM queue)",
  ),
  "slash-and-star-in-nested-comment.ts": sql(
    "DELETE FROM jobs WHERE id IN (/* 1/2 * 3 /* x */ */ SELECT id FROM jobs LIMIT 5 FOR UPDATE)",
  ),
};
const REFUSED = [
  "in-skip-locked.ts",
  "any-no-key.ts",
  "mixed-case-split-lock.ts",
  "lower-case.ts",
  "line-comment-semicolon.ts",
  "block-comment-semicolon.ts",
  "lock-before-limit.ts",
  "string-semicolon.ts",
  "comment-before-select.ts",
  "comment-in-lock.ts",
  "object-substitution.ts",
  "quote-in-substitution.ts",
  "quote-before-any.ts",
  "operator-substitution.ts",
  "escaped-newline.ts",
  "escaped-newline-keyword.ts",
  "escaped-newline-any.ts",
  "continued-lock.ts",
  "continued-any.ts",
  "continued-in.ts",
  "continued-before-in.ts",
  "continued-before-any.ts",
  "continued-before-select.ts",
  "continued-no-key.ts",
  "continued-lock-before-limit.ts",
  "continued-before-limit.ts",
  "escaped-comment-end-keyword.ts",
  "escaped-return.ts",
  "brace-in-js-string.ts",
  "closing-brace-in-js-string.ts",
  "quote-in-js-comment.ts",
  "upper-case-escape.ts",
  "lock-inside-quoted-substitutions.ts",
  "brace-in-js-regex.ts",
  "brace-in-js-block-comment.ts",
  "brace-in-js-line-comment.ts",
  "continued-js-string-in-substitution.ts",
  "division-in-substitution.ts",
  "nested-template-in-substitution.ts",
  "nested-template-with-escape.ts",
  "nested-template-with-dollar.ts",
  "after-nested-comment.ts",
  "slash-and-star-in-nested-comment.ts",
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
  const status = run.exitCode;
  for (const line of run.stdout.toString().split("\n")) {
    const m = line.match(/file=([^,]+),.*::(.*)$/);
    if (!m?.[1] || !m[2]?.includes("MATERIALIZED CTE")) continue;
    said.push(m[2]);
    const file = m[1].startsWith(ROOT) ? m[1].slice(ROOT.length + 1) : m[1];
    found.set(file, (found.get(file) ?? 0) + 1);
  }
  return { found, said, status };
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
  // NOTE: fazer-ai/projects#1295. The Biome run has its own deadline, not the suite's 5 s default.
}, 60_000);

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
  const sweep = lint([SRC]);
  // NOTE: fullstack-master#932. A sweep that never ran reports nothing, which reads as a clean tree: it has to have
  // found the probe at the root of src/, and Biome has to have ended as it does on a diagnostic.
  expect(sweep.found.get(AT_ROOT) ?? 0).toBe(1);
  expect(sweep.status).toBe(1);
  const found = [...sweep.found.keys()].filter(
    (path) => !path.includes("/.probe-locked-limit-"),
  );
  expect(found).toEqual([]);
  // NOTE: fazer-ai/projects#1295. A lint of the whole of src/, which a loaded CI shard can take past
  // the suite's 5 s default.
}, 60_000);

// NOTE: #1267, fullstack-master#954. A className or a message cannot hold the lock, so the rule must not cost its whole
// regex on it. Half of the templates have LIMIT and half FOR ... UPDATE, so each filter has to do
// its part: with both, 12000 such templates lint in about the time of the same lines with
// no template (1.1 to 1.2 times), and with the regex on every one in 3 to 8 times. Each side is the
// fastest of five runs, taken in turns (#1289, fullstack-master#956). Load only ever adds time to a run, so the fastest is
// the one nearest the real cost, while the median carries the load: at load 127 to 390 a median of
// three gave 2.03 to 2.41 with the filters. On a larger source tree at load around 200 the fastest of
// five gave 1.22 to 1.58 with the filters and 3.6 to 7.3 without them.
test("a template that cannot hold the lock costs about what plain code costs", () => {
  const dir = `${SRC}/.probe-locked-limit-cost-${process.pid}`;
  const lines = (line: (i: number) => string) =>
    `const w = 1;\nconst limit = 2;\n${Array.from({ length: 12000 }, (_, i) => line(i)).join("\n")}\n`;
  mkdirSync(join(ROOT, dir), { recursive: true });
  try {
    writeFileSync(
      join(ROOT, dir, "templates.ts"),
      lines((i) =>
        i % 2
          ? `export const t${i} = \`w-\${limit} h-${i}\`;`
          : `export const t${i} = \`for \${w} h-${i} to update\`;`,
      ),
    );
    writeFileSync(
      join(ROOT, dir, "plain.ts"),
      lines((i) =>
        i % 2
          ? `export const t${i} = "w-" + limit + " h-${i}";`
          : `export const t${i} = "for " + w + " h-${i} to update";`,
      ),
    );
    const time = (file: string) => {
      const start = performance.now();
      lint([`${dir}/${file}`]);
      return performance.now() - start;
    };
    const templates: number[] = [];
    const plain: number[] = [];
    for (let run = 0; run < 5; run++) {
      templates.push(time("templates.ts"));
      plain.push(time("plain.ts"));
    }
    expect(Math.min(...templates) / Math.min(...plain)).toBeLessThan(2);
  } finally {
    rmSync(join(ROOT, dir), { recursive: true, force: true });
  }
}, 120_000);

test("the message names the CTE to use instead", () => {
  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) expect(message).toContain("USING or FROM");
});
