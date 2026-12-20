import type { HighlightedLines, Language } from "@/client/lib/codeLanguage";

// NOTE: fazer-ai/projects#304. The page's side of the highlighter's worker (`highlight.worker.ts`).
// The counts in `highlightFits` and `HIGHLIGHT_MAX_SEGMENTS` bound how much a highlight produces,
// never how long one regex runs: INI over 24 lines of 900 `a.` takes about 5 s while every count stays
// small, as C# over 900 short words did until highlight.js 11.13 (Codex r1 on #324,
// fazer-ai/projects#1322). So highlight.js never runs on the page's thread. Requests go to one worker,
// one at a time; the one that does not answer within `HIGHLIGHT_DEADLINE_MS` has its worker
// terminated, which is the only way to stop a regex already running, and comes back `tooLarge`. The
// next request starts a fresh worker. A worker that cannot start or fails to load comes back `failed`,
// and the text stays plain. The deadline counts from the worker's `ready`, never from its creation: on
// a cold or slow connection the download alone can pass it, and a one-line snippet came back
// `tooLarge` (Codex r12 on #324). The load itself has its own, longer limit, `HIGHLIGHT_STARTUP_MS`,
// past which the request is `failed`.

export interface HighlightRequest {
  id: number;
  text: string;
  language: Language;
}

export type HighlightResponse =
  | { id: number; lines: HighlightedLines | null }
  | { id: number; failed: true }
  | { ready: true };

export type HighlightOutcome =
  | { status: "done"; lines: HighlightedLines }
  | { status: "tooLarge" | "failed" };

// NOTE: measured on a loaded machine, 128 Ki characters of TypeScript highlight in about 15 ms and a
// 128 Ki minified line in about 65 ms; the deadline leaves a slow phone and the worker's first load
// well inside it, and the INI input above (about 5 s) well outside.
export const HIGHLIGHT_DEADLINE_MS = 2000;

// NOTE: how long the worker's script may take to download and start. A network that slow, or a load that
// never ends without an `error` event, leaves the text plain instead of holding every later request.
export const HIGHLIGHT_STARTUP_MS = 30_000;

// NOTE: build.ts bundles the worker on its own and defines its hashed name here; Bun's dev server does
// not, and `/highlight-worker.js` is the route that builds it on demand in development (`src/app.ts`).
// Never under the CDN: a worker script must be same-origin, and `worker-src` is `'self'`.
declare const __HIGHLIGHT_WORKER_URL__: string | undefined;
export const HIGHLIGHT_WORKER_URL =
  typeof __HIGHLIGHT_WORKER_URL__ === "string"
    ? __HIGHLIGHT_WORKER_URL__
    : "/highlight-worker.js";

export interface HighlightWorkerLike {
  postMessage(request: HighlightRequest): void;
  terminate(): void;
  onmessage: ((event: { data: HighlightResponse }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

// NOTE: a test seam: the worker and the two limits. A test hands in its own worker and fires a limit
// itself, so no test waits on a clock (docs/testing.md).
export interface HighlightRuntime {
  createWorker: () => HighlightWorkerLike;
  afterDeadline: (expire: () => void) => () => void;
  afterStartupLimit: (expire: () => void) => () => void;
}

const browserRuntime: HighlightRuntime = {
  createWorker: () =>
    new Worker(HIGHLIGHT_WORKER_URL) as unknown as HighlightWorkerLike,
  afterDeadline: (expire) => {
    const timer = setTimeout(expire, HIGHLIGHT_DEADLINE_MS);
    return () => clearTimeout(timer);
  },
  afterStartupLimit: (expire) => {
    const timer = setTimeout(expire, HIGHLIGHT_STARTUP_MS);
    return () => clearTimeout(timer);
  },
};

interface Job {
  request: HighlightRequest;
  settle: (outcome: HighlightOutcome) => void;
}

let runtime = browserRuntime;
let worker: HighlightWorkerLike | null = null;
// NOTE: whether the current worker has said `ready`; until then the running request waits under the
// startup limit, and its deadline starts with the `ready`.
let workerReady = false;
let queue: Job[] = [];
let running: { job: Job; cancelDeadline: () => void } | null = null;
let nextId = 1;

export function setHighlightRuntime(next: HighlightRuntime | null) {
  stopWorker();
  running?.cancelDeadline();
  running = null;
  queue = [];
  runtime = next ?? browserRuntime;
}

function stopWorker() {
  worker?.terminate();
  worker = null;
  workerReady = false;
}

function armDeadline(job: Job) {
  return runtime.afterDeadline(() => {
    if (running?.job !== job) return;
    stopWorker();
    finish({ status: "tooLarge" });
  });
}

function armStartupLimit(job: Job) {
  return runtime.afterStartupLimit(() => {
    // NOTE: a limit that fires after the worker said ready (its cancel raced the timer) is stale.
    if (running?.job !== job || workerReady) return;
    stopWorker();
    finish({ status: "failed" });
  });
}

// NOTE: settles the running request. Each caller has checked that its event is about that request.
function finish(outcome: HighlightOutcome) {
  const done = running;
  if (!done) return;
  done.cancelDeadline();
  running = null;
  done.job.settle(outcome);
  pump();
}

function startWorker(): HighlightWorkerLike {
  const started = runtime.createWorker();
  started.onmessage = ({ data }) => {
    if ("ready" in data) {
      if (worker !== started || workerReady) return;
      workerReady = true;
      if (running) {
        running.cancelDeadline();
        running.cancelDeadline = armDeadline(running.job);
      }
      return;
    }
    if (data.id !== running?.job.request.id) return;
    finish(
      "failed" in data
        ? { status: "failed" }
        : data.lines
          ? { status: "done", lines: data.lines }
          : { status: "tooLarge" },
    );
  };
  // NOTE: a worker already replaced (terminated past a deadline) speaks for nothing on the page; its
  // answers carry ids no request is waiting for.
  started.onerror = () => {
    if (worker !== started) return;
    stopWorker();
    finish({ status: "failed" });
  };
  return started;
}

function pump() {
  if (running) return;
  const job = queue.shift();
  if (!job) return;
  try {
    worker ??= startWorker();
  } catch {
    job.settle({ status: "failed" });
    pump();
    return;
  }
  running = {
    job,
    cancelDeadline: workerReady ? armDeadline(job) : armStartupLimit(job),
  };
  worker.postMessage(job.request);
}

// NOTE: highlights `text` off the page's thread. `cancel` drops a request still waiting its turn; one
// already running is left to answer or to meet the deadline, and its answer is ignored by the caller.
export function highlightInWorker(
  text: string,
  language: Language,
): { result: Promise<HighlightOutcome>; cancel: () => void } {
  let settle: (outcome: HighlightOutcome) => void = () => {};
  const result = new Promise<HighlightOutcome>((resolve) => {
    settle = resolve;
  });
  const job: Job = { request: { id: nextId++, text, language }, settle };
  queue.push(job);
  pump();
  return {
    result,
    cancel: () => {
      queue = queue.filter((waiting) => waiting !== job);
    },
  };
}
