import { expect, test } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#654 (Codex r8 on #1015). The reporter's membership is read at the mail
// handoff, after the reply or the resolution committed: a lookup that fails is an email that did not
// go, never an error of the request that would make a retry store the reply again.
let fail = true;
await stubModule("@/api/lib/cross-org", {
  instanceTransaction: async (fn: (tx: unknown) => unknown) => {
    if (fail) throw new Error("statement timeout");
    return fn({
      bugReport: {
        findUnique: async () => ({ orgId: 2n, reporterId: 3n }),
      },
      organizationMember: { findFirst: async () => null },
    });
  },
});
const { reporterStillMember } = await import(
  "@/api/features/bug-reports/bug-reports.service"
);

test("a membership lookup that fails answers unknown instead of throwing", async () => {
  fail = true;
  expect(await reporterStillMember(12n)).toBe("unknown");
});

test("a reporter no longer in the organization is not a member", async () => {
  fail = false;
  expect(await reporterStillMember(12n)).toBe(false);
});
