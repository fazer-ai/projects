import type { Context as ElysiaContext } from "elysia";
import { type Context, DefaultContext } from "elysia-rate-limit";
import { background } from "@/api/lib/shutdown";

type Headers = Pick<ElysiaContext["set"], "headers">;

// NOTE: #1233 (fullstack-master#939). Every credential request is charged by both IP limiters, the global one and the
// strict one, and each writes its window into the same `RateLimit-*` headers, so the strict one
// overwrites the global one's before a route reads them. `src/app.ts` records the window right after
// each limiter, keyed by the request's `set`, so a route that refuses later (the password budget's
// 429) can tell every IP window the request spent. The deadline is absolute, so a route that ran long
// still compares it with the account's own deadline correctly.
export interface SpentIpWindow {
  deadline: number;
  limit: string;
}

const spent = new WeakMap<Headers, SpentIpWindow[]>();

// NOTE: #1299 (fullstack-master#952). A limiter's store that keeps, per key, the exact time its
// window resets, as the `increment` of the library's public `Context` returns it. `RateLimit-Reset`
// is already rounded up to whole seconds, so a deadline rebuilt from it can land up to a second
// late and name the wrong window. The counting itself is the library's own `DefaultContext`.
// Bounded like it: past `maxSize` keys the oldest written is dropped, and its window falls back to
// the header.
export class DeadlineContext implements Context {
  private readonly counts: DefaultContext;
  private readonly deadlines = new Map<string, number>();

  constructor(private readonly maxSize = 5000) {
    this.counts = new DefaultContext(maxSize);
  }

  init(options: Parameters<Context["init"]>[0]): void {
    this.counts.init(options);
  }

  // NOTE: #1299 (fullstack-master#952). The library's own promise goes back untouched. The item is
  // the store's live counter, and an await of its own here let a request counted a moment later
  // raise it before the plugin read it, which turned the last request allowed into a 429. The
  // deadline is taken on the side.
  increment(key: string, duration?: number, requestTime?: number) {
    const counted = this.counts.increment(key, duration, requestTime);
    background(
      counted.then((item) => {
        this.deadlines.delete(key);
        this.deadlines.set(key, item.nextReset.getTime());
        if (this.deadlines.size > this.maxSize) {
          const oldest = this.deadlines.keys().next().value;
          if (oldest !== undefined) this.deadlines.delete(oldest);
        }
      }),
    );
    return counted;
  }

  decrement(key: string) {
    return this.counts.decrement(key);
  }

  reset(key?: string) {
    if (key === undefined) this.deadlines.clear();
    else this.deadlines.delete(key);
    return this.counts.reset(key);
  }

  kill() {
    this.deadlines.clear();
    return this.counts.kill();
  }

  deadlineOf(key: string): number | undefined {
    return this.deadlines.get(key);
  }
}

// NOTE: #1299 (fullstack-master#952). One limiter as the recorder sees it (an IP one, or the
// per-person or per-key one, which the same credential request can spend): its budget, its store
// and the very `generator` it keys with, so the key looked up is the one the limiter counted.
export interface IpLimiterWindow {
  max: number;
  context: DeadlineContext;
  key: (
    request: Request,
    server: { requestIP?: unknown } | null,
  ) => string | Promise<string>;
}

function headerWindow(set: Headers): SpentIpWindow | null {
  const reset = Number(set.headers["RateLimit-Reset"]);
  if (
    String(set.headers["RateLimit-Remaining"]) !== "0" ||
    !Number.isFinite(reset)
  )
    return null;
  return {
    deadline: Date.now() + reset * 1000,
    limit: String(set.headers["RateLimit-Limit"]),
  };
}

// NOTE: a limiter that skipped the request leaves the previous one's headers, whose budget is not
// this limiter's (`src/config.ts` keeps the budgets distinct), so it records nothing.
// NOTE: #1299. One hook can stand for several limiters that write their headers one after the other
// (the per-key and the per-person ones, which a request spends one or the other of): the budget in
// the headers says which of them wrote last, and `src/config.ts` keeps the budgets distinct.
export function recordSpentIpWindow(...limiters: IpLimiterWindow[]) {
  return async ({
    set,
    request,
    server,
  }: {
    set: Headers;
    request: Request;
    server: { requestIP?: unknown } | null;
  }): Promise<void> => {
    const windows = spent.get(set) ?? [];
    spent.set(set, windows);
    const fromHeader = headerWindow(set);
    const limiter = limiters.find(
      (candidate) => fromHeader?.limit === String(candidate.max),
    );
    if (!fromHeader || !limiter) return;
    const exact = limiter.context.deadlineOf(
      await limiter.key(request, server),
    );
    windows.push({
      deadline: exact ?? fromHeader.deadline,
      limit: fromHeader.limit,
    });
  };
}

// NOTE: the windows this request spent, or, where nothing recorded them (an app that mounts a
// limiter without `recordSpentIpWindow`), the one its headers carry now.
export function spentIpWindows(set: Headers): SpentIpWindow[] {
  const windows = spent.get(set);
  if (windows) return windows;
  const window = headerWindow(set);
  return window ? [window] : [];
}
