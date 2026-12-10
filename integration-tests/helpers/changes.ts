import { prisma } from "@/tests/utils/integration-db";

const { CHANGES_VISIBILITY_DELAY_MS, visibilityCutoff } = await import(
  "@/api/features/core/activity/activity.service"
);

// NOTE: `/changes` shows a row only once the DATABASE says it is older than
// `CHANGES_VISIBILITY_DELAY_MS` (`created_at < cutoff`, the cutoff read by `visibilityCutoff`). A test
// that wants to read its own activity, or to prove one stays hidden, used to sleep the window plus
// 200 ms on the test process's clock and hope the database agreed; under load it once did not, and a
// feed read came back empty (#126). This waits for the same predicate the feed applies, against the
// same cutoff: every activity written so far is older than it. A sleep is a guess about the runner
// (helpers/concurrency.ts); this is the condition.
//
// The cutoff has to be the feed's own value, not `now() - window` recomputed here (fazer-ai/projects#167).
// `visibilityCutoff` hands the database's clock back as a JS `Date`, which keeps milliseconds only, and
// `created_at` is stored to the millisecond; `now()` in SQL keeps microseconds. Waiting on the SQL form
// said "settled" as soon as `now() - window` passed a row's `created_at` by a few microseconds, and a
// feed read in that same millisecond truncated its cutoff back to the row's own millisecond and left
// it out: measured, 1 run in 16 of changes.user-entity.test.ts, cutoff and `created_at` both
// 15:17:12.613. A cutoff the feed reads later is never smaller than the one this saw, since both come
// from the same clock through the same truncation, so a row older than this one is visible to it.
// `readCutoff` is there for the test that pins this contract with a cutoff it chooses; every other
// caller takes the feed's.
export async function settleChanges(
  timeoutMs = 15_000,
  readCutoff: () => Promise<Date> = visibilityCutoff,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const cutoff = await readCutoff();
    const [row] = await prisma.$queryRaw<Array<{ pending: number }>>`
      SELECT count(*)::int AS pending FROM activities WHERE created_at >= ${cutoff}
    `;
    if ((row?.pending ?? 0) === 0) return;
    if (Date.now() > deadline) {
      throw new Error(
        `${row?.pending} activities still inside the ${CHANGES_VISIBILITY_DELAY_MS} ms visibility window after ${timeoutMs} ms`,
      );
    }
    await Bun.sleep(50);
  }
}

// NOTE: what a feed test calls before reading its own activity. Waiting the window out in real time
// (`settleChanges` above) cost about two seconds a call, 70 calls and some 160 s of every run of
// the suite, spent idle. This moves every activity still inside the window back by more than the
// window, so the feed's next cutoff is past it, and then confirms it with `settleChanges` on the
// feed's own cutoff, which returns at once unless a row it could not reach (one written by a
// transaction still open) is still inside. Only `created_at` moves and the feed orders by id, so
// what the feed shows, and in what order, is what the real wait would have shown. The window
// itself, rows becoming visible by time alone, is covered with the real wait where it is the
// subject: changes.settle.test.ts and the window tests in activity.test.ts. Anything else that
// compares an activity's `created_at` with another row's timestamp (the dispatcher's "late"
// subscription in notifications.dispatcher.ts does) sees the activity older than it is, so a test
// of that waits with `settleChanges` instead.
export async function ageChanges(): Promise<void> {
  const cutoff = await visibilityCutoff();
  await prisma.$executeRaw`
    UPDATE activities
    SET created_at = created_at - make_interval(secs => ${(CHANGES_VISIBILITY_DELAY_MS + 1000) / 1000}::float8)
    WHERE created_at >= ${cutoff}
  `;
  await settleChanges();
}
