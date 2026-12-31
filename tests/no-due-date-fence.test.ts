import { describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";
import { publishedSpec } from "@/tests/utils/published-spec";

await setupPrismaMock();

const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");

// NOTE: fazer-ai/projects#223. My tasks' `noDate` group has no due date AND no start before the end
// of the 7-day window, so it holds a task that starts after the window (its row reads "Começa
// dd/mm"). A description that calls it just "no due date", or "not started yet", tells an agent the
// wrong thing about such a task. Every text that describes the group has to say both halves.
const BOTH_HALVES =
  /no start before the end|neither with a start before the end/;
const WRONG = [
  /have not started yet/,
  /starts after today and has no due date/,
];

const ROOT = new URL("../", import.meta.url).pathname;

function check(where: string, text: string): string[] {
  const found: string[] = [];
  if (!BOTH_HALVES.test(text)) found.push(`${where}: says only "no due date"`);
  for (const wrong of WRONG)
    if (wrong.test(text)) found.push(`${where}: ${wrong.source}`);
  return found;
}

describe("noDate is described as no due date and no start in the window", () => {
  // NOTE: the groups are part of the response, so since fazer-ai/projects#1096 the 200 of each route
  // describes them, not the route description.
  test("the REST responses of /views/mine and /views/counts", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the spec as it is
    const doc = await publishedSpec<any>();
    const found = ["mine", "counts"].flatMap((view) =>
      check(
        `GET /v1/views/${view}`,
        doc.paths[`/v1/views/${view}`].get.responses["200"].description,
      ),
    );
    expect(found).toEqual([]);
  });

  test("the MCP descriptions of views_mine and views_counts", () => {
    const found = ["views_mine", "views_counts"].flatMap((name) =>
      check(
        `mcp:${name}`,
        MCP_TOOLS.find((tool) => tool.name === name)?.description ?? "",
      ),
    );
    expect(found).toEqual([]);
  });

  test("docs/api.md and docs/mcp.md", async () => {
    const found: string[] = [];
    for (const file of ["docs/api.md", "docs/mcp.md"]) {
      const text = await Bun.file(`${ROOT}${file}`).text();
      for (const line of text.split("\n").filter((l) => /noDate/.test(l)))
        for (const wrong of WRONG)
          if (wrong.test(line)) found.push(`${file}: ${wrong.source}`);
      if (!BOTH_HALVES.test(text))
        found.push(`${file}: never says both halves`);
    }
    expect(found).toEqual([]);
  });
});
