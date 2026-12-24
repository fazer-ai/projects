import { afterEach, describe, expect, test } from "bun:test";
import {
  resetOfflineQueueForTests,
  resolveTemporaryIdForTests,
} from "@/client/lib/offlineQueue";
import {
  TOAST_TITLE_MAX,
  toastTask,
  toastTitle,
} from "@/client/lib/toastTitle";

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

  test("a caller with more room sets its own limit", () => {
    const title = "a".repeat(TOAST_TITLE_MAX + 10);
    expect(toastTitle(title, TOAST_TITLE_MAX + 10)).toBe(title);
    expect(toastTitle(title, TOAST_TITLE_MAX + 9)).toHaveLength(
      TOAST_TITLE_MAX + 9,
    );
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

// NOTE: fazer-ai/projects#1361.
describe("toastTask", () => {
  afterEach(() => resetOfflineQueueForTests());

  test("a task is named by number and title, and by the title alone until it has a number", () => {
    const waiting = { id: "offline-k1", title: "Sem rede" };
    expect(toastTask({ id: "12", title: "Pagar o DAS" })).toBe(
      "#12 “Pagar o DAS”",
    );
    expect(toastTask(waiting)).toBe("“Sem rede”");
    resolveTemporaryIdForTests("offline-k1", "99");
    expect(toastTask(waiting)).toBe("#99 “Sem rede”");
  });
});
