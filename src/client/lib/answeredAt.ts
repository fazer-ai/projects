// NOTE: fazer-ai/projects#1002 (Codex r1 on #1006). When an answer's headers arrived, on
// `performance.now()`: the treaty resolves only once it has read the body too, so a reset the headers
// name is counted from here, not from when a slow body finished.
const arrivals = new WeakMap<Response, number>();

// NOTE: called by the app's fetcher (src/client/lib/api.ts) as the headers arrive, on the Response the
// treaty returns: its `onResponse` gets a clone (Codex r2 on #1006).
export function markAnswered(response: Response): void {
  if (!arrivals.has(response)) arrivals.set(response, performance.now());
}

// NOTE: the instant marked for this answer, or now for one nothing marked.
export function answeredAt(response: Response | undefined): number {
  return (response && arrivals.get(response)) ?? performance.now();
}
