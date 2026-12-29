// NOTE: fazer-ai/projects#843 (docs/attachments.md, "The notice before it is full"). The shares of an
// organization's storage limit its owners and admins are told of, fixed: nobody tunes them. Shared by
// the API, which writes the notices, and the screens, which color the bar and show the banner.
export const STORAGE_THRESHOLDS = [80, 95, 100] as const;

export type StorageThreshold = (typeof STORAGE_THRESHOLDS)[number];

export const STORAGE_WARNING_PERCENT = 80;
export const STORAGE_CRITICAL_PERCENT = 95;

// NOTE: how far below a threshold the use has to fall before that threshold is told again.
export const STORAGE_REARM_POINTS = 5;

// NOTE: the highest threshold the use has reached, 0 for none. In whole bytes, never on a rounded
// percentage: 79.6% reads "80%" on the screen and has not reached 80.
export function storageThresholdOf(
  used: bigint | number,
  allowed: bigint | number,
): StorageThreshold | 0 {
  if (BigInt(allowed) <= 0n) return 0;
  const reached = STORAGE_THRESHOLDS.filter((threshold) =>
    atLeast(used, allowed, threshold),
  );
  return reached.at(-1) ?? 0;
}

function atLeast(
  used: bigint | number,
  allowed: bigint | number,
  percent: number,
): boolean {
  return BigInt(used) * 100n >= BigInt(allowed) * BigInt(percent);
}

// NOTE: told as 100% because a file was refused, with room still left for a smaller one: "full" would
// contradict the numbers next to it.
export function storageDidNotFit(notice: {
  threshold: number;
  usedBytes: number;
  allowedBytes: number;
}): boolean {
  return notice.threshold >= 100 && notice.usedBytes < notice.allowedBytes;
}

// NOTE: what stays told of `told` with the use where it is now: a threshold the use fell more than
// `STORAGE_REARM_POINTS` below is told again the next time it is reached.
export function storageStillTold(
  told: number,
  used: bigint | number,
  allowed: bigint | number,
): StorageThreshold | 0 {
  const kept = STORAGE_THRESHOLDS.filter(
    (threshold) =>
      threshold <= told &&
      atLeast(used, allowed, threshold - STORAGE_REARM_POINTS),
  );
  return kept.at(-1) ?? 0;
}
