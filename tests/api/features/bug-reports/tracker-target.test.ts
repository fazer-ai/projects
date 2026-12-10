import { expect, test } from "bun:test";
import { trackerTarget } from "@/api/features/bug-reports/destinations.service";

// NOTE: fazer-ai/projects#654 (Codex r9 on #1015). The target an issue attempt is recorded under is a
// digest: the tracker's API URL may carry a credential, and its configuration is encrypted, so no
// plain copy of it lands on the report. The lookup only compares two targets.
test("an issue attempt's target is a digest that carries nothing of the URL", () => {
  const cfg = {
    provider: "forgejo" as const,
    apiUrl: "https://git.example.com/SECRET-PATH/api/v1",
    repo: "acme/app",
  };
  const target = trackerTarget(cfg);
  expect(target).toMatch(/^[0-9a-f]{64}$/);
  expect(target).not.toContain("SECRET");
  expect(trackerTarget({ ...cfg })).toBe(target);
  expect(trackerTarget({ ...cfg, repo: "acme/other" })).not.toBe(target);
});
