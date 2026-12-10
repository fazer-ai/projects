// A stand-in for the API server in component tests: `globalThis.fetch` answered from a table of
// routes, with every request recorded (method, path, JSON body and headers) so a test can assert
// what was written, and that each write carried its own Idempotency-Key. A request whose signal is
// aborted rejects the way `fetch` does, before it is recorded or once its handler answers.

export interface FakeCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}

export interface FakeReply {
  status: number;
  body: unknown;
}

export function reply(status: number, body: unknown): FakeReply {
  return { status, body };
}

// NOTE: a response whose body stops halfway: the status and headers arrive, then the connection
// drops while the client reads the body (#66). A handler returns it as is. Eden resolves `{ error }`
// when nobody answers (a handler that throws), but REJECTS on this one.
export function cutMidBody(status: number, body: unknown): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, Math.max(1, bytes.length >> 1)));
        controller.error(new TypeError("network error"));
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

type Handler = (call: FakeCall) => unknown | Promise<unknown>;

function isReply(value: unknown): value is FakeReply {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    "body" in value &&
    Object.keys(value).length === 2
  );
}

// NOTE: keys are "METHOD /path" with `:param` segments, e.g. "POST /api/v1/tasks/:id/complete".
const FAKE_API_DELAY_MS = Number(process.env.FAKE_API_DELAY_MS ?? 0) || 0;
let delayMs = FAKE_API_DELAY_MS;
// NOTE: how much later the fake answers now: the env's `FAKE_API_DELAY_MS`, or what a test asked for
// with `answerLater` (#400).
export function fakeApiDelayMs(): number {
  return delayMs;
}
// NOTE: a test about slow answers runs slow on every machine, CI included, rather than only under
// the env var; the returned function puts the env's delay back.
export function answerLater(ms: number): () => void {
  delayMs = Math.max(ms, FAKE_API_DELAY_MS);
  return () => {
    delayMs = FAKE_API_DELAY_MS;
  };
}
// NOTE: the calls of the fake installed last that are still out: a test waits on none being out
// before it counts reads, instead of on a delay a slow runner outlasts (#400). Per install, so a
// call a test left hanging on purpose never holds a later test.
let out = { count: 0 };
export function fakeCallsInFlight(): number {
  return out.count;
}

export function installFakeApi(routes: Record<string, Handler>) {
  const calls: FakeCall[] = [];
  const original = globalThis.fetch;
  const mine = { count: 0 };
  out = mine;
  const table = Object.entries(routes).map(([key, handler]) => {
    const [method, pattern] = key.split(" ") as [string, string];
    const re = new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, "[^/]+")}$`);
    return { method, re, handler };
  });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      "http://localhost",
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const raw = init?.body;
    const call: FakeCall = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body: typeof raw === "string" && raw !== "" ? JSON.parse(raw) : undefined,
      headers: { ...((init?.headers as Record<string, string>) ?? {}) },
    };
    calls.push(call);
    mine.count += 1;
    try {
      const route = table.find(
        (r) => r.method === method && r.re.test(url.pathname),
      );
      // NOTE: `FAKE_API_DELAY_MS` answers every call that much later, to reproduce a slow runner
      // locally: a test that holds only while the answers come at once fails under it (#390).
      if (delayMs > 0)
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      const result = route
        ? await route.handler(call)
        : reply(404, { error: "Not found" });
      init?.signal?.throwIfAborted();
      if (result instanceof Response) return result;
      const { status, body } = isReply(result)
        ? result
        : { status: 200, body: result };
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    } finally {
      mine.count -= 1;
    }
  }) as typeof fetch;
  return {
    calls,
    writes: () => calls.filter((c) => c.method !== "GET"),
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
