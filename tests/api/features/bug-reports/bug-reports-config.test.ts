import { describe, expect, test } from "bun:test";
import { parseBugReportsEnabled } from "@/config";

describe("BUG_REPORTS_ENABLED", () => {
  // NOTE: #656. Off unless a deployment asks for it.
  test("is off by default, in every edition", () => {
    expect(parseBugReportsEnabled(undefined)).toBe(false);
    expect(parseBugReportsEnabled("")).toBe(false);
    expect(parseBugReportsEnabled("  ")).toBe(false);
    expect(parseBugReportsEnabled("false")).toBe(false);
  });

  test("turns on only with an exact true", () => {
    expect(parseBugReportsEnabled("true")).toBe(true);
    expect(parseBugReportsEnabled(" true ")).toBe(true);
  });

  test("a typo fails the boot instead of leaving the feature on", () => {
    expect(() => parseBugReportsEnabled("flase")).toThrow(
      "BUG_REPORTS_ENABLED",
    );
    expect(() => parseBugReportsEnabled("0")).toThrow("BUG_REPORTS_ENABLED");
  });
});
