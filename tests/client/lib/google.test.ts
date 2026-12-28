/// <reference lib="dom" />

import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { loadGsiScript } from "@/client/lib/google";

// NOTE: fazer-ai/projects#1063. A script tag whose load failed never fires again, so the retry of the
// Google button (the only way in on /setup without passwords) has to get a fresh tag, not wait on the
// dead one until the timeout. happy-dom refuses to load a script and fires `error` on the tag.
describe("loadGsiScript", () => {
  const appended: Node[] = [];
  const append = spyOn(document.head, "appendChild");

  afterEach(() => {
    appended.length = 0;
    for (const tag of document.querySelectorAll("script")) tag.remove();
  });
  // NOTE: the spy outlives the file otherwise, and the next one to watch the head gets this one with
  // its calls.
  afterAll(() => append.mockRestore());

  test("a load that failed removes its tag, and the next load appends a fresh one", async () => {
    append.mockImplementation(function (this: HTMLHeadElement, node) {
      appended.push(node);
      return HTMLElement.prototype.appendChild.call(this, node);
    } as typeof document.head.appendChild);

    await expect(loadGsiScript()).rejects.toThrow(
      "Failed to load Google Identity Services script",
    );
    expect(appended).toHaveLength(1);
    expect(appended[0]?.isConnected).toBe(false);

    await expect(loadGsiScript()).rejects.toThrow();
    expect(appended).toHaveLength(2);
    expect(appended[1]).not.toBe(appended[0] as Node);
  });
});
