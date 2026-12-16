import { beforeEach, expect, test } from "bun:test";
import {
  mockPasswordFailureCount,
  mockPasswordFailureFindFirst,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { addressSubject, checkPasswordWithinBudget, PASSWORD_FAILURES_PER_DAY } =
  await import("@/api/features/auth/password-budget.service");

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

beforeEach(() => {
  resetPrismaMocks();
});

// NOTE: #1198 (fullstack-master#920). A prune runs on its own connection, takes no account lock and has a later clock than the
// check, so it can delete the failure at the edge of the check's day between two of the check's
// statements. A real database cannot be made to interleave at that exact point, so the table here is
// a list the reads filter, and the edge failure leaves it right after the check's first read of the
// day window. Whether the day is full and where its edge sits have to come from that one read; read
// apart, the edge came back missing and the 429 advertised a whole day.
test("a prune that takes the day's edge failure during the check never makes the 429 advertise a whole day", async () => {
  const now = new Date();
  const edge = new Date(now.getTime() - DAY + 30 * 1000);
  let rows = [
    edge,
    ...Array.from(
      { length: PASSWORD_FAILURES_PER_DAY - 1 },
      () => new Date(now.getTime() - 2 * 60 * MINUTE),
    ),
  ];
  let pruned = false;
  const inWindow = (args: unknown) => {
    const gt = (args as { where: { createdAt: { gt: Date } } }).where.createdAt
      .gt;
    return { gt, kept: rows.filter((at) => at.getTime() > gt.getTime()) };
  };
  const afterRead = (gt: Date) => {
    if (!pruned && gt.getTime() === now.getTime() - DAY) {
      pruned = true;
      rows = rows.filter((at) => at !== edge);
    }
  };
  mockPasswordFailureCount.mockImplementation(async (args?: unknown) => {
    const { gt, kept } = inWindow(args);
    afterRead(gt);
    return kept.length;
  });
  mockPasswordFailureFindFirst.mockImplementation(async (args?: unknown) => {
    const { gt, kept } = inWindow(args);
    afterRead(gt);
    const skip = (args as { skip?: number }).skip ?? 0;
    const at = kept.sort((a, b) => b.getTime() - a.getTime())[skip];
    return at ? { createdAt: at } : null;
  });

  const answer = await checkPasswordWithinBudget(
    addressSubject("edge@example.com"),
    "wrong-password-123",
    null,
    now,
  );

  expect(pruned).toBe(true);
  expect(answer).toEqual({
    outcome: "limited",
    wait: { retryAfterSeconds: 30, limit: PASSWORD_FAILURES_PER_DAY },
  });
});
