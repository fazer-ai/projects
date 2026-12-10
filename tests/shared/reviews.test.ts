import { describe, expect, test } from "bun:test";
import {
  defaultOnApprove,
  isReviewOnApprove,
  REVIEW_ON_APPROVE,
} from "@/shared/reviews";

// NOTE: fazer-ai/projects#336. The default when a request does not say what approving does, one
// reading for the API and the screen that preselects it.
describe("what approving does by default", () => {
  test("back to whoever asks when they are one of the assignees, as a person", () => {
    expect(defaultOnApprove(1n, [1n])).toBe("return");
    expect(defaultOnApprove("1", ["3", "1"])).toBe("return");
  });

  test("complete for anyone else, and on a task nobody is assigned to", () => {
    expect(defaultOnApprove(1n, [2n])).toBe("complete");
    expect(defaultOnApprove("1", [])).toBe("complete");
    expect(defaultOnApprove<string | undefined>(undefined, ["1"])).toBe(
      "complete",
    );
  });

  test("only the two values are what approving does", () => {
    expect([...REVIEW_ON_APPROVE]).toEqual(["complete", "return"]);
    for (const value of REVIEW_ON_APPROVE) {
      expect(isReviewOnApprove(value)).toBe(true);
    }
    for (const value of ["", "finish", "COMPLETE", null, undefined, 1]) {
      expect(isReviewOnApprove(value)).toBe(false);
    }
  });
});
