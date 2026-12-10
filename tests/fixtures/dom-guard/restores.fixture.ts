import { afterEach, beforeEach, expect, test } from "bun:test";

// NOTE: Run by tests/utils/dom-guard.test.ts: a stand-in whose original descriptor is defined back.
const original = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientWidth",
) as PropertyDescriptor;

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 500,
  });
});

afterEach(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", original);
});

test("a stand-in put back when the test ends", () => {
  expect(document.createElement("div").clientWidth).toBe(500);
});
