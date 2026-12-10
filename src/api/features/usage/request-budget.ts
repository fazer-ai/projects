import { Prisma } from "@/../generated/prisma/client";
import { entitlementsOf } from "@/api/features/plans/plans";
import logger from "@/api/lib/logger";
// NOTE: fazer-ai/projects#804. The budget is the instance's bookkeeping over every person's
// credentials, decided before the request has a principal (and so an organization context): one
// statement through the system client, on the hot path of every counted request.
import systemPrisma, { systemPool } from "@/api/lib/system-prisma";

// The request budget, one per person (fazer-ai/projects#804, docs/saas.md, section 4): every request
// the API keys and OAuth tokens of one person's agents make in one organization, REST and MCP
// together, against `requestsPerMinutePerPerson` of `entitlementsOf`. Two people of the same
// organization never share it, so one person's batch agent cannot freeze anyone else's. Shared code,
// every edition: with no budget (`AGENT_REQUESTS_PER_MIN_PER_PERSON` unset and no plan) nothing is read
// or written.
//
// The windows live in an UNLOGGED table shared by every replica (section 4.3), one row per
// organization, person and minute. The limit is a sliding window approximated from two fixed ones,
// `current + previous × (1 - elapsed fraction)`, which avoids the burst of twice the budget at a
// minute's boundary. A refused request keeps its increment, so a client hammering at the limit stays
// refused until it slows down, and the refusal is counted (`refused`) in the same statement that
// decides it, never inferred afterwards.

export const WINDOW_MS = 60_000;

export interface WindowReading {
  // NOTE: the requests of the current minute, this one included, refused ones too.
  count: number;
  // NOTE: the requests of the minute before.
  previous: number;
  // NOTE: how far into the current minute this request is, in milliseconds (0 to 60000).
  elapsedMs: number;
}

// NOTE: the milliseconds until the window admits one more request, assuming nothing else arrives: in
// the current minute once enough of the previous one has slid out, or in the next minute, where this
// minute is the previous one. At least one second, which is what `Retry-After` can say.
export function retryAfterSeconds(reading: WindowReading, limit: number) {
  const { count, previous, elapsedMs } = reading;
  let waitMs: number;
  // NOTE: the instants are whole products divided once, so a boundary that falls on a whole
  // millisecond is not pushed past it by a rounding error (60000 × (1 - 2/6) is 40000.000000000004).
  if (count + 1 <= limit && previous > 0) {
    // NOTE: in this minute: (count + 1) + previous × (60000 - t) / 60000 <= limit.
    const at = (WINDOW_MS * (previous - (limit - count - 1))) / previous;
    waitMs = Math.max(0, at - elapsedMs);
  } else {
    // NOTE: in the next one, where this minute's count slides: 1 + count × (60000 - t') / 60000 <= limit.
    const at =
      count <= limit - 1 ? 0 : (WINDOW_MS * (count - (limit - 1))) / count;
    waitMs = WINDOW_MS - elapsedMs + at;
  }
  return Math.max(1, Math.ceil(waitMs / 1000));
}

export type BudgetOutcome =
  | { counted: false }
  | { counted: true; refused: false; limit: number }
  | {
      counted: true;
      refused: true;
      limit: number;
      retryAfterSeconds: number;
    };

// NOTE: one statement: the upsert of this minute's row, with the minute before read in the same
// snapshot, and the refusal decided and counted on the row the upsert locks. Two replicas charging
// the same person at once serialize on that row, so each sees the other's increment. The
// decision is SQL's alone; the answer only reads it. It runs on the system client's own pool as a
// named prepared statement (`system-prisma.ts`): parsed and planned once per connection, which is
// what keeps the charge cheap on the hot path.
const CHARGE_SQL = `
  WITH p AS (
    SELECT COALESCE((
             SELECT w.count FROM request_windows w
             WHERE w.org_id = $1::bigint
               AND w.user_id = $2::bigint
               AND w.window_start = date_trunc('minute', now()) - interval '1 minute'
           ), 0) AS previous,
           (extract(epoch FROM now() - date_trunc('minute', now())) * 1000)::float8 AS elapsed_ms
  )
  INSERT INTO request_windows AS w (org_id, user_id, window_start, count, refused)
  SELECT $1::bigint, $2::bigint, date_trunc('minute', now()), 1,
         CASE WHEN 1 + p.previous * (60000 - p.elapsed_ms) / 60000 > $3::int THEN 1 ELSE 0 END
  FROM p
  ON CONFLICT (org_id, user_id, window_start) DO UPDATE SET
    count = w.count + 1,
    refused = w.refused + CASE
      WHEN w.count + 1 + (SELECT previous * (60000 - elapsed_ms) / 60000 FROM p) > $3::int
      THEN 1 ELSE 0 END
  RETURNING w.count::int AS count,
            (SELECT previous FROM p)::int AS previous,
            (SELECT elapsed_ms FROM p) AS elapsed_ms,
            (w.count + (SELECT previous * (60000 - elapsed_ms) / 60000 FROM p)) > $3::int AS refused_now
`;

