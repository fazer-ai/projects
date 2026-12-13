import { expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const app = (await import("@/app")).default;

// NOTE: fazer-ai/projects#1173, ported from the template (fullstack-master#809), which took it from the hub
// (fazer-ai/fazer-ai-hub#619). Elysia reads the source of every hook to decide what each route parses,
// and a global hook that hands its whole context on (to a helper, or through a rest parameter) makes
// it parse the body of EVERY route. A route that reads the raw `Request` itself, as `/api/mcp`, the
// agent plugin's git route and the photo and import uploads do, then gets an empty stream: on the hub
// every MCP call answered 400 "Parse error: Invalid JSON". The hooks of the root app must leave the
// body alone; integration-tests/raw-body.test.ts drives the same failure through a real call, and
// biome-plugins/no-hook-whole-context.grit refuses the hook before it gets here.
test("the root app's hooks do not make every route parse its body", () => {
  const { inference } = app as unknown as { inference: { body: boolean } };
  expect(inference.body).toBe(false);
});
