// The low-level, domain-free primitives every task write is built on. Neither one knows anything
// about tasks, completion, dates or any other business concept: that lives in `taskMutations.ts`,
// the ONE module built on top of these two that every component and hook calls (round 31 review,
// team decision: task writes are centralized in one module, not spread across whichever component
// happens to issue one). Kept as a separate file because both primitives are genuinely generic
// (a per-key promise chain, a way to fuse two identical in-flight calls into one) and reusable
// beyond tasks if this template ever needs the same shape elsewhere.

// One promise chain PER KEY, MODULE-LEVEL rather than owned by any single component or hook
// instance: two different callers writing the SAME task at once (a row's checkbox, its own open
// panel's Complete button) must never reach the server out of order, and a `useRef` is scoped to
// one component instance's lifetime and cannot serialize against a DIFFERENT instance (rounds
// 25-28 review history: each fix serialized one caller's writes against itself, never against the
// other caller, until this became module-level).
const chains = new Map<string, Promise<unknown>>();

// One counter PER TASK, bumped every time ANY write for that task is actually enqueued (round 31
// review, finding 1): `fuse`'s own value-based key ("same patch content") cannot tell "a genuine
// double click, nothing happened in between" from "the user picked 1, then 2, then 1 again" -- the
// third pick's key is byte-identical to the first's, but a DIFFERENT write (2) was issued in
// between, so joining it to the FIRST pick's already-in-flight request drops it entirely: the
// second write still reaches the server, after the joined one, and wins. Reading this counter is
// how `fuse` tells the two situations apart (see the NOTE there).
const generations = new Map<string, number>();

export function currentGeneration(taskId: string): number {
  return generations.get(taskId) ?? 0;
}

// NOTE: `.catch(() => {})` BEFORE storing the chained promise, not after: a bare `run.finally(...)`
// (or leaving `run` itself unstored) would leave a rejected promise dangling as an unhandled
// rejection once nothing else reads it. The caller's own returned `run` still rejects when `action`
// does; only the copy kept here to chain the NEXT write off of is swallowed.
// NOTE: other keys the same thing was written under, whose writes still on their way go first: a task
// created offline is written under its temporary id until its create replays, and under the real id
// after (Codex r102 on #438). Set by the module that knows those ids.
let aliasesOf: (key: string) => readonly string[] = () => [];
export function setKeyAliases(of: (key: string) => readonly string[]): void {
  aliasesOf = of;
}

function priorOf(key: string): Promise<unknown> {
  const own = chains.get(key) ?? Promise.resolve();
  const others = aliasesOf(key).flatMap((alias) => {
    const chain = chains.get(alias);
    return chain ? [chain] : [];
  });
  return others.length === 0 ? own : Promise.all([own, ...others]);
}

// NOTE: fazer-ai/projects#1677. The writes of each key still on their way, each as whether it went
// through: the chains swallow a failure, and a merge has to know of one it waited for. A merge is not
// one of them, since a failed one leaves no older text behind.
const onTheirWay = new Map<string, Set<Promise<boolean>>>();

function track(key: string, run: Promise<unknown>): void {
  const writes = onTheirWay.get(key) ?? new Set();
  const settle = (went: boolean) => {
    writes.delete(outcome);
    if (writes.size === 0 && onTheirWay.get(key) === writes)
      onTheirWay.delete(key);
    return went;
  };
  const outcome: Promise<boolean> = run.then(
    () => settle(true),
    () => settle(false),
  );
  onTheirWay.set(key, writes.add(outcome));
}

// NOTE: whether a write of the key on its way now fails, known once they all settle.
export async function anyAheadFails(key: string): Promise<boolean> {
  const ahead = [key, ...aliasesOf(key)].flatMap((k) => [
    ...(onTheirWay.get(k) ?? []),
  ]);
  return (await Promise.all(ahead)).includes(false);
}

export function enqueueForTask<T>(
  taskId: string,
  action: () => Promise<T>,
): Promise<T> {
  generations.set(taskId, currentGeneration(taskId) + 1);
  const prior = priorOf(taskId);
  const run = prior.catch(() => {}).then(action);
  track(taskId, run);
  chains.set(
    taskId,
    run.catch(() => {}),
  );
  return run;
}

// NOTE: fazer-ai/projects#1341. One write that belongs to several tasks (a merge): it goes behind the
// writes of every one of them, and the next write of any goes behind it. It takes its place in all the
// chains at once, so two such writes over the same tasks never wait for each other.
export function enqueueForTasks<T>(
  taskIds: readonly string[],
  action: () => Promise<T>,
): Promise<T> {
  const run = Promise.all(taskIds.map(priorOf)).then(action);
  const settled = run.catch(() => {});
  for (const id of taskIds) {
    generations.set(id, currentGeneration(id) + 1);
    chains.set(id, settled);
  }
  return run;
}

