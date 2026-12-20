import { afterEach, expect, setSystemTime, test } from "bun:test";
import Elysia from "elysia";
import { type Context, DefaultContext } from "elysia-rate-limit";
import {
  DeadlineContext,
  recordSpentIpWindow,
  spentIpWindows,
} from "@/api/lib/ip-window";
import {
  limiterKey,
  rateLimitMiddleware,
  strictRateLimitMiddleware,
} from "@/api/middlewares/rateLimit";
import { withNativeResponse } from "@/tests/utils/native-response";

afterEach(() => {
  setSystemTime();
});

class KeySpy extends DeadlineContext {
  readonly keys: string[] = [];
  override increment(key: string, duration?: number, requestTime?: number) {
    this.keys.push(key);
    return super.increment(key, duration, requestTime);
  }
}

const recorded = (max: number, context: DeadlineContext) =>
  new Elysia()
    .use(rateLimitMiddleware(max, context))
    .onBeforeHandle(
      { as: "global" },
      recordSpentIpWindow({ max, context, key: limiterKey }),
    )
    .get("/api/windows", ({ set }) => spentIpWindows(set));

// NOTE: #1299 (fullstack-master#952). `RateLimit-Reset` is rounded up to whole seconds, so a window
// rebuilt from it at 0.4 s into its minute reset at 60.4 s instead of 60 s. The recorder reads the
// limiter's own store instead.
test("a spent IP window is recorded with the exact time its limiter resets it", async () => {
  const start = Date.UTC(2026, 11, 19, 12, 0, 0);
  const context = new DeadlineContext();
  const app = recorded(2, context);
  const get = () =>
    app
      .handle(new Request("http://localhost/api/windows"))
      .then((r) => r.json());

  setSystemTime(new Date(start));
  expect(await get()).toEqual([]);
  setSystemTime(new Date(start + 400));
  expect(await get()).toEqual([{ deadline: start + 60_000, limit: "2" }]);
});

// NOTE: #1299 (fullstack-master#952). The recorder looks the window up by `limiterKey`, which has
// to be the key the limiter counted under, or every lookup misses and the window falls back to the
// rounded header. Over a real socket the key comes from the peer address, which `app.handle` never
// has.
test("over a real socket, the recorder looks the window up by the key the limiter counted", async () => {
  await withNativeResponse(async () => {
    const context = new KeySpy();
    const server = recorded(2, context).listen({
      port: 0,
      hostname: "127.0.0.1",
    });
    try {
      const get = () =>
        BunFetch(`http://127.0.0.1:${server.server?.port}/api/windows`).then(
          (r) => r.json() as Promise<{ deadline: number; limit: string }[]>,
        );
      await get();
      await Bun.sleep(5);
      const windows = await get();
      expect(context.keys).toHaveLength(2);
      expect(context.keys[1]).toBe(context.keys[0] as string);
      expect(windows).toEqual([
        {
          deadline: context.deadlineOf(context.keys[1] as string) as number,
          limit: "2",
        },
      ]);
    } finally {
      await server.stop();
    }
  });
});

// NOTE: #1299 (fullstack-master#952). A limiter that skipped the request leaves the previous one's
// headers, and its own store may still hold a window of an earlier credential request from the same
// address. Recording it would pair that window's time with the other limiter's budget.
test("a limiter that skipped the request records no window of its own", async () => {
  const start = Date.UTC(2026, 11, 19, 12, 0, 0);
  const global = new DeadlineContext();
  const strict = new DeadlineContext();
  const app = new Elysia()
    .use(rateLimitMiddleware(2, global))
    .onBeforeHandle(
      { as: "global" },
      recordSpentIpWindow({ max: 2, context: global, key: limiterKey }),
    )
    .use(strictRateLimitMiddleware(1, strict))
    .onBeforeHandle(
      { as: "global" },
      recordSpentIpWindow({ max: 1, context: strict, key: limiterKey }),
    )
    .post("/api/auth/login", () => "ok")
    .get("/api/windows", ({ set }) => spentIpWindows(set));

  setSystemTime(new Date(start));
  await app.handle(
    new Request("http://localhost/api/auth/login", { method: "POST" }),
  );
  setSystemTime(new Date(start + 30_000));
  const windows = await app
    .handle(new Request("http://localhost/api/windows"))
    .then((r) => r.json());
  expect(windows).toEqual([{ deadline: start + 60_000, limit: "2" }]);
});

// NOTE: #1299. The per-key and the per-person limiters share one hook after both, so the hook picks
// the limiter by the budget in the headers and reads that limiter's store.
test("one hook for two limiters records the window of the one that wrote the headers", async () => {
  const start = Date.UTC(2026, 11, 19, 12, 0, 0);
  const global = new DeadlineContext();
  const strict = new DeadlineContext();
  const app = new Elysia()
    .use(rateLimitMiddleware(5, global))
    .use(strictRateLimitMiddleware(1, strict))
    .onBeforeHandle(
      { as: "global" },
      recordSpentIpWindow(
        { max: 5, context: global, key: limiterKey },
        { max: 1, context: strict, key: limiterKey },
      ),
    )
    .post("/api/auth/login", ({ set }) => spentIpWindows(set));

  setSystemTime(new Date(start + 250));
  const windows = await app
    .handle(new Request("http://localhost/api/auth/login", { method: "POST" }))
    .then((r) => r.json());
  expect(windows).toEqual([{ deadline: start + 60_250, limit: "1" }]);
});

// NOTE: #1299 (fullstack-master#952). `DefaultContext.increment` returns the store's own counter,
// which the plugin reads after awaiting it. An await of the wrapper's own let a request counted a
// moment later raise it first, so the last request allowed was refused. The wrapper answers like
// the library's own store.
test("on the last slot, requests in flight get the answers the library's own store gives", async () => {
  const statuses = async (context: Context) => {
    const app = new Elysia()
      .use(rateLimitMiddleware(2, context))
      .get("/api/x", () => "ok");
    const get = () =>
      app.handle(new Request("http://localhost/api/x")).then((r) => r.status);
    await get();
    const first = get();
    await Promise.resolve();
    const second = get();
    return [await first, await second];
  };
  const library = await statuses(new DefaultContext());
  expect(library).toEqual([200, 429]);
  expect(await statuses(new DeadlineContext())).toEqual(library);
});
