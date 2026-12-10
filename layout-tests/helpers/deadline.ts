import { test as bunTest } from "bun:test";
import type { Browser } from "playwright";

// NOTE: fullstack#794, ported in #1144. When a test runs past Bun's per-test timeout, Bun ends it by killing every child
// process of the test process, not only what that test spawned (measured on Bun 1.4.4: a process
// spawned in `beforeAll` is SIGTERMed). In the layout check that is the shared Chromium and the
// layout servers, so one slow test failed every test after it with "browser has been closed"
// (the template's nightly of 10/12/2026, fullstack#786). Each test here gets its own deadline, which fires before
// Bun's: it closes what the test opened (its contexts in the shared browser and any browser it
// launched itself), so the pending Playwright call rejects and the test fails on its own, and Bun's
// timeout, set `GRACE_MS` later, is only the backstop for a body that ignores all of that.
export const DEFAULT_DEADLINE_MS = 30_000;
export const GRACE_MS = 20_000;
// NOTE: how long the deadline waits for the body to unwind (its `finally` blocks) after closing
// what it opened, and for each close, so a stuck browser cannot hold the deadline itself.
const SETTLE_MS = 5_000;

export type DeadlineScope = {
  // NOTE: read at the start of each test, since the file launches it in `beforeAll`.
  shared: () => Browser | undefined;
  // NOTE: the browsers the running test launched itself; `owns` adds one.
  owned: Set<Browser>;
};

export function deadlineScope(shared: () => Browser | undefined) {
  const scope: DeadlineScope = { shared, owned: new Set() };
  return {
    scope,
    owns: async (launch: Promise<Browser>) => {
      const launched = await launch;
      scope.owned.add(launched);
      return launched;
    },
  };
}

function settled(work: Promise<unknown>) {
  return Promise.race([
    work.then(
      () => undefined,
      () => undefined,
    ),
    Bun.sleep(SETTLE_MS),
  ]);
}

export function withDeadline(
  body: () => unknown,
  ms: number,
  scope: DeadlineScope,
): () => Promise<void> {
  return async () => {
    const shared = scope.shared();
    const before = new Set(shared?.isConnected() ? shared.contexts() : []);
    scope.owned.clear();
    const run = Promise.resolve().then(body);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), ms);
    });
    try {
      const first = await Promise.race([
        run.then(() => "done" as const),
        expired,
      ]);
      if (first === "done") return;
    } finally {
      clearTimeout(timer);
    }
    // NOTE: the body is still running; its rejection, once the closes below reach it, is expected.
    run.catch(() => {});
    const opened = shared?.isConnected()
      ? shared.contexts().filter((context) => !before.has(context))
      : [];
    await settled(
      Promise.allSettled([
        ...opened.map((context) => context.close()),
        ...[...scope.owned].map((browser) => browser.close()),
      ]),
    );
    scope.owned.clear();
    await settled(run);
    throw new Error(
      `the test ran past its ${ms} ms deadline: the contexts it opened and the browsers it launched were closed, so the tests after it keep the shared browser and the layout servers (fullstack#794)`,
    );
  };
}

type Body = () => unknown;
type DeadlineTest = (name: string, body: Body, ms?: number) => void;

// NOTE: the `test` of a layout file, with the deadline above. `ms` is the test's own budget, what
// the file used to hand Bun; Bun gets `ms + GRACE_MS`.
export function deadlineTest(
  scope: DeadlineScope,
): DeadlineTest & { skipIf: (condition: boolean) => DeadlineTest } {
  const wrap =
    (register: typeof bunTest): DeadlineTest =>
    (name, body, ms = DEFAULT_DEADLINE_MS) =>
      register(name, withDeadline(body, ms, scope), ms + GRACE_MS);
  return Object.assign(wrap(bunTest), {
    skipIf: (condition: boolean) =>
      wrap(bunTest.skipIf(condition) as typeof bunTest),
  });
}