// NOTE: resolves once every write queued under `key` so far has settled, success or failure (the
// stored chain already swallows rejections, see `enqueueForTask`).
export function settledFor(key: string): Promise<void> {
  return priorOf(key).then(() => {});
}

// NOTE: how many writes queued under a key are still on their way, and whether the last one queued
// went through. Both are about writes in flight: the count drops back to nothing as they settle, and
// the outcome is only read by a write queued while another was pending (`enqueueUnlessAheadFails`).
const pendingCounts = new Map<string, number>();
const lastWent = new Map<string, Promise<boolean>>();

export class AheadFailedError extends Error {
  constructor() {
    super("A write queued ahead of this one failed, so this one was not sent");
    this.name = "AheadFailedError";
  }
}

// NOTE: `enqueueForTask` for a write planned on the result of the ones pending ahead of it: when one
// of those did not go through, this one is not sent and fails with `AheadFailedError`. A write
// queued with nothing pending ahead runs whatever happened before it.
export function enqueueUnlessAheadFails<T>(
  key: string,
  action: () => Promise<T>,
): Promise<T> {
  const plannedOnPending = (pendingCounts.get(key) ?? 0) > 0;
  const aheadWent = lastWent.get(key) ?? Promise.resolve(true);
  pendingCounts.set(key, (pendingCounts.get(key) ?? 0) + 1);
  const run = enqueueForTask(key, async () => {
    if (plannedOnPending && !(await aheadWent)) throw new AheadFailedError();
    return action();
  });
  lastWent.set(
    key,
    run.then(
      () => true,
      () => false,
    ),
  );
  const done = () => {
    const left = (pendingCounts.get(key) ?? 1) - 1;
    if (left > 0) pendingCounts.set(key, left);
    else pendingCounts.delete(key);
  };
  run.then(done, done);
  return run;
}

// NOTE: resolves once no write queued with `enqueueUnlessAheadFails` under a key starting with
// `prefix` is on its way, including one queued while this waited.
export async function pendingSettled(prefix: string): Promise<void> {
  for (;;) {
    const keys = [...pendingCounts.keys()].filter((key) =>
      key.startsWith(prefix),
    );
    if (keys.length === 0) return;
    await Promise.all(keys.map(settledFor));
  }
}

// An identical intent issued while one is already running joins THAT promise instead of running a
// second time: two clicks a millisecond apart -- from the SAME or a DIFFERENT caller -- produce
// exactly one request, not two independently racing for the same effect (round 31 review: the
// completion key/lock added in round 29 stopped two callers from each rolling a recurring task, but
// still let both reach the server as two genuinely separate requests racing on the wire).
//
// NOTE: an existing in-flight entry only qualifies when NO write for this task has been enqueued
// since it was created (its recorded `generation` still matches the task's current one) -- round 31
// review, finding 1. Without this, a value-based key alone treats "the same value, chosen again
// later" as the SAME intent as an old still-pending one, silently folding a genuinely NEW write
// (the user's actual final choice) into a stale promise while a DIFFERENT intervening write reaches
// the server after it and wins.
const inFlight = new Map<
  string,
  { promise: Promise<unknown>; generation: number }
>();

export function fuse<T>(
  taskId: string,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const existing = inFlight.get(key);
  if (existing && existing.generation === currentGeneration(taskId)) {
    return existing.promise as Promise<T>;
  }
  // NOTE: `run()` is what calls `enqueueForTask` (directly, or through it), which bumps the
  // generation SYNCHRONOUSLY as part of this same call -- reading it right after is reading the
  // generation this exact write was enqueued under, not a later one.
  const promise = run();
  const generation = currentGeneration(taskId);
  inFlight.set(key, { promise, generation });
  const clear = () => {
    if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
  };
  promise.then(clear, clear);
  return promise;
}

// NOTE: test-only. Every map here is module-level by design (see the NOTEs above), which means
// they also persist across every test in the same process, not just the ones in one file (docs/
// testing.md's documented `mock.module` cross-file leak is the same shape of bug, for a different
// kind of shared state). Test fixtures reuse the same few task ids (`makeTask()`'s default "1"), and
// several tests deliberately leave a write PENDING at the end (a `deferred<Task>()` never resolved,
// to assert an in-flight state) -- without resetting this between tests, that pending write stays
// queued forever and silently wedges every LATER test's own write for the same id. Call from
// `taskMutations.ts`'s own `resetTaskMutationsForTests`, never directly: a test resetting only this
// module and not the guards layered on top of it in `taskMutations.ts` would leave THOSE stale.
export function resetTaskWriteQueueForTests(): void {
  chains.clear();
  onTheirWay.clear();
  inFlight.clear();
  generations.clear();
  pendingCounts.clear();
  lastWent.clear();
}
