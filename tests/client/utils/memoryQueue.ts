import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { act } from "@testing-library/react";
import {
  offlineUser,
  setAnswerStoreForTests,
  setOfflineUser,
} from "@/client/lib/offlineCache";
import {
  dismissWrite,
  hasPendingWrites,
  hasRefusedEdits,
  queuedWritesNow,
  queuePatch,
  replayQueue,
  resetOfflineQueueForTests,
} from "@/client/lib/offlineQueue";
import { type FakeReply, reply } from "./fakeApi";
import { makeTask } from "./taskFixture";

// NOTE: the device's queue of offline writes, in memory: happy-dom has no IndexedDB, and without a
// store the queue keeps nothing.
const kept = new Map<string, unknown>();

export function installMemoryQueue(): void {
  beforeAll(() => {
    setAnswerStoreForTests({
      async get(_user, key) {
        return kept.get(key) as never;
      },
      async put(_user, key, value) {
        kept.set(key, value);
      },
      async drop() {
        kept.clear();
      },
      async list(_user, prefix) {
        return [...kept.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => (a < b ? -1 : 1)) as never;
      },
      async remove(_user, key) {
        kept.delete(key);
      },
    });
  });
  afterEach(() => {
    resetOfflineQueueForTests();
    connected = true;
    refusing = false;
    kept.clear();
    localStorage.clear();
  });
  afterAll(() => setAnswerStoreForTests(null));
}

// NOTE: the route of the fake api a queued edit is sent to: the queue writes the page's origin in the
// address, which is "null" under happy-dom until a file run before moves it. Then the edit goes to
// `PATCH /api/v1/tasks/:id`, so that route answers through `answerIfConnected` too.
export const QUEUED_PATCH = "PATCH /null/api/v1/tasks/:id";

let connected = true;
let refusing = false;

// NOTE: a write's answer while there is no connection: nobody answers. For the fake api's PATCH.
export function answerIfConnected<T>(answer: T): T | FakeReply {
  if (!connected) throw new TypeError("Failed to fetch");
  if (refusing) return reply(409, { error: "x", current: answer });
  return answer;
}

// NOTE: signed in before the test makes its first write, since a sign-in drops the ones on their way.
export async function signInOffline() {
  await setOfflineUser("7");
}

// NOTE: an edit of the task made with no connection, which the queue holds until `reconnect`.
export async function editOffline(id: string, title: string) {
  connected = false;
  if (offlineUser() === null) await signInOffline();
  kept.set(`GET /api/v1/tasks/${id} `, {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(makeTask({ id, title })),
    savedAt: Date.now(),
  });
  await queuePatch(id, { description: "sem o trecho" }, `edit-${id}`);
  expect(hasPendingWrites(id)).toBe(true);
}

export async function reconnect(id: string) {
  connected = true;
  await act(() => replayQueue());
  expect(hasPendingWrites(id)).toBe(false);
}

// NOTE: back online, and the server refuses the edit: someone else changed the task meanwhile.
export async function reconnectRefused(id: string) {
  connected = true;
  refusing = true;
  await act(() => replayQueue());
  refusing = false;
  expect(hasPendingWrites(id)).toBe(false);
  expect(hasRefusedEdits(id)).toBe(true);
}

// NOTE: the person keeps the server's version of the edit it refused.
export async function dismissRefused(id: string) {
  for (const write of queuedWritesNow())
    if (write.taskId === id) await act(() => dismissWrite(write.key));
  expect(hasRefusedEdits(id)).toBe(false);
}
