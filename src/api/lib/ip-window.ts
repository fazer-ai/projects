import type { Context } from "elysia";

type Headers = Pick<Context["set"], "headers">;

// NOTE: #1233 (fullstack-master#939). Every credential request is charged by both IP limiters, the
// global one and the strict one, and each writes its window into the same `RateLimit-*` headers, so
// the strict one overwrites the global one's before a route reads them. `src/app.ts` records the
// window right after each limiter, keyed by the request's `set`, so a route that refuses later (the
// password budget's 429) can tell every IP window the request spent. The deadline is absolute,
// taken when the limiter wrote it, so a route that ran long still compares it with the account's
// own deadline correctly.
export interface SpentIpWindow {
  deadline: number;
  limit: string;
}

const spent = new WeakMap<Headers, SpentIpWindow[]>();

// NOTE: a limiter that skipped the request leaves the previous one's headers, recorded again a moment
// later, which only ever moves that deadline later.
export function recordSpentIpWindow({ set }: { set: Headers }): void {
  const windows = spent.get(set) ?? [];
  spent.set(set, windows);
  const reset = Number(set.headers["RateLimit-Reset"]);
  if (
    String(set.headers["RateLimit-Remaining"]) !== "0" ||
    !Number.isFinite(reset)
  )
    return;
  windows.push({
    deadline: Date.now() + reset * 1000,
    limit: String(set.headers["RateLimit-Limit"]),
  });
}

// NOTE: the windows this request spent, or, where nothing recorded them (an app that mounts a
// limiter without `recordSpentIpWindow`), the one its headers carry now.
export function spentIpWindows(set: Headers): SpentIpWindow[] {
  const windows = spent.get(set);
  if (windows) return windows;
  const reset = Number(set.headers["RateLimit-Reset"]);
  if (
    String(set.headers["RateLimit-Remaining"]) !== "0" ||
    !Number.isFinite(reset)
  )
    return [];
  return [
    {
      deadline: Date.now() + reset * 1000,
      limit: String(set.headers["RateLimit-Limit"]),
    },
  ];
}
