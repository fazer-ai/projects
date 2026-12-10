import { clock } from "@/api/lib/clock";

const originalNow = clock.now;

// NOTE: `clock` is one per `bun test` process: a file that pins it here and does not call
// `restoreClock` when the test ends hands every later file its date (`today` in GET /me, `amanhã` in
// a task's dates), and the clock guard fails that test (fazer-ai/projects#187).
export function setClock(at: Date): void {
  clock.now = () => Temporal.Instant.fromEpochMilliseconds(at.getTime());
}

export function restoreClock(): void {
  clock.now = originalNow;
}
