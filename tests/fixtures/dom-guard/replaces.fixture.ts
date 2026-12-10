import { test } from "bun:test";

// NOTE: Run by tests/utils/dom-guard.test.ts: a stand-in getter left in place of happy-dom's own.
test("a stand-in getter left in place", () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 500,
  });
});
