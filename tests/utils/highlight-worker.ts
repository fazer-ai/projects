import {
  type HighlightRequest,
  type HighlightResponse,
  type HighlightRuntime,
  type HighlightWorkerLike,
  setHighlightRuntime,
} from "@/client/lib/highlightWorker";

// NOTE: fazer-ai/projects#304. The highlighter's worker as the unit suite runs it. By default it answers
// on the test's own thread, a task later, with the same `answerHighlight` the worker module calls: a
// real Bun worker holds a heap of its own with highlight.js in it (measured under `bun test --coverage`:
// about 55 MB for the first, about 17 MB for each one alive), which the whole suite would carry for a
// component that only needs the colors. A test about the thread itself (the C# a grammar takes seconds
// over, the worker module) starts the real worker with `startHighlightWorker` and terminates it. The
// deadline never fires on its own (no test waits on a clock, docs/testing.md); a test that needs it
// passes its own `afterDeadline` and fires it. The preload installs this runtime; a file that installs
// another puts this one back with `restoreHighlightRuntime` after each test.
const WORKER_SOURCE = new URL(
  "../../src/client/lib/highlight.worker.ts",
  import.meta.url,
).href;

export function startHighlightWorker(): Worker & HighlightWorkerLike {
  const worker = new Worker(WORKER_SOURCE);
  (worker as unknown as { unref(): void }).unref();
  return worker as Worker & HighlightWorkerLike;
}

function inThreadWorker(): HighlightWorkerLike {
  let stopped = false;
  const worker: HighlightWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(request: HighlightRequest) {
      void import("@/client/lib/highlight").then(({ answerHighlight }) => {
        setTimeout(() => {
          if (stopped) return;
          const data: HighlightResponse = answerHighlight(request);
          worker.onmessage?.({ data });
        }, 0);
      });
    },
    terminate() {
      stopped = true;
    },
  };
  // NOTE: says `ready` a task later, as the real worker does once its module has loaded.
  setTimeout(() => {
    if (!stopped) worker.onmessage?.({ data: { ready: true } });
  }, 0);
  return worker;
}

export function testHighlightRuntime(
  overrides: Partial<HighlightRuntime> = {},
): HighlightRuntime {
  return {
    createWorker: inThreadWorker,
    afterDeadline: () => () => {},
    afterStartupLimit: () => () => {},
    ...overrides,
  };
}

export function restoreHighlightRuntime() {
  setHighlightRuntime(testHighlightRuntime());
}
