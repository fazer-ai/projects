import { describe, expect, test } from "bun:test";
import { triagePatch } from "@/client/lib/bugReportTriage";

const loaded = {
  status: "resolved" as string,
  internalNote: null,
  issueUrl: "https://git.example.com/o/r/issues/1",
  resolvedVersion: "2.4.0",
};

describe("triagePatch", () => {
  test("a save of the note alone sends only the note, never the loaded status or version", () => {
    expect(
      triagePatch(loaded, {
        status: "resolved",
        internalNote: "Shipped",
        issueUrl: "https://git.example.com/o/r/issues/1",
        resolvedVersion: "2.4.0",
      }),
    ).toEqual({ internalNote: "Shipped" });
  });

  test("each changed field goes, a field cleared to empty included", () => {
    expect(
      triagePatch(loaded, {
        status: "accepted",
        internalNote: "",
        issueUrl: "",
        resolvedVersion: "",
      }),
    ).toEqual({ status: "accepted", issueUrl: "", resolvedVersion: "" });
  });
});
