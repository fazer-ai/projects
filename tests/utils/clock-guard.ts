import * as bunTest from "bun:test";
import { relative } from "node:path";
import { clock } from "@/api/lib/clock";
import { onTestFileLoad } from "./test-file-load";

const { afterAll, afterEach, beforeEach, jest, mock, setSystemTime } = bunTest;

// NOTE: fazer-ai/projects#155. The clock is one per `bun test` process, like the DOM prototypes
// `guardDomPrototypes` watches: a file that fakes it (`setSystemTime(date)`, `jest.useFakeTimers()`)
// and does not put it back hands every later file a clock that is years off, a clock that does not
// move, or timers that never fire, and the failure names whichever file happens to run next on some
// seed.
//
// Who faked the clock, and where, is recorded as it happens: `setSystemTime`, `useFakeTimers` and
// `useRealTimers` are wrapped (the module export through the preload's own `mock.module("bun:test")`,
// which is why `guardClock` runs before `forbidRawModuleMocks`, and the `jest`/`vi` methods by
// assignment), and each records the file (`Bun.main`) and whether it ran inside a test (a
// `beforeEach`, the test, an `afterEach`) or at file level (a `beforeAll`, an `afterAll`). The owner
// decides what is a leak:
// - faked inside a test and still fake after it: that test fails, naming its file;
// - faked at file level by a file: allowed while that file runs (a `beforeAll`/`afterAll` pair is a
//   legitimate way to fix the clock for a whole file); still fake when the next file loads (a
//   preload's `beforeAll`/`afterAll` run once per process, not per file, measured, so the load is
//   seen through `onTestFileLoad`), it is put back before any code of the next file runs, its
//   `beforeAll` included, and the file that faked it is reported when the process ends, failing no
//   test of the innocent file;
// - still fake when the process ends: put back and reported, naming the owner.
// Since 1.5 Bun itself puts the system time and the timers back between two files, so at a file's load
// this only still finds the API clock.
// The clock is always put back before anything is reported.
//
// Whether the system time is fake is read from the clock itself, so a route the wrappers miss is
// still caught (and blamed on the test that was running): `setSystemTime(date)` freezes `Date.now()`
// at that date (measured on Bun 1.4.2: 0 ms in 30 ms), so a clock that does not move while
// `performance.now()` does is a faked one, whatever date it reads, the present included. If a Bun
// release makes a set time tick, the fixtures in tests/fixtures/clock-guard stop being caught and
// tests/utils/clock-guard.test.ts fails.
//
// The API clock (`clock.now` in src/api/lib/clock.ts, fazer-ai/projects#187) is held to the same rules.
// Tests pin it by assigning `clock.now`, so the property becomes an accessor that records who
// assigned it, the same way the wrappers record `setSystemTime`; whether it is pinned is read from the
// value itself (is it still the real function), so an assignment the accessor did not see (a
// `defineProperty`, a spy) is still caught and put back.
const FROZEN_PROBE_MS = 2;

// NOTE: only asked with fake timers off: they freeze `Date.now()`, `performance.now()` and even
// `Bun.nanoseconds()` (measured), so the probe would never end. The iteration cap is a second stop.
function isFrozen(): boolean {
  const date = Date.now();
  const start = performance.now();
  for (let i = 0; i < 10_000_000; i++) {
    if (Date.now() !== date) return false;
    if (performance.now() - start >= FROZEN_PROBE_MS) break;
  }
  return Date.now() === date;
}

interface Owner {
  file: string;
  inTest: boolean;
}

type ClockApi = {
  setSystemTime?: (now?: number | Date) => unknown;
  useFakeTimers?: (...args: never[]) => unknown;
  useRealTimers?: () => unknown;
};

