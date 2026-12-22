import { expect, test } from "bun:test";
import { canKeepQueue } from "@/client/lib/offlineCache";
import { queuedWritesNow } from "@/client/lib/offlineQueue";

test("the next file starts with an empty queue", () => {
  expect(queuedWritesNow()).toEqual([]);
});

test("and with no store to load one from", () => {
  expect(canKeepQueue()).toBe(false);
});
