import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { BugReportContextSchema } from "@/api/features/bug-reports/bug-reports.schemas";

type Node = {
  default?: unknown;
  properties?: Record<string, Node>;
  items?: Node;
};

// NOTE: only a field's own schema counts. `t.Integer` keeps a default inside the string branch of its
// `anyOf`, which the normalization never fills (a missing width is still refused).
function fieldsWithDefault(schema: Node, path = "context"): string[] {
  const own = "default" in schema ? [path] : [];
  const fields = Object.entries(schema.properties ?? {}).flatMap(
    ([key, value]) => fieldsWithDefault(value, `${path}.${key}`),
  );
  const items = schema.items
    ? fieldsWithDefault(schema.items, `${path}[]`)
    : [];
  return [...own, ...fields, ...items];
}

const echo = new Elysia().post("/", ({ body }) => body, {
  body: BugReportContextSchema,
});

function post(body: unknown) {
  return echo.handle(
    new Request("http://localhost/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("bug report context schema (#595)", () => {
  test("no field carries a default for Elysia's normalization to fill in", () => {
    expect(fieldsWithDefault(BugReportContextSchema)).toEqual([]);
  });

  test("a field the client leaves out stays out, and an incomplete theme is refused", async () => {
    const empty = await post({
      viewport: { width: 1, height: 1, pixelRatio: 1 },
    });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({
      viewport: { width: 1, height: 1, pixelRatio: 1 },
    });

    const theme = await post({ theme: { choice: "auto" } });
    expect(theme.status).toBe(422);

    const outside = await post({ density: "huge" });
    expect(outside.status).toBe(422);

    const sent = await post({ density: "comfortable", displayMode: "browser" });
    expect(await sent.json()).toEqual({
      density: "comfortable",
      displayMode: "browser",
    });
  });
});
