import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { type Context, status } from "elysia";
import type { Prisma } from "@/../generated/prisma/client";
import { translate } from "@/api/lib/i18n";
import { spentIpWindows } from "@/api/lib/ip-window";
import logger from "@/api/lib/logger";
import { passwordFingerprint } from "@/api/lib/password-fingerprint";
import prisma from "@/api/lib/prisma";
import { background } from "@/api/lib/shutdown";
import config from "@/config";

// NOTE: fazer-ai/projects#1188, ported from fullstack-master#811. The strict IP limiter in front of the
// credential routes bounds one source, not one account: one IP gets ~14k guesses a day and an attacker
// with many IPs gets no limit at all. This counts wrong passwords per ACCOUNT in two rolling windows,
// on the login and on every route that takes the current password (two-step verification and the
// passkey proof), so a stolen session cannot guess there instead. Constants, not settings: like the
// reset code and the second-factor budget, the numbers are the security model. See
// docs/rate-limiting.md, "The per-account password budget".
export const PASSWORD_FAILURES_PER_HOUR = 20;
export const PASSWORD_FAILURES_PER_DAY = 100;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// NOTE: fazer-ai/projects#1196, ported from fullstack-master#915. What an account over budget has to
// wait: the seconds until the window it is over frees a slot (the longer one when both are full) and
// that window's budget.
// NOTE: #1299 (fullstack-master#952). The time is exact, in epoch milliseconds, and only the answer
// rounds it, so the check's own time never lengthens the wait.
export interface PasswordBudgetWait {
  freesAt: number;
  limit: number;
}

export type PasswordCheck =
  | { outcome: "ok" }
  | { outcome: "wrong" }
  | { outcome: "limited"; wait: PasswordBudgetWait };

// NOTE: for a caller whose answer is a yes or no (the passkey proof), so an account over budget is a
// refusal of its own and never reads as a plain wrong password.
export class PasswordBudgetExceededError extends Error {
  constructor(readonly wait: PasswordBudgetWait) {
    super("password budget exceeded");
    this.name = "PasswordBudgetExceededError";
  }
}

// NOTE: the IP limiter's own words, so an account over budget reads exactly like a source over its rate.
// Resolved once, at load, as the limiter's `rateLimitedResponse` is: the limiter answers before the
// locale middleware runs, so its text is in the server's default locale whatever the caller asked for,
// and a per-request translation here would tell the two refusals apart in any other language.
const RATE_LIMITED_MESSAGE = translate(
  "errors.rateLimitExceeded",
  "Rate limit exceeded. Please try again later.",
);

// NOTE: fazer-ai/projects#1196 (fullstack-master#915). The one answer for an account over budget, on
// every route that checks a password. The IP limiter already wrote its own window into these headers
// when it let the request through, which promised attempts left and a reset within a minute while the
// password stays refused for up to a day. They are overwritten with the wait that actually applies, as
// the IP limiter's own 429 writes them (`Retry-After` included). An address with no account has a
// budget of its own, counted the same way, so the headers do not tell it apart from a real account.
//
// NOTE: #1225 (fullstack-master#928). Except when this request took the IP limiter's last slot (it
// wrote `RateLimit-Remaining: 0`) and the IP window resets later than the account frees one: then a
// retry at the account's wait would still meet the IP limiter's 429, so the answer keeps the IP
// window, the longer of the two.
//
// NOTE: #1233 (fullstack-master#939). Both IP limiters charge a credential request and the
// strict one writes its headers over the global one's, so the IP windows come from
// `spentIpWindows`, recorded after each limiter in `src/app.ts`, each with its deadline as a time.
// The answer is the latest deadline among the account's and the spent windows, with that window's
// budget, so the wait is never too short whichever limiter was spent first and however long the
// route ran.
// NOTE: #1299 (fullstack-master#952). Every deadline is exact, and only the winner is rounded up to
// whole seconds, so two deadlines a fraction of a second apart name the one that ends last.
export function refusePasswordBudget(
  set: Pick<Context["set"], "headers">,
  wait: PasswordBudgetWait,
) {
  const now = Date.now();
  const latest = spentIpWindows(set).reduce(
    (longest, window) =>
      window.deadline > longest.deadline ? window : longest,
    { deadline: wait.freesAt, limit: String(wait.limit) },
  );
  const reset = String(Math.max(0, Math.ceil((latest.deadline - now) / 1000)));
  set.headers["RateLimit-Limit"] = latest.limit;
  set.headers["RateLimit-Remaining"] = "0";
  set.headers["RateLimit-Reset"] = reset;
  set.headers["Retry-After"] = reset;
  return status(429, { error: RATE_LIMITED_MESSAGE });
}

