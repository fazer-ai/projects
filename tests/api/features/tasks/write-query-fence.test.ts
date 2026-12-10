import { describe, expect, test } from "bun:test";
import { ledgerBody } from "@/api/features/tasks/tasks/tasks.http";

// NOTE: fazer-ai/projects#260, Codex r6 on #262. A write whose effect depends on a query parameter
// has that parameter in what the idempotency ledger hashes, or the same key with another value is
// replayed as the same call. `taskWrite` hashes the `query` it is handed (`ledgerBody`), so the
// rule for a route is one line: a handler that reads `query` and writes through `taskWrite` hands
// it over. This walks every controller under the tasks feature and fails naming a handler that
// does not.

// NOTE: one entry per route handler: from its destructured arguments to the next handler.
function handlers(source: string): string[] {
  return source.split(/\n\s*async \(\{/).slice(1);
}

function offenders(source: string): string[] {
  return handlers(source).flatMap((handler) => {
    const args = handler.slice(0, handler.indexOf("})"));
    if (!/\bquery\b/.test(args)) return [];
    const call = handler.indexOf("taskWrite(");
    if (call === -1) return [];
    const context = handler.slice(call, handler.indexOf("}", call));
    return /\bquery\b/.test(context) ? [] : [args.replace(/\s+/g, " ").trim()];
  });
}

describe("write routes hash the query they read (fazer-ai/projects#260)", () => {
  test("every handler that reads the query and writes through taskWrite hands it the query", async () => {
    const found: string[] = [];
    let writers = 0;
    for (const rel of new Bun.Glob("**/*.controller.ts").scanSync(
      "src/api/features/tasks",
    )) {
      const source = await Bun.file(`src/api/features/tasks/${rel}`).text();
      if (source.includes("taskWrite(")) writers += 1;
      for (const handler of offenders(source)) found.push(`${rel}: ${handler}`);
    }
    expect(writers).toBeGreaterThan(5);
    expect(found).toEqual([]);
  });

  test("the walk catches a handler that keeps the query to itself", () => {
    const leaky = `
    async ({ requirePrincipal, params, query, body, set, headers, request }) => {
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => cancel(query.reviewId),
      );
    },`;
    expect(offenders(leaky)).toHaveLength(1);
    expect(
      offenders(leaky.replace("body, set }", "body, query, set }")),
    ).toEqual([]);
  });

  test("the query is hashed with the body, whatever the body is, and a route with none hashes what it always did", () => {
    expect(ledgerBody(undefined)).toBeNull();
    expect(ledgerBody({ a: 1 })).toEqual({ a: 1 });
    expect(ledgerBody({ a: 1 }, {})).toEqual({ a: 1 });
    expect(ledgerBody(undefined, { reviewId: undefined })).toBeNull();
    expect(ledgerBody(undefined, { reviewId: "7" })).toEqual({
      body: null,
      query: { reviewId: "7" },
    });
    expect(ledgerBody({}, { reviewId: "7" })).toEqual({
      body: {},
      query: { reviewId: "7" },
    });
    expect(ledgerBody({}, { reviewId: "7" })).not.toEqual(
      ledgerBody({}, { reviewId: "8" }),
    );
  });
});
