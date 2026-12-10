import { afterEach, expect, test } from "bun:test";
import { bugReportMailKey } from "@/api/features/bug-reports/bug-reports.service";
import config from "@/config";

// NOTE: fazer-ai/projects#654 (Codex r7 on #1015). A bug report email's idempotency key names the
// installation before the database's own ids, so two installations sharing one Resend account never
// send the same key for different emails.
const publicUrlBefore = config.publicUrl;
afterEach(() => {
  config.publicUrl = publicUrlBefore;
});

test("the same report and message ids in two installations give two keys", () => {
  config.publicUrl = "https://a.example.com";
  const first = bugReportMailKey("message", 5n);
  config.publicUrl = "https://b.example.com";
  const second = bugReportMailKey("message", 5n);
  expect(first).not.toBe(second);
  expect(first).toMatch(/^bug-report-[0-9a-f]{16}-message-5$/);
  config.publicUrl = "https://a.example.com";
  expect(bugReportMailKey("message", 5n)).toBe(first);
});
