// NOTE: The instant the API reads "now" at for everything calendar-relative: `today` in a filter,
// the Today/Upcoming buckets, `hoje`/`amanhã` in a task's dates. One place, so a request never mixes
// two readings of the clock, and so the integration suite can pin "22:00 in São Paulo" by replacing
// `clock.now` and every one of those answers follows.
export const clock = {
  now: (): Temporal.Instant => Temporal.Now.instant(),
};