const ADDRESS_KEY = createHmac("sha256", config.jwtSecret)
  .update("password-budget-address")
  .digest();

// NOTE: an address with no account gets a budget of its own, keyed by an HMAC of the address (the
// table never holds the address an attacker typed). Without it the 21st guess at an unknown address
// would still answer 401 while a real one answers 429, which tells the two apart.
export function addressSubject(email: string): string {
  const normalized = email.trim().toLowerCase();
  return `e:${createHmac("sha256", ADDRESS_KEY).update(normalized).digest("hex")}`;
}

// NOTE: the account's key carries the session's password fingerprint (docs/auth.md), so the count
// belongs to one password: a new hash starts a fresh budget whoever wrote it (a reset, an operator's
// write to the row, a replica still on the code before this budget), and a guess still checking the old hash cannot
// charge the new one.
export function accountSubject(
  userId: bigint,
  passwordHash: string | null | undefined,
): string {
  return `${accountPrefix(userId)}${passwordFingerprint(passwordHash ?? null)}`;
}

export function accountPrefix(userId: bigint): string {
  return `u:${userId}:`;
}

// NOTE: a real hash with the algorithm and cost hashPassword uses (bcrypt, cost 10, in auth.service.ts),
// checked when there is no hash to check against (no account, or an account that may not sign in), so
// the answer takes as long as a wrong password on a real account. Precomputed (#1196, from
// fullstack-master#915): generated on first use, the first unknown address on a fresh replica paid for
// the generation too. Its password was random and thrown away, and the result of checking against it
// is always discarded, so it being public opens nothing. A test fails when hashPassword's algorithm or
// cost moves away from it.
export const DUMMY_PASSWORD_HASH =
  "$2b$10$R59TSTKQLMJlY746HePcluiWEWLdY8KiVwn.P.qGQqV2iv08W1o62";

