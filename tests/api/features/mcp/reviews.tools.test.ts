import { describe, expect, test } from "bun:test";
import type { Principal } from "@/api/lib/auth";
import { mockUser, setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { REVIEW_TOOLS } = await import("@/api/features/mcp/tools/reviews");
const { ReviewRuleError } = await import(
  "@/api/features/tasks/reviews/reviews.rules"
);
const { isTransientDatabaseError } = await import("@/api/lib/errors");

// NOTE: fazer-ai/projects#260, Codex r11 on #262. `task_review_request` turns the approver's handle
// into an id, and a handle nobody has is the refusal an unknown id gets. Only that: the lookup
// used to sit under a catch that answered `review_unknown_approver` for whatever it threw, so a
// database that dropped the connection read as "no such person" (`unprocessable`, which a caller
// does not retry) and not as `unavailable`.
describe("task_review_request resolves the approver's handle", () => {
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
    scopes: ["write"],
    keyId: 10n,
    orgId: 1n,
  };
  const tool = REVIEW_TOOLS.find((one) => one.name === "task_review_request");
  const request = (findMany: () => Promise<unknown>) =>
    (
      tool as unknown as {
        handler: (args: unknown, context: unknown) => Promise<object>;
      }
    ).handler(
      { taskId: "1", approverHandle: "@ninguem" },
      {
        principal,
        client: { user: { findMany } },
        changes: [],
        prepared: { id: 1n, before: {} },
      },
    );

  test("a handle nobody has is the unknown approver", async () => {
    const error = await request(async () => []).catch((thrown) => thrown);
    expect(error).toBeInstanceOf(ReviewRuleError);
    expect((error as { rule: string }).rule).toBe("review_unknown_approver");
  });

  test("a database that fails during the lookup is not: its error goes up as it is", async () => {
    const lost = Object.assign(new Error("Database error. Code: `57P01`"), {
      code: "P2039",
      meta: { driverAdapterError: { cause: { originalCode: "57P01" } } },
    });
    const error = await request(async () => {
      throw lost;
    }).catch((thrown) => thrown);
    expect(error).toBe(lost);
    expect(isTransientDatabaseError(error)).toBe(true);
  });

  test("nor is a programming error in the lookup", async () => {
    const bug = new TypeError("x is not a function");
    const error = await request(async () => {
      throw bug;
    }).catch((thrown) => thrown);
    expect(error).toBe(bug);
  });
});
