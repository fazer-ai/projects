// NOTE: fazer-ai/projects#1671, docs/auth.md, "Bursts of attempts". Which attempts of one address make a burst. Pure and in
// memory, one per process: no request waits for it, and a restart only forgets the minutes in progress.

export const ATTEMPT_KINDS = [
  "signup_code",
  "signup",
  "sign_in_code",
  "sign_in_code_use",
  "login",
  "password_reset_code",
  "password_reset",
] as const;
export type AttemptKind = (typeof ATTEMPT_KINDS)[number];

const CODE_REQUESTS: readonly AttemptKind[] = [
  "signup_code",
  "sign_in_code",
  "password_reset_code",
];

/** The kinds that send a code: they answer 200 to anyone, so what counts is how many accounts were named. */
export const asksForCode = (kind: AttemptKind) => CODE_REQUESTS.includes(kind);

export const BURST_WINDOW_MS = 10 * 60_000;
export const BURST_ATTEMPTS = 20;
// NOTE: a script walks a list of addresses in seconds, which a room of people signing up together does not.
export const FAST_WINDOW_MS = 15_000;
export const FAST_ACCOUNTS = 5;
export const BURST_QUIET_MS = 60 * 60_000;

export interface Attempt {
  kind: AttemptKind;
  refused: boolean;
  /** Who was named, already hashed: only compared. Null when the request names nobody. */
  account: string | null;
  at: number;
}

export interface Burst {
  attempts: number;
  kinds: Partial<Record<AttemptKind, number>>;
  since: number;
  until: number;
}

interface Source {
  counted: Attempt[];
  quietUntil: number;
}

export class AttemptWindow {
  private readonly sources = new Map<string, Source>();

  constructor(
    private readonly maxSources = 5000,
    private readonly maxAttempts = 200,
  ) {}

  /** Counts one attempt, and answers the burst it completed, once per quiet period. */
  record(source: string, attempt: Attempt): Burst | null {
    const entry = this.sources.get(source) ?? { counted: [], quietUntil: 0 };
    // NOTE: written back last, so the source dropped when the map is full is the one quiet the longest.
    this.sources.delete(source);
    this.sources.set(source, entry);
    if (this.sources.size > this.maxSources) {
      const oldest = this.sources.keys().next().value;
      if (oldest !== undefined) this.sources.delete(oldest);
    }

    const start = attempt.at - BURST_WINDOW_MS;
    entry.counted = entry.counted.filter((a) => a.at > start);

    const { account, kind } = attempt;
    if (!attempt.refused && !asksForCode(kind)) {
      // NOTE: whoever got in was a person getting it wrong first, so what they missed stops counting. A request
      // that names nobody (Google, a passkey) cannot say which misses were its own, so it clears none.
      if (account !== null)
        entry.counted = entry.counted.filter((a) => a.account !== account);
      return null;
    }
    const askedAgain =
      !attempt.refused &&
      entry.counted.some((a) => a.kind === kind && a.account === account);
    if (askedAgain) return null;

    entry.counted.push(attempt);
    if (entry.counted.length > this.maxAttempts) entry.counted.shift();
    if (attempt.at < entry.quietUntil) return null;

    const fastStart = attempt.at - FAST_WINDOW_MS;
    const named = new Set(
      entry.counted
        .filter((a) => a.at > fastStart && !a.refused)
        .map((a) => a.account),
    );
    if (entry.counted.length < BURST_ATTEMPTS && named.size < FAST_ACCOUNTS)
      return null;

    entry.quietUntil = attempt.at + BURST_QUIET_MS;
    const kinds: Burst["kinds"] = {};
    for (const a of entry.counted) kinds[a.kind] = (kinds[a.kind] ?? 0) + 1;
    return {
      attempts: entry.counted.length,
      kinds,
      since: Math.min(...entry.counted.map((a) => a.at)),
      until: attempt.at,
    };
  }

  /** Another process, or this one before a restart, told of the source at `told`: the hour counts from then. */
  alreadyTold(source: string, told: number) {
    const entry = this.sources.get(source);
    if (entry) entry.quietUntil = told + BURST_QUIET_MS;
  }

  clear() {
    this.sources.clear();
  }
}
