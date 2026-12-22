import { expect, test } from "bun:test";
import {
  setAnswerStoreForTests,
  setOfflineUser,
} from "@/client/lib/offlineCache";
import { queuedWritesNow, queuePatch } from "@/client/lib/offlineQueue";

// NOTE: one map for everyone, as QueuedWrites.test.tsx's store.
const kept = new Map<string, unknown>([
  [
    "GET /api/v1/tasks/12 ",
    {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "12", title: "Contrato" }),
      savedAt: Date.now(),
    },
  ],
]);
setAnswerStoreForTests({
  get: async (_user, key) => kept.get(key) as never,
  put: async (_user, key, value) => {
    kept.set(key, value);
  },
  drop: async () => kept.clear(),
  list: async (_user, prefix) =>
    [...kept].filter(([key]) => key.startsWith(prefix)) as never,
  remove: async (_user, key) => {
    kept.delete(key);
  },
});

test("a write is left waiting in the offline queue", async () => {
  await setOfflineUser("7");
  await queuePatch("12", { title: "meu" }, "k1");
  expect(queuedWritesNow()).toHaveLength(1);
});
