import { afterEach, describe, expect, test } from "bun:test";
import {
  type HighlightRequest,
  type HighlightResponse,
  type HighlightWorkerLike,
  highlightInWorker,
  setHighlightRuntime,
} from "@/client/lib/highlightWorker";
import {
  restoreHighlightRuntime,
  startHighlightWorker,
} from "@/tests/utils/highlight-worker";

// NOTE: fazer-ai/projects#304. The page's side of the highlighter's worker, over a fake worker that
// answers when the test says and a deadline the test fires itself: one request at a time, the one past
// the deadline terminated and `tooLarge`, the next on a fresh worker.

afterEach(() => restoreHighlightRuntime());

// NOTE: by default it says `ready` as the first request reaches it, as a worker already loaded does; one
// built with `announcesReady: false` stays loading until the test calls `ready()`.
class FakeWorker implements HighlightWorkerLike {
  posted: HighlightRequest[] = [];
  terminated = false;
  onmessage: ((event: { data: HighlightResponse }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(private announcesReady = true) {}
  postMessage(request: HighlightRequest) {
    this.posted.push(request);
    if (this.announcesReady) {
      this.announcesReady = false;
      this.ready();
    }
  }
  ready() {
    this.onmessage?.({ data: { ready: true } });
  }
  terminate() {
    this.terminated = true;
  }
  answer(response: HighlightResponse) {
    this.onmessage?.({ data: response });
  }
}

function fakeRuntime({ announcesReady = true } = {}) {
  const workers: FakeWorker[] = [];
  const deadlines: { expire: () => void; cancelled: boolean }[] = [];
  const startups: { expire: () => void; cancelled: boolean }[] = [];
  const limit =
    (into: { expire: () => void; cancelled: boolean }[]) =>
    (expire: () => void) => {
      const entry = { expire, cancelled: false };
      into.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };
  setHighlightRuntime({
    createWorker: () => {
      const worker = new FakeWorker(announcesReady);
      workers.push(worker);
      return worker;
    },
    afterDeadline: limit(deadlines),
    afterStartupLimit: limit(startups),
  });
  return { workers, deadlines, startups };
}

const LINES = [[{ text: "const", tone: "keyword" as const }]];

describe("highlightInWorker", () => {
  test("one request at a time: the next is posted only after the first answers", async () => {
    const { workers, deadlines } = fakeRuntime();
    const first = highlightInWorker("const a", "typescript");
    const second = highlightInWorker("b = 1", "python");
    const [worker] = workers;
    if (!worker) throw new Error("no worker");
    expect(worker.posted.map((request) => request.text)).toEqual(["const a"]);
    worker.answer({ id: worker.posted[0]?.id ?? 0, lines: LINES });
    expect(await first.result).toEqual({ status: "done", lines: LINES });
    expect(deadlines[0]?.cancelled).toBe(true);
    expect(worker.posted.map((request) => request.language)).toEqual([
      "typescript",
      "python",
    ]);
    worker.answer({ id: worker.posted[1]?.id ?? 0, lines: null });
    expect(await second.result).toEqual({ status: "tooLarge" });
    expect(workers).toHaveLength(1);
  });

  test("past the deadline the worker is terminated, the request is tooLarge, and the next starts a new worker", async () => {
    const { workers, deadlines } = fakeRuntime();
    const slow = highlightInWorker("a ".repeat(900), "csharp");
    const next = highlightInWorker("x", "go");
    deadlines[0]?.expire();
    expect(await slow.result).toEqual({ status: "tooLarge" });
    expect(workers[0]?.terminated).toBe(true);
    expect(workers).toHaveLength(2);
    const fresh = workers[1];
    expect(fresh?.posted.map((request) => request.text)).toEqual(["x"]);
    // NOTE: a late answer from the terminated worker changes nothing.
    workers[0]?.answer({ id: workers[0].posted[0]?.id ?? 0, lines: LINES });
    fresh?.answer({ id: fresh.posted[0]?.id ?? 0, lines: LINES });
    expect(await next.result).toEqual({ status: "done", lines: LINES });
    expect(fresh?.terminated).toBe(false);
  });

  test("an answer to another request is ignored", async () => {
    const { workers } = fakeRuntime();
    const pending = highlightInWorker("a", "rust");
    const worker = workers[0];
    const id = worker?.posted[0]?.id ?? 0;
    worker?.answer({ id: id + 1, lines: LINES });
    worker?.answer({ id, failed: true });
    expect(await pending.result).toEqual({ status: "failed" });
  });

  test("a worker that fails to load is dropped, and the next request starts another", async () => {
    const { workers, deadlines } = fakeRuntime();
    const broken = highlightInWorker("a", "rust");
    const next = highlightInWorker("b", "rust");
    workers[0]?.onerror?.(new Event("error"));
    expect(await broken.result).toEqual({ status: "failed" });
    expect(workers[0]?.terminated).toBe(true);
    expect(deadlines[0]?.cancelled).toBe(true);
    expect(workers).toHaveLength(2);
    workers[1]?.answer({ id: workers[1].posted[0]?.id ?? 0, lines: LINES });
    expect(await next.result).toEqual({ status: "done", lines: LINES });
  });

  test("a worker that cannot be created fails that request and still serves the next", async () => {
    let calls = 0;
    const worker = new FakeWorker();
    setHighlightRuntime({
      createWorker: () => {
        calls += 1;
        if (calls === 1) throw new Error("blocked");
        return worker;
      },
      afterDeadline: () => () => {},
      afterStartupLimit: () => () => {},
    });
    const blocked = highlightInWorker("a", "lua");
    const next = highlightInWorker("b", "lua");
    expect(await blocked.result).toEqual({ status: "failed" });
    worker.answer({ id: worker.posted[0]?.id ?? 0, lines: LINES });
    expect(await next.result).toEqual({ status: "done", lines: LINES });
  });

  test("cancel drops a request still waiting its turn", async () => {
    const { workers } = fakeRuntime();
    const first = highlightInWorker("a", "sql");
    const dropped = highlightInWorker("b", "sql");
    const third = highlightInWorker("c", "sql");
    dropped.cancel();
    const worker = workers[0];
    worker?.answer({ id: worker.posted[0]?.id ?? 0, lines: LINES });
    await first.result;
    expect(worker?.posted.map((request) => request.text)).toEqual(["a", "c"]);
    worker?.answer({ id: worker.posted[1]?.id ?? 0, lines: LINES });
    expect(await third.result).toEqual({ status: "done", lines: LINES });
  });

  test("a request queued behind one past the deadline still runs when the next worker cannot start", async () => {
    let calls = 0;
    const workers: FakeWorker[] = [];
    let expire = () => {};
    setHighlightRuntime({
      createWorker: () => {
        calls += 1;
        if (calls === 2) throw new Error("blocked");
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
      afterDeadline: (fire) => {
        expire = fire;
        return () => {};
      },
      afterStartupLimit: () => () => {},
    });
    const slow = highlightInWorker("a", "csharp");
    const blocked = highlightInWorker("b", "csharp");
    const last = highlightInWorker("c", "csharp");
    expire();
    expect(await slow.result).toEqual({ status: "tooLarge" });
    expect(await blocked.result).toEqual({ status: "failed" });
    const worker = workers[1];
    expect(worker?.posted.map((request) => request.text)).toEqual(["c"]);
    worker?.answer({ id: worker.posted[0]?.id ?? 0, lines: LINES });
    expect(await last.result).toEqual({ status: "done", lines: LINES });
  });

  test("a deadline that fires after its answer leaves the next request's worker alone", async () => {
    const { workers, deadlines } = fakeRuntime();
    const first = highlightInWorker("a", "ini");
    const second = highlightInWorker("b", "ini");
    const worker = workers[0];
    worker?.answer({ id: worker.posted[0]?.id ?? 0, lines: LINES });
    await first.result;
    deadlines[0]?.expire();
    expect(worker?.terminated).toBe(false);
    worker?.answer({ id: worker.posted[1]?.id ?? 0, lines: LINES });
    expect(await second.result).toEqual({ status: "done", lines: LINES });
  });

  test("an error from a worker already replaced does not touch the one serving now", async () => {
    const { workers, deadlines } = fakeRuntime();
    void highlightInWorker("a", "ini").result;
    const next = highlightInWorker("b", "ini");
    deadlines[0]?.expire();
    workers[0]?.onerror?.(new Event("error"));
    workers[0]?.answer({ id: workers[0].posted[0]?.id ?? 0, lines: LINES });
    expect(workers[1]?.terminated).toBe(false);
    workers[1]?.answer({ id: workers[1].posted[0]?.id ?? 0, lines: LINES });
    expect(await next.result).toEqual({ status: "done", lines: LINES });
  });

  // NOTE: Codex r12 on #324. On a cold or slow connection the worker's download alone passed the 2 s
  // deadline, and a one-line snippet came back `tooLarge` with the note. The deadline counts from the
  // worker's `ready`; the load has its own limit, past which the request is `failed`, not `tooLarge`.
  test("the deadline starts at the worker's ready, not while it loads", async () => {
    const { workers, deadlines, startups } = fakeRuntime({
      announcesReady: false,
    });
    const snippet = highlightInWorker("a", "go");
    expect(deadlines).toHaveLength(0);
    expect(startups).toHaveLength(1);
    workers[0]?.ready();
    expect(startups[0]?.cancelled).toBe(true);
    expect(deadlines).toHaveLength(1);
    startups[0]?.expire();
    expect(workers[0]?.terminated).toBe(false);
    workers[0]?.answer({ id: workers[0].posted[0]?.id ?? 0, lines: LINES });
    expect(await snippet.result).toEqual({ status: "done", lines: LINES });
    const next = highlightInWorker("b", "go");
    expect(deadlines).toHaveLength(2);
    expect(startups).toHaveLength(1);
    workers[0]?.answer({ id: workers[0].posted[1]?.id ?? 0, lines: LINES });
    expect(await next.result).toEqual({ status: "done", lines: LINES });
  });

  test("a worker that never finishes loading fails the request, and the next starts another", async () => {
    const { workers, deadlines, startups } = fakeRuntime({
      announcesReady: false,
    });
    const stuck = highlightInWorker("a", "go");
    const next = highlightInWorker("b", "go");
    startups[0]?.expire();
    expect(await stuck.result).toEqual({ status: "failed" });
    expect(workers[0]?.terminated).toBe(true);
    expect(deadlines).toHaveLength(0);
    expect(workers).toHaveLength(2);
    workers[1]?.ready();
    // NOTE: a late ready from the worker already replaced arms nothing.
    workers[0]?.ready();
    expect(deadlines).toHaveLength(1);
    workers[1]?.answer({ id: workers[1].posted[0]?.id ?? 0, lines: LINES });
    expect(await next.result).toEqual({ status: "done", lines: LINES });
  });

  test("a new runtime starts with nothing queued", () => {
    fakeRuntime();
    void highlightInWorker("a", "ini").result;
    void highlightInWorker("b", "ini").result;
    const { workers } = fakeRuntime();
    void highlightInWorker("c", "ini").result;
    expect(workers[0]?.posted.map((request) => request.text)).toEqual(["c"]);
  });
});

// NOTE: the worker module itself, started by Bun as the browser starts it.
describe("highlight.worker", () => {
  test("says ready once loaded, answers lines, and `failed` when highlight.js throws", async () => {
    const worker = startHighlightWorker();
    const answers: HighlightResponse[] = [];
    const answered = new Promise<void>((resolve) => {
      worker.onmessage = ({ data }) => {
        answers.push(data);
        if (answers.length === 3) resolve();
      };
    });
    worker.postMessage({ id: 1, text: "let a = 1;", language: "javascript" });
    worker.postMessage({
      id: 2,
      text: "a",
      language: "cobol" as HighlightRequest["language"],
    });
    await answered;
    worker.terminate();
    expect(answers[0]).toEqual({ ready: true });
    const first = answers[1];
    expect(first && "id" in first ? first.id : null).toBe(1);
    expect(first && "lines" in first ? first.lines?.[0]?.[0] : null).toEqual({
      text: "let",
      tone: "keyword",
    });
    expect(answers[2]).toEqual({ id: 2, failed: true });
  });
});