export function guardClock(): void {
  const name = () => relative(process.cwd(), Bun.main);
  let inTest = false;
  let timeOwner: Owner | null = null;
  let timersOwner: Owner | null = null;
  let appOwner: Owner | null = null;
  const here = (): Owner => ({ file: name(), inTest });

  const TIMERS =
    "fake timers on (jest.useFakeTimers() with no jest.useRealTimers())";
  const TIME =
    "a fake system time (setSystemTime(date) with no setSystemTime())";
  const APP = "the API clock pinned (clock.now replaced and not put back)";
  const realNow = clock.now;
  let appNow = realNow;
  Object.defineProperty(clock, "now", {
    configurable: true,
    enumerable: true,
    get: () => appNow,
    set: (now: typeof realNow) => {
      appNow = now;
      appOwner = now === realNow ? null : here();
    },
  });
  const appPinned = () => clock.now !== realNow;
  const message = (who: string, what: string[], when: string) =>
    `${who} left ${what.join(" and ")} ${when}, which every later test file would see. Put the real clock back where it was faked: the afterEach (or finally) that ends the test, or the afterAll matching the beforeAll.`;
  const atEnd: string[] = [];

  // NOTE: turning fake timers on or off also drops a set system time (measured), so both clear it.
  const track = {
    set(now?: number | Date) {
      timeOwner = now === undefined ? null : here();
    },
    fake() {
      timersOwner = here();
      timeOwner = null;
    },
    real() {
      timersOwner = null;
      timeOwner = null;
    },
  };

  const wrapped = new WeakSet<object>();
  const wrap = (api: ClockApi) => {
    if (wrapped.has(api)) return;
    wrapped.add(api);
    const {
      setSystemTime: set,
      useFakeTimers: fake,
      useRealTimers: real,
    } = api;
    if (set) {
      api.setSystemTime = (now?: number | Date) => {
        track.set(now);
        return set.call(api, now);
      };
    }
    if (fake) {
      api.useFakeTimers = (...args: never[]) => {
        track.fake();
        return fake.apply(api, args);
      };
    }
    if (real) {
      api.useRealTimers = () => {
        track.real();
        return real.call(api);
      };
    }
  };
  // NOTE: the guard's own restore must not go through the wrappers, or it would blame itself.
  const realTimers = jest.useRealTimers.bind(jest);
  wrap(jest as unknown as ClockApi);
  const vi = (bunTest as { vi?: ClockApi }).vi;
  if (vi) wrap(vi);
  mock.module("bun:test", () => ({
    ...bunTest,
    setSystemTime: (now?: number | Date) => {
      track.set(now);
      return now === undefined ? setSystemTime() : setSystemTime(now);
    },
  }));

  // NOTE: puts the real clock back and says what was left fake, and by whom (null for a route the
  // wrappers did not see).
  const restore = () => {
    const left: { what: string; owner: Owner | null }[] = [];
    if (jest.isFakeTimers()) {
      left.push({ what: TIMERS, owner: timersOwner });
      realTimers();
    }
    if (isFrozen()) {
      left.push({ what: TIME, owner: timeOwner });
      setSystemTime();
    }
    if (appPinned()) {
      left.push({ what: APP, owner: appOwner });
      clock.now = realNow;
    }
    timeOwner = null;
    timersOwner = null;
    appOwner = null;
    return left;
  };
  // NOTE: with fake timers on, a system time set under them goes with them, so they have one owner.
  const fakeOwners = (): (Owner | null)[] => [
    ...(jest.isFakeTimers() ? [timersOwner] : isFrozen() ? [timeOwner] : []),
    ...(appPinned() ? [appOwner] : []),
  ];

  // NOTE: what a file's beforeAll/afterAll left fake is put back as the next file loads, before its
  // code and its beforeAll run, and reported when the process ends, failing no test of that file.
  let previous = "";
  onTestFileLoad((path) => {
    for (const { what, owner } of restore()) {
      atEnd.push(message(owner?.file ?? previous, [what], "when it ended"));
    }
    previous = relative(process.cwd(), path);
  });
  beforeEach(() => {
    inTest = true;
  });
  afterEach(() => {
    inTest = false;
    const current = name();
    const owners = fakeOwners();
    // NOTE: a clock the file faked at file level is allowed while the file runs (anything another
    // file faked was put back as this one loaded).
    if (owners.every((owner) => owner && !owner.inTest)) return;
    const what = restore().map((leak) => leak.what);
    throw new Error(message(current, what, "after its test"));
  });
  afterAll(() => {
    for (const { what, owner } of restore()) {
      atEnd.push(message(owner?.file ?? name(), [what], "when it ended"));
    }
    if (atEnd.length > 0) throw new Error(atEnd.join("\n"));
  });
}
