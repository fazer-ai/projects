import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: `WHERE id IN (SELECT ... LIMIT n FOR UPDATE [SKIP LOCKED])` takes more than n rows: the
// subquery is the inner side of a semi-join, the planner may run it once per outer row, and each run
// skips what the last one locked (fazer-ai/agents#627 measured LIMIT 5 claiming 10; Codex r14 on
// fazer-ai/projects#234 found it in the attachments sweep). Which plan Postgres picks depends on the
// statistics, so no integration test can force it; this fence keeps the shape out of src/. The
// remedy is `claimBatch`'s: select the ids in a `MATERIALIZED` CTE, then update `FROM` it.
const LOCKED_LIMIT_SUBQUERY =
  /(?:\bIN|=\s*ANY)\s*\(\s*SELECT\b[^`;]*?\bLIMIT\b[^`;]*?\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/i;

const ROOT = new URL("../", import.meta.url).pathname;

function withoutComments(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

describe("no locked LIMIT subquery inside IN (...)", () => {
  test("the pattern catches the shape and lets the materialized CTE through", () => {
    expect(
      LOCKED_LIMIT_SUBQUERY.test(`
        UPDATE attachments a SET swept_at = now()
        WHERE a.id IN (
          SELECT a.id FROM attachments a WHERE a.swept_at IS NULL
          ORDER BY a.id LIMIT 500
          FOR UPDATE OF a SKIP LOCKED
        )`),
    ).toBe(true);
    expect(
      LOCKED_LIMIT_SUBQUERY.test(
        "WHERE id = ANY (SELECT id FROM jobs LIMIT 5 FOR NO KEY UPDATE SKIP LOCKED)",
      ),
    ).toBe(true);
    expect(
      LOCKED_LIMIT_SUBQUERY.test(`
        WITH picked AS MATERIALIZED (
          SELECT a.id AS picked_id FROM attachments a
          ORDER BY a.id LIMIT 500
          FOR UPDATE OF a SKIP LOCKED
        )
        UPDATE attachments a SET swept_at = now()
        FROM picked WHERE a.id = picked.picked_id`),
    ).toBe(false);
  });

  test("no file under src/ has it", async () => {
    const found: string[] = [];
    for await (const path of new Glob("src/**/*.ts").scan(ROOT)) {
      const source = withoutComments(await Bun.file(`${ROOT}${path}`).text());
      if (LOCKED_LIMIT_SUBQUERY.test(source)) found.push(path);
    }
    expect(found).toEqual([]);
  });
});