async function chargeWindow(orgId: bigint, personId: bigint, limit: number) {
  const { rows } = await systemPool.query<{
    count: number;
    previous: number;
    elapsed_ms: number;
    refused_now: boolean;
  }>({
    name: "request_budget_charge",
    text: CHARGE_SQL,
    values: [orgId.toString(), personId.toString(), limit],
  });
  return rows[0];
}

// NOTE: counts one request of a person's credentials in an organization, and says whether it is
// refused. `personId` is the human who owns the agent behind the credential, never the agent: every
// agent of one person spends the same budget. With no budget, nothing is counted. A failure to count lets the request through (logged): the budget is a
// fair-use bound, and a counter the database cannot write is no reason to refuse work the same
// database may still do.
export async function chargePersonRequest(
  orgId: bigint,
  personId: bigint,
): Promise<BudgetOutcome> {
  let limit: number | null;
  let row: Awaited<ReturnType<typeof chargeWindow>>;
  // NOTE: the plan's read is inside the same boundary as the counter (Codex r7 on #807): on a cold
  // cache it reads `org_billing`, and a read that fails there is no more a reason to refuse.
  try {
    ({ requestsPerMinutePerPerson: limit } = await entitlementsOf(orgId));
    if (limit === null) return { counted: false };
    row = await chargeWindow(orgId, personId, limit);
  } catch (error) {
    logger.warn(
      { error, orgId: orgId.toString(), personId: personId.toString() },
      "Request budget not counted; letting the request through",
    );
    return { counted: false };
  }
  if (!row?.refused_now) return { counted: true, refused: false, limit };
  return {
    counted: true,
    refused: true,
    limit,
    retryAfterSeconds: retryAfterSeconds(
      {
        count: row.count,
        previous: row.previous,
        elapsedMs: row.elapsed_ms,
      },
      limit,
    ),
  };
}

// NOTE: the fold (section 4.5): every window that closed more than a minute ago is deleted and its two
// counters added to the person's day in the organization, in one statement, so a crash between the two cannot count
// a window twice or lose it. The minute before the current one stays: the sliding window reads it. A
// window is at least a minute closed when it goes, so no upsert can still be writing it (each one
// targets the minute its own statement started in). The day is the window's UTC date.
// The reference instant is the database's own clock unless a test fixes one (`at`), the clock the
// windows are stamped by.
export async function foldRequestWindows(at?: Date): Promise<number> {
  const reference = at ? Prisma.sql`${at}::timestamptz` : Prisma.sql`now()`;
  const folded = await systemPrisma.$executeRaw(Prisma.sql`
    WITH gone AS (
      DELETE FROM request_windows
      WHERE window_start < date_trunc('minute', ${reference}) - interval '1 minute'
      RETURNING org_id, user_id, window_start, count, refused
    ), days AS (
      SELECT g.org_id, g.user_id, (g.window_start AT TIME ZONE 'UTC')::date AS day,
             sum(g.count)::bigint AS requests, sum(g.refused)::bigint AS refused
      FROM gone g
      WHERE EXISTS (SELECT 1 FROM organizations o WHERE o.id = g.org_id)
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = g.user_id)
      GROUP BY 1, 2, 3
    )
    INSERT INTO request_usage_daily (org_id, user_id, day, requests, refused)
    SELECT org_id, user_id, day, requests, refused FROM days
    ON CONFLICT (org_id, user_id, day) DO UPDATE SET
      requests = request_usage_daily.requests + EXCLUDED.requests,
      refused = request_usage_daily.refused + EXCLUDED.refused
  `);
  return folded;
}

export const USAGE_RETENTION_DAYS = 400;

// NOTE: the days past the retention (section 4.5), once a day by the same job.
export async function purgeOldUsage(): Promise<number> {
  return systemPrisma.$executeRaw(Prisma.sql`
    DELETE FROM request_usage_daily
    WHERE day < (now() AT TIME ZONE 'UTC')::date - ${USAGE_RETENTION_DAYS}::int
  `);
}
