import { expect, test } from "bun:test";

// NOTE: Codex r2 on #510. A page served over plain http outside localhost has no
// `crypto.randomUUID`: the offline cache still loads, or the app does not start at all.
test("the offline cache loads where crypto.randomUUID does not exist", async () => {
  // NOTE: an own property over the prototype's method, deleted after: assigning back would leave an
  // own property behind, and later files that swap `randomUUID` would meet it.
  Object.defineProperty(crypto, "randomUUID", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    // NOTE: a fresh copy of the module, loaded with no `randomUUID` (the query keeps it apart from the
    // one other files import).
    const fresh = "@/client/lib/offlineCache?insecure-context";
    const cache = (await import(
      fresh
    )) as typeof import("@/client/lib/offlineCache");
    expect(typeof cache.offlineCaching).toBe("function");
  } finally {
    delete (crypto as { randomUUID?: unknown }).randomUUID;
  }
  expect(typeof crypto.randomUUID).toBe("function");
  expect(Object.hasOwn(crypto, "randomUUID")).toBe(false);
});
