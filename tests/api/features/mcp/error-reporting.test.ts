import { expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import type { Principal } from "@/api/lib/auth";
import { collectErrorEvents } from "@/tests/utils/error-events";
import { mockUser, setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { AccountGoneError } = await import("@/api/lib/errors");
const { callTool } = await import("@/api/features/mcp/mcp.server");
const { defineTool, McpToolError } = await import(
  "@/api/features/mcp/tools/define"
);

const principal: Principal = {
  user: {
    id: mockUser.id,
    handle: mockUser.handle,
    name: mockUser.name,
    email: mockUser.email,
    kind: mockUser.kind,
    role: mockUser.role,
    timezone: mockUser.timezone,
    ownerId: null,
    googlePictureUrl: null,
    photoId: null,
  },
  via: "MCP",
  scopes: ["read"],
  keyId: 10n,
  orgId: 1n,
};

async function failing(error: unknown) {
  const collected = await collectErrorEvents();
  const tool = defineTool({
    name: "fake_failing",
    description: "fails",
    mode: "read",
    scope: "read",
    input: Type.Object({}),
    handler: async () => {
      throw error;
    },
  });
  const result = await callTool([tool], "fake_failing", {}, principal);
  return { result, events: await collected.stop() };
}

test("a tool that breaks is one event, tagged with the MCP route and the tool", async () => {
  const { result, events } = await failing(new Error("list failed: Ana"));
  expect(result.structuredContent).toMatchObject({ code: "internal" });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    tags: { path: "/api/mcp", tool: "fake_failing" },
    exception: { values: [{ value: "list failed: (withheld)" }] },
  });
});

test("a refusal, an account that is gone and a database briefly away are answers", async () => {
  for (const error of [
    new McpToolError("not_found", "no such task"),
    new AccountGoneError(),
    Object.assign(new Error("away"), {
      name: "PrismaClientKnownRequestError",
      code: "P1001",
    }),
  ]) {
    const { result, events } = await failing(error);
    expect(result.isError).toBe(true);
    expect(events).toHaveLength(0);
  }
});
