import { describe, expect, test } from "bun:test";
import { runUrl } from "@/../scripts/lib/run-url";

describe("runUrl", () => {
  test("the run link uses the run number on the Forgejo and the run id on GitHub", () => {
    const env = {
      GITHUB_SERVER_URL: "https://h",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "9001",
      GITHUB_RUN_NUMBER: "12",
    };
    expect(runUrl("https://h/api/v1", env)).toBe(
      "https://h/o/r/actions/runs/12",
    );
    expect(runUrl("https://api.github.com", env)).toBe(
      "https://h/o/r/actions/runs/9001",
    );
  });
});
