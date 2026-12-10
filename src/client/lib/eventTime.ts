import { shortDateTime } from "@/client/lib/taskDates";
import { formatRelativeTime } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#384. When an event happened, as every list of events shows it (notifications,
// comments, the activity feed, a recurring task's completions, a person's page): relative up to seven
// days, then the absolute short date, since "3 weeks ago" loses what a date keeps. One rule, so a
// notification and the comment it opens never read differently. Due dates and scheduled times are
// not events and keep their own absolute labels.
export const RELATIVE_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

export function eventTimeLabel(
  at: string,
  locale: string,
  timeZone: string,
  now: number,
): string {
  const instant = new Date(at).getTime();
  const age = now - instant;
  // NOTE: an event has already happened, so one a few seconds ahead of the page's clock (the server's
  // clock ahead of the browser's) reads "now", never "in 5 seconds".
  return Math.abs(age) < RELATIVE_LIMIT_MS
    ? formatRelativeTime(at, locale, Math.max(now, instant))
    : shortDateTime(at, locale, timeZone, new Date(now));
}