// NOTE: check, then count under a per-subject lock, then charge only a wrong password. The hash is
// checked first, outside any transaction, against the dummy hash when there is none, so every attempt
// costs one verification whatever the address and the budget. Then one transaction takes an advisory
// lock on the subject, counts its windows and, only for a wrong password under budget, records the
// failure. The lock keeps concurrent guesses from all reading "under budget" together, and since a
// correct password never writes a row, a crash or a concurrent correct login cannot leave a failure the
// owner never made. Over budget answers "limited" whether the password was right or not. `hash` null
// or undefined is "no password to check" and always wrong.
export async function checkPasswordWithinBudget(
  subject: string,
  password: string,
  hash: string | null | undefined,
  now = new Date(),
): Promise<PasswordCheck> {
  let valid = false;
  if (hash) valid = await Bun.password.verify(password, hash);
  else await Bun.password.verify(password, DUMMY_PASSWORD_HASH);
  // NOTE: #1196 (fullstack-master#915). The count is exact only when each statement takes a fresh
  // snapshot. Under a database or role that defaults to REPEATABLE READ, a check parked on the lock
  // would count with the snapshot it took before the lock was its own, and miss the failure just
  // committed.
  const answer = await prisma.$transaction(
    async (tx): Promise<PasswordCheck> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${subject}, 1188))`;
      // NOTE: #1198 (fullstack-master#920). Whether a window is full and where its edge sits come from
      // one statement, so a prune running at the same time cannot make them disagree: a failure it
      // takes before the read leaves the window one short, which is right, since the prune's clock is
      // later than the check's.
      const hour = await windowWait(
        tx,
        subject,
        now,
        HOUR_MS,
        PASSWORD_FAILURES_PER_HOUR,
      );
      const day = await windowWait(
        tx,
        subject,
        now,
        DAY_MS,
        PASSWORD_FAILURES_PER_DAY,
      );
      const waits = [hour, day].filter(
        (wait): wait is PasswordBudgetWait => wait !== null,
      );
      if (waits.length > 0) {
        const wait = waits.reduce((longest, next) =>
          next.freesAt > longest.freesAt ? next : longest,
        );
        return { outcome: "limited", wait };
      }
      if (valid) return { outcome: "ok" };
      await tx.passwordFailure.create({ data: { subject, createdAt: now } });
      return { outcome: "wrong" };
    },
    { isolationLevel: "ReadCommitted" },
  );
  const scope = requestPrune.getStore();
  if (scope && !scope.answered) scope.at = now;
  else startPrune(now);
  return answer;
}

// NOTE: #1196 (fullstack-master#915). A full window frees a slot when the failure at position `limit`
// (counting back from the newest) leaves it, which is that failure's time plus the window. Rounded up
// to whole seconds, so the header never promises a retry that would still be refused.
// No failure at that position means the window is not full (#1198), so there is no wait to tell.
async function windowWait(
  tx: Prisma.TransactionClient,
  subject: string,
  now: Date,
  windowMs: number,
  limit: number,
): Promise<PasswordBudgetWait | null> {
  const row = await tx.passwordFailure.findFirst({
    where: { subject, createdAt: { gt: new Date(now.getTime() - windowMs) } },
    orderBy: { createdAt: "desc" },
    skip: limit - 1,
    select: { createdAt: true },
  });
  if (!row) return null;
  // NOTE: #1299 (fullstack-master#952). Kept exact: the refusal rounds it from its own clock.
  return { freesAt: row.createdAt.getTime() + windowMs, limit };
}

// NOTE: the windows only count rows from the last day, so pruning is housekeeping and never decides
// an answer (fazer-ai/fullstack-master#892). It deletes only the expired rows it can take without
// waiting, in one bounded batch, oldest first along the created_at index: a row another transaction
// holds stays for a later check instead of making this login wait on that lock, the whole prune (a
// lock on the table, a slow scan or trigger) gets at most 200 ms (fazer-ai/fullstack-master#897), and
// a backlog (a day of attack) is drained a batch per prune. A failed prune is logged and the checks
// go on.
export const PRUNE_BATCH = 1000;

// NOTE: fazer-ai/projects#1194, ported from fullstack-master#898. The answer never waits on the
// prune: the timeout below bounds the delete, not the wait for a pool connection before it, and with
// a small pool and logins at once each check's prune would queue ahead of the checks. So the prune
// runs in the background, one at a time per process and at most once a minute per process, counted
// from when the last one started (a check's own `now`, so a test can move it). A check that finds one
// running, or one started less than a minute ago, leaves it alone. That keeps the prune to one pool
// connection for at most its 200 ms bound, and off the pool for the rest of the minute on a process
// with constant logins. A batch a minute drains 1.4 million expired rows a day, past any backlog the
// budget lets in.
//
// NOTE: inside a request, the check only marks the prune as due, and the request's own
// `onAfterResponse` (`passwordPruneMiddleware`) starts it once the route has answered, whatever it
// answered (a 401, a 429, an error). `DATABASE_POOL_MAX` is split between the app's client and the
// system client (`pool-budget.ts`), so a budget of 2 leaves the app one connection: a prune started
// with the answer, before or after the check, took it from the rest of the login (the two-step
// lookup, the session) for its 200 ms. The mark lives in the request's own async context and in a
// map keyed by its Request, so no request starts another's prune. A later request can still wait
// for the one connection the prune holds, up to that bound, but that wait never grows with the
// number of logins. Outside a request (a script, a test calling the check) the prune starts at once.
//
// NOTE: #1233 (fullstack-master#944). `enterWith` leaves the scope visible to whoever called
// `app.handle()`, after the response. Once the request has answered its scope defers nothing, so a
// check later in that chain starts its prune at once instead of marking a scope whose
// `onAfterResponse` already ran.
type PruneScope = { at: Date | null; answered: boolean };
const requestPrune = new AsyncLocalStorage<PruneScope>();
const requestPrunes = new WeakMap<Request, PruneScope>();

export function enterPasswordPruneScope(request: Request): void {
  const scope: PruneScope = { at: null, answered: false };
  requestPrunes.set(request, scope);
  requestPrune.enterWith(scope);
}

export function startDuePasswordPrune(request: Request): void {
  const scope = requestPrunes.get(request);
  if (!scope) return;
  scope.answered = true;
  if (scope.at) startPrune(scope.at, Date.now());
}

export const PRUNE_EVERY_MS = 60 * 1000;
let pruning: Promise<void> | null = null;
let lastPruneAt = Number.NEGATIVE_INFINITY;

// NOTE: #1233 (fullstack-master#939). `cut` is the check's time, which decides what has expired.
// The once-a-minute bound counts from when the prune starts: a request whose route ran long after
// its check starts its prune at the response, and counting from the check let another start less
// than a minute later.
function startPrune(cut: Date, startedAt = cut.getTime()): void {
  if (pruning || startedAt - lastPruneAt < PRUNE_EVERY_MS) return;
  lastPruneAt = startedAt;
  pruning = pruneExpiredFailures(cut).finally(() => {
    pruning = null;
  });
  background(pruning);
}

/** Forgets when the last prune started, so the next check prunes. For tests. */
export function resetPasswordPruneInterval(): void {
  lastPruneAt = Number.NEGATIVE_INFINITY;
}

/** Whether a prune is running now. For tests. */
export function passwordPruneRunning(): boolean {
  return pruning !== null;
}

/** Resolves when the prune running now, if any, has finished. For tests. */
export function passwordPruneSettled(): Promise<void> {
  return pruning ?? Promise.resolve();
}

async function pruneExpiredFailures(now: Date): Promise<void> {
  try {
    // NOTE: SKIP LOCKED passes over a held row, not a lock on the table (a plain CREATE INDEX holds
    // one that the counts pass and this DELETE waits on), nor a delete that runs long (a slow scan,
    // a slow trigger). The statement_timeout bounds both, lock waits included.
    await prisma.$transaction([
      prisma.$executeRaw`SET LOCAL statement_timeout = '200ms'`,
      // NOTE: the batch is picked in a MATERIALIZED CTE, never `IN (SELECT ... LIMIT ... FOR UPDATE)`,
      // which the planner may run once per outer row and so delete past the batch
      // (biome-plugins/no-locked-limit-subquery.grit, #1219).
      prisma.$executeRaw`
        WITH picked AS MATERIALIZED (
          SELECT id AS picked_id FROM password_failures
          WHERE created_at <= ${new Date(now.getTime() - DAY_MS)}
          ORDER BY created_at
          LIMIT ${PRUNE_BATCH}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM password_failures f USING picked WHERE f.id = picked.picked_id`,
    ]);
  } catch (error) {
    logger.warn(
      { err: error },
      "password budget: could not prune expired failures; the check goes on",
    );
  }
}

// NOTE: the account's erasure (account-erasure.ts) deletes every row the account gathered, under any
// password. A password change does not call this (fazer-ai/fullstack-master#893): the new hash already
// starts a fresh budget, and a failed delete there would abort the change.
export async function clearAccountFailures(
  tx: { passwordFailure: Pick<typeof prisma.passwordFailure, "deleteMany"> },
  userId: bigint,
): Promise<void> {
  await tx.passwordFailure.deleteMany({
    where: { subject: { startsWith: accountPrefix(userId) } },
  });
}
