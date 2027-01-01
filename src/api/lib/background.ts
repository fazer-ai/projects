import { outOfRequest } from "@/api/lib/request-scope";

// NOTE: fazer-ai/projects#471. Work the app starts past a response and does not wait for (a refused
// answer's ending, `endLater` in the reviews service). It is kept here until it settles, so what
// must not overlap it can wait for it first: the integration suite's reset between tests, whose
// TRUNCATE otherwise meets that work inside its transaction and one of them ends as a deadlock.
const running = new Set<Promise<void>>();

// NOTE: `work` runs on the next turn of the event loop, past the caller's own transaction and out of the
// request that started it (an error it reports names no route, src/api/lib/request-scope.ts), and its
// failure is the caller's to handle (`work` catches and logs): nothing here rethrows.
export function inBackground(work: () => Promise<void>): void {
  const task: Promise<void> = new Promise<void>((resolve) => {
    setImmediate(resolve);
  })
    .then(() => outOfRequest(work))
    .finally(() => {
      running.delete(task);
    });
  running.add(task);
}

// NOTE: until nothing is left, including what the work settling meanwhile started in turn.
export async function backgroundSettled(): Promise<void> {
  while (running.size > 0) await Promise.allSettled([...running]);
}

// NOTE: work a request already started and does not await (a promise, not a thunk), kept in the same
// set so `backgroundSettled` and a graceful shutdown (src/api/lib/shutdown.ts) wait for it too. Its
// failure is the caller's to handle, as with `inBackground`.
export function track(work: Promise<unknown>): void {
  const task: Promise<void> = work.then(
    () => {},
    () => {},
  );
  const tracked = task.finally(() => {
    running.delete(tracked);
  });
  running.add(tracked);
}

// NOTE: how many tasks have not settled yet, which a graceful shutdown waits on like a request in flight.
export const pendingBackground = (): number => running.size;
