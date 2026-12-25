// NOTE: fazer-ai/projects#1292. No taller than the room beside the trigger, so on a short window the
// box scrolls instead of leaving the screen. The floor is what the larger of the two sides always
// has: without it, a list filtered down to one row moved to the smaller side and was held there at
// that side's room when it grew back, since a box cut to the room never overflows and so never flips.
export const POPOVER_MAX_HEIGHT =
  "max-h-[max(var(--radix-popover-content-available-height),calc(50dvh-3rem))]";
