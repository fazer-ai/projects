import type { LivePace } from "@/client/lib/livePacer";

// NOTE: a pace with no ceiling to speak of, for tests that act and wait for the reread after each
// action, more of them in a row than `LIVE_PACE` lets go at once (fazer-ai/projects#288), and that
// are not about the pace; `TasksLiveBurst.test.tsx` and `livePacer.test.ts` are.
export const UNPACED: LivePace = {
  burst: 1000,
  refillMs: 1,
  rateLimitedMs: 1000,
};
