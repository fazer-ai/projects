import { beforeEach, expect, test } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#654 (Codex r3 on #1015). Every reporter query names the principal's
// organization itself, besides row-level security, so a deployment that runs without the second
// barrier (RLS_BYPASS_ACCEPTED) never shows a person's reports of one organization in another. The
// client is a recorder: what matters is the predicate each query sends, not what a database answers.
const calls: { op: string; args: unknown }[] = [];
const record =
  (op: string, answer: unknown) =>
  async (args: unknown): Promise<unknown> => {
    calls.push({ op, args });
    return answer;
  };
const fake = {
  bugReport: {
    findMany: record("bugReport.findMany", []),
    findFirst: record("bugReport.findFirst", null),
    deleteMany: record("bugReport.deleteMany", { count: 0 }),
    count: record("bugReport.count", 0),
    fields: {
      reporterReadAt: "reporter_read_at",
      adminReadAt: "admin_read_at",
    },
  },
  bugReportAttachment: {
    findFirst: record("bugReportAttachment.findFirst", null),
  },
};
await stubModule("@/api/lib/prisma", { default: fake });
const service = await import("@/api/features/bug-reports/bug-reports.service");
const { runInOrganization } = await import("@/api/lib/org-context");

beforeEach(() => {
  calls.length = 0;
});

const whereOf = (op: string) =>
  (calls.find((call) => call.op === op)?.args as { where?: unknown })?.where;

test("the reporter's list, report, delete, summary, read mark and image name the organization", async () => {
  await runInOrganization(7n, 3n, async () => {
    await service.listMyReports(3n);
    await service.getMyReport(3n, "12");
    await service.deleteMyReport(3n, "12");
    await service.reporterSummary(3n);
    await service.markReadByReporter(3n, "12");
    await service.getAttachment({ id: 3n, operator: false }, "12", "4");
  });
  expect(calls.map((call) => call.op)).toEqual([
    "bugReport.findMany",
    "bugReport.findFirst",
    "bugReport.deleteMany",
    "bugReport.findFirst",
    "bugReport.count",
    "bugReportAttachment.findFirst",
  ]);
  for (const call of calls) {
    expect((call.args as { where: { orgId: bigint } }).where.orgId).toBe(7n);
  }
  expect(whereOf("bugReport.deleteMany")).toMatchObject({
    id: 12n,
    reporterId: 3n,
    orgId: 7n,
  });
});

test("a reporter query with no organization fails instead of reading every organization", async () => {
  await expect(service.listMyReports(3n)).rejects.toThrow(/no organization/);
  expect(calls).toEqual([]);
});
