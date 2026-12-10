import { test } from "bun:test";

// NOTE: Run by tests/utils/dom-guard.test.ts. What ProjectPage.test.tsx did before #151: a stand-in
// for `clientWidth` taken away with `delete`, which took happy-dom's own getter with it.
test("a stand-in deleted instead of put back", () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 500,
  });
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  (globalThis as { leaksFixtureRan?: boolean }).leaksFixtureRan = true;
});
