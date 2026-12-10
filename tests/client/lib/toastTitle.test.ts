import { describe, expect, test } from "bun:test";
import { TOAST_TITLE_MAX, toastTitle } from "@/client/lib/toastTitle";

// NOTE: fazer-ai/projects#479. The title an undo toast names, whole up to the limit and cut past it.
describe("toastTitle", () => {
  test("a short title goes in whole", () => {
    expect(toastTitle("Pagar o DAS")).toBe("Pagar o DAS");
  });

  test("a title at the limit is not cut", () => {
    const title = "a".repeat(TOAST_TITLE_MAX);
    expect(toastTitle(title)).toBe(title);
  });

  test("a title past the limit is cut to the limit, ellipsis included", () => {
    const shown = toastTitle("a".repeat(TOAST_TITLE_MAX + 1));
    expect(Array.from(shown)).toHaveLength(TOAST_TITLE_MAX);
    expect(shown.endsWith("…")).toBe(true);
  });

  test("the cut never splits an emoji", () => {
    const title = `${"a".repeat(TOAST_TITLE_MAX - 2)}👩‍💻👩‍💻👩‍💻`;
    expect(toastTitle(title)).toBe(`${"a".repeat(TOAST_TITLE_MAX - 2)}👩‍💻…`);
  });

  test("line breaks and runs of spaces read as one space", () => {
    expect(toastTitle("  Pagar\n\no   DAS ")).toBe("Pagar o DAS");
  });

  test("no space is left before the ellipsis", () => {
    const title = `${"a".repeat(TOAST_TITLE_MAX - 2)} bbbb`;
    expect(toastTitle(title)).toBe(`${"a".repeat(TOAST_TITLE_MAX - 2)}…`);
  });
});
