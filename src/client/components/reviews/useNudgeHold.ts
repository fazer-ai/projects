import { useReachedAtWith } from "@/client/hooks/useReachedAt";
import { useNudgeHeldUntil } from "@/client/lib/nudgeHolds";
import type { ReachScheduler } from "@/client/lib/reachScheduler";

// NOTE: whether "Cobrar" is held because the approver already heard today, one rule for every
// place that offers it (the task panel and the notification). Held while the read on screen says
// so (`serverTold`, until `serverUntil`) or while the request is held by a nudge's answer or its
// refusal (`nudgeHolds`, which no read releases), until the later of the two instants, the start
// of the approver's next day, when `expiry`, the schedule of whatever shows it, reads it again,
// once for every hold that lets go at that instant (Codex r9).
export function useNudgeHold(
  reviewId: string | null | undefined,
  serverTold: boolean,
  serverUntil: string | null,
  expiry: ReachScheduler,
): boolean {
  const held = useNudgeHeldUntil(reviewId);
  const read = serverTold ? serverUntil : null;
  const until = held !== null && (read === null || held > read) ? held : read;
  const lifted = useReachedAtWith(expiry, until);
  return (held !== null || serverTold) && !lifted;
}
