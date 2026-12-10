import { test } from "bun:test";

// NOTE: Run by tests/utils/dom-guard.test.ts: an own copy left on HTMLElement.prototype, which
// shadows the real method inherited from Element.prototype and any later file's stub there.
test("an own copy left on a prototype that had none", () => {
  (
    HTMLElement.prototype as { getBoundingClientRect: () => DOMRect }
  ).getBoundingClientRect = () => ({ width: 32 }) as DOMRect;
});
