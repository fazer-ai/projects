import { describe, expect, test } from "bun:test";
import { bugReportExcerpt } from "@/api/features/notifications/notifications.service";
import { NOTIFICATION_EVENT_KINDS, offeredKinds } from "@/shared/notifications";

// NOTE: fazer-ai/projects#1251. Who is offered the kind of a new bug report, and what of the report its
// notice shows.

describe("offeredKinds", () => {
  test("only an instance operator is offered new bug reports and bursts of attempts, and nobody any bug report kind while the reports are off", () => {
    const others = NOTIFICATION_EVENT_KINDS.filter(
      (kind) => kind !== "bug_report" && kind !== "auth_burst",
    );
    expect(offeredKinds("ADMIN", { bugReports: true, storage: true })).toEqual([
      ...NOTIFICATION_EVENT_KINDS,
    ]);
    // NOTE: fazer-ai/projects#1374. The news on one's own report is everyone's, while the reports are on.
    expect(others).toContain("bug_report_update");
    const off = others.filter((kind) => kind !== "bug_report_update");
    // NOTE: fazer-ai/projects#1671. Bursts of attempts are an operator's whatever else is on.
    expect(offeredKinds("ADMIN", { bugReports: false, storage: true })).toEqual(
      [...off, "auth_burst"],
    );
    expect(offeredKinds("USER", { bugReports: false, storage: true })).toEqual(
      off,
    );
    expect(offeredKinds("USER", { bugReports: true, storage: true })).toEqual(
      others,
    );
    expect(offeredKinds(null, { bugReports: true, storage: true })).toEqual(
      others,
    );
  });

  // NOTE: fazer-ai/projects#843.
  test("the storage notice is offered only to who gets it", () => {
    const kinds = offeredKinds("USER", { bugReports: true, storage: false });
    expect(kinds).not.toContain("storage_threshold");
    expect([...kinds, "storage_threshold"].toSorted()).toEqual(
      [
        ...offeredKinds("USER", { bugReports: true, storage: true }),
      ].toSorted() as string[],
    );
  });
});

describe("bugReportExcerpt", () => {
  test("is the description on one line", () => {
    expect(bugReportExcerpt("  The save\n\nbutton\tfails  ")).toBe(
      "The save button fails",
    );
  });

  test("is cut at 140 characters with an ellipsis, never inside a character", () => {
    const long = `${"a".repeat(138)}😀😀😀`;
    const cut = bugReportExcerpt(long);
    expect([...cut].length).toBe(140);
    expect(cut).toBe(`${"a".repeat(138)}😀…`);
    expect(bugReportExcerpt("x".repeat(140))).toBe("x".repeat(140));
  });
});
