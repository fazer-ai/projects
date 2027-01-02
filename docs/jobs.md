# Jobs: scheduled work in Postgres

## In short

the job queue in Postgres (no broker): one row per `(kind, dedupeKey)`, claimed with `FOR UPDATE SKIP LOCKED` by an in-process tick, **and only for the kinds that process has a handler for** (a replica never claims a kind it cannot run, so a rolling deploy cannot kill the new release's jobs). **A run owns its job only while the row is `CLAIMED` under its `claimSeq`**, and every closing write checks both, so a reaped, cancelled or re-claimed run writes nothing. `upsertJob` is the only writer that revives a finished job; planners use `createJobIfAbsent`, or a planner passing every five minutes re-runs what already ran. Also the `bun --hot` generation guard, `JOBS_ENABLED=false` in tests, and the residual window a crash between effect and `DONE` leaves. Read before adding a job kind, a planner or anything that schedules work.

Reminders, the notification dispatcher, purges and syncs need work that runs at a given time, survives a restart and does not fire twice when two replicas are up. There is no external queue: a `jobs` table, a claim with `FOR UPDATE SKIP LOCKED`, and a tick inside the app's own process. The code is in `src/api/features/core/jobs/`; the patterns come from `fazer-ai/agents` (`src/modules/scheduler/`: claim, CAS on `claimSeq`, reaper) and `fazer-ai/comunidade-automacoes` (the tick's handles on `globalThis` and its `generation`, which survive `bun --hot`).

## The model

One row per `(kind, dedupeKey)`, unique. `kind` names the handler; `dedupeKey` names the unit of work.

| Column | Meaning |
| --- | --- |
| `payload` | JSON the handler reads. |
| `runAt` | When it is due. |
| `status` | `PENDING` (waiting for `runAt`), `CLAIMED` (a handler is running it), `DONE`, `DEAD` (out of attempts, or its handler vanished mid-run), `FAILED` (terminal like `DEAD`; reserved, nothing writes it yet). |
| `attempts` / `maxAttempts` | Runs of the current arm so far, and the budget (default 5). The **claim** counts the attempt. |
| `claimedAt` / `claimSeq` | When the running claim was taken, and its token. |
| `rearmed` | The job was re-armed while a handler ran it (see below). |
| `lastError` | What the last run reported, `cancelled`, `no handler` or `claim expired`. |

Index `(status, run_at)` serves the claim.

**The dedupeKey is each kind's idempotency contract.** It must name the unit of work, never the attempt: `purge:2026-09-23T14` is "the purge of that hour", `reminder:<id>:<dueAt>` would be "that reminder for that occurrence". Scheduling the same unit twice then lands on the same row, whichever replica or retry does it. A kind that puts a timestamp of *now* or a random id in its key has no idempotency at all.

## Ownership: the one rule

A run owns its job only while the row is `CLAIMED` **and** carries the `claimSeq` its claim handed out. Every write that closes a run (done, reschedule, retry with backoff, dead) is a compare-and-set on both, in one statement. A run that lost the job writes nothing:

- **reaped**: its claim outlived `JOBS_CLAIM_TTL_MS`, the row went back to `PENDING`;
- **claimed again**: a later claim bumped `claimSeq`;
- **cancelled**: the row is `DONE` with `lastError = "cancelled"`.

Both halves are needed. `cancelJob` does not touch the token, so a CAS on `claimSeq` alone would let a late failure put a cancelled job back to `PENDING` with a backoff. The discarded outcome is logged (`the run no longer owned its job`), because the handler did run, side effects included.

## Scheduling

All three accept the client of a transaction as the first argument, so the job commits or rolls back with the mutation that scheduled it.

- `upsertJob(tx?, { kind, dedupeKey, payload, runAt })` creates or reprograms. `PENDING` takes the new `runAt` and `payload`. `DONE`, `FAILED` and `DEAD` come back to `PENDING` with `attempts = 0` and `lastError` cleared: **this is the only writer that revives a finished job**, and it is for code that means "this unit must run (again)". `CLAIMED` takes the new values at once and stays `CLAIMED`, flagged `rearmed`, so no other replica runs it beside the handler in flight; when that handler finishes, whatever it reports, the row returns to `PENDING` with the re-arm's `runAt` and `payload` and a fresh budget.
- `createJobIfAbsent(tx?, input)` creates the row if the key does not exist and leaves an existing one exactly as it is, whatever its status. **Planners use this, never `upsertJob`**: a planner passes every five minutes, and through `upsertJob` it would revive the hour's purge after it ran and run it twelve times an hour.
- `cancelJob(tx?, kind, dedupeKey)` deletes a `PENDING` job and marks a `CLAIMED` one `DONE` with `lastError = "cancelled"`. It reads the status under the row lock: a failing run whose closing write commits first has put the job back to `PENDING` for a retry, and the cancel then deletes it instead of marking `DONE` a job that is queued to run again. A finished job is left alone.

## Handlers

`registerJobHandler(kind, fn)` returns a function that restores the previous handler (the registry is process-global). `fn(job, { now })` returns one of:

| Result | Row afterwards |
| --- | --- |
| `{ result: "done" }` | `DONE`, `lastError` cleared. |
| `{ result: "reschedule", runAt }` | `PENDING` at `runAt`, `attempts = 0`: a pass that worked, so a job that reschedules itself forever does not die on its fifth transient error. |
| `{ result: "fail", error }`, or a throw | `attempts < maxAttempts`: `PENDING` after a backoff of **30 s x 2^attempts, +-20 % jitter** (`attempts` already counts this run, so about 1, 2, 4, 8 minutes). Otherwise `DEAD`. `lastError` holds the message, stripped of what Postgres refuses in `text` and cut at 1000 characters. A job that turns `DEAD` is logged whole and reported once ([`error-reporting.md`](error-reporting.md)). |

**A run longer than `JOBS_CLAIM_TTL_MS` calls `context.keepAlive()`** (fazer-ai/projects#677). It renews `claimedAt` under the same compare-and-set on `status = CLAIMED` and `claimSeq` as every closing write (`renewClaim`), so the reaper leaves a live run alone, and it answers `false` to a run that lost its job (cancelled, reaped, claimed again), which should stop. The round still stops waiting for it at the TTL, as for any long handler (`bun jobs tick`, which exits after its round, passes `awaitRenewing` and waits for it instead), so an export of hours never holds the next round, its planner or the other kinds: the handler goes on in the background and closes its own row. A handler that writes state of its own beyond the job row fences those writes the same way (the export reads its job row `FOR SHARE` in the transaction of each write, `fenced` in `exports.jobs.ts`). The export's snapshot is the one user: a transaction that cannot reschedule without reading another instant.

A process only claims the kinds it has a handler for (next section), so a job normally never meets a missing handler. The one way it can, a handler unregistered between the claim and the run (a test restoring the registry, a caller passing its own `kinds`), sends it straight to `DEAD` with `lastError = "no handler"`: no retry can make a handler appear.

## The claim and the reaper

`claimBatch(n)` takes up to `n` due `PENDING` rows **of the kinds this process has handlers for** (`kind = ANY(registeredJobKinds())`, or the `kinds` a caller passes), oldest `runAt` first, and in the same statement sets `CLAIMED`, `claimedAt`, `claimSeq + 1` and `attempts + 1`. Two replicas claiming at once get disjoint sets: `SKIP LOCKED` passes over the rows another claim holds instead of waiting for them. The statement is a `MATERIALIZED` CTE on purpose. Written as `UPDATE ... WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)` the subquery is the inner side of a semi-join, the planner may evaluate it once per outer row, and each evaluation skips what the last one locked: `fazer-ai/agents` measured a `LIMIT 5` claiming 10 (issue #627).

**Why the claim filters by kind (fazer-ai/projects#93).** During a rolling deploy the old container and the new one share the table. Before the filter, the old one claimed whatever was due and killed every job of a kind its image did not know (`DEAD`, "no handler"), so what the new release enqueued in that window (a notification, a reminder) was silently dropped; it was seen locally, with a base-commit server sharing the database of a branch. Now a job of an unknown kind stays `PENDING`, `attempts` and `claimSeq` untouched, until a replica that knows it comes by, and then it runs normally. A process with no handler at all claims nothing: an empty list returns before the query, so it can never become a claim with no filter. The filter is applied after the `(status, run_at)` index, so due jobs nobody here can run are scanned past on each claim; there are only ever a few, for the length of a deploy. The protection only covers deploys made after it is running: the release that introduces new kinds must come after it, or its deploy needs a `bun jobs retry` of the `DEAD` rows with `lastError = 'no handler'`.

The reaper returns a `CLAIMED` row older than `JOBS_CLAIM_TTL_MS` to `PENDING` **without** a new attempt (the lost claim already counted one), and it runs in the same round, before the claim. A row whose lost claim was its last attempt goes to `DEAD` with `lastError = "claim expired"`, or a handler that crashes the process would be claimed every TTL forever. **A finished run whose outcome could not be written is not a lost claim** (fazer-ai/projects#900): when the database is away or busy at the closing write, the process keeps trying (from 100 ms up to every 2 s) until the outcome lands or the run no longer owns the job, so an outage in the middle of a run costs what the handler reported and not an attempt. A try whose commit landed and whose answer was lost is recognized by the row it left and applied once. While it tries, the reaper of that process leaves the claim alone, even past the TTL. The round stops waiting for it at the TTL, and a graceful shutdown at its own timeout. An attempt is still spent when the process ends before the write lands, or when an outage outlives the TTL and another replica reaps the claim first. Keep the TTL above the longest handler: a live run past it runs beside the next claim, and only the CAS keeps its result out.

A round claims one job per free lane, right when the lane is free to run it, not the whole `JOBS_BATCH` up front. Claiming ahead of a free lane would start a job's claim TTL before a handler could even begin: with a batch bigger than `JOBS_CONCURRENCY`, a later wave would sit claimed through one or more earlier waves before it got to run, and that wait counts against the same TTL the reaper uses to decide the claim is abandoned, so a handler well inside its own budget could still be reaped and re-run by another replica. Each handler run also races the same TTL locally: a handler still running when it elapses does not block the round, which moves on (`TickSummary.abandoned`) instead of waiting on it forever, so one handler that never returns cannot also stop the reaper and the claim behind it from running again. The handler keeps running detached; whatever it reports, and whenever, still goes through the same CAS, applied if nothing has reclaimed the row yet, discarded and logged otherwise.

## The planner

`registerPlanner(fn)` adds a function that schedules recurring work; `runPlanner()` runs them all in one transaction behind `pg_try_advisory_xact_lock(hashtext('projects:planner'))`. A replica that does not get the lock skips planning this round without waiting. The lock is economy, not correctness: the unique `(kind, dedupeKey)` and `createJobIfAbsent` already make planning idempotent across replicas (a second insert of the same key waits for the first and does nothing).

A planner never opens a transaction of its own: the planners' transaction holds one connection of the pool for as long as it runs, so with `DATABASE_POOL_MAX=1` an inner transaction waits for a connection that is never free, the pass fails and what the planners before it scheduled is rolled back. Work that needs its own transaction is handed to `afterCommit(work)`, from the planner's context: it runs once the planners' transaction has committed, in the order it was handed, and only if the pass ran. A follow-up that fails is logged and the next ones still run; the planner lock is released by then, so a follow-up has to be safe on two replicas at once. The sweep of review requests is the one that uses it ([`reviews.md`](reviews.md)), and `integration-tests/reviews.pool.test.ts` runs a whole pass in a process with a pool of one.

The runtime runs the planner every five minutes. Today it plans `idempotency_purge` once per UTC hour, `dedupeKey = "purge:<YYYY-MM-DDTHH>"`, due immediately; the handler calls `purgeExpiredIdempotencyKeys(now)`. It also plans `access_records_purge` once per UTC day, `dedupeKey = "purge:<YYYY-MM-DD>"`, which deletes the access records past 6 months (`docs/legal-records.md`). Later issues register theirs from their own modules, the way `registerCoreJobs()` does.

## The runtime

`startJobs()` is called from the `listen` callback in `src/index.ts`. It arms a chained `setTimeout` every `JOBS_TICK_MS`; each round runs the planner when five minutes have passed, then the reaper, the claim of up to `JOBS_BATCH` jobs and their handlers, at most `JOBS_CONCURRENCY` at a time (see "The claim and the reaper" for how the claim and each handler are bounded so the round itself cannot hang). The next round is armed when this one ends, so rounds never overlap.

**Hot reload.** `bun --hot` re-evaluates the module and leaves the previous module's timer armed, and the `listen` callback fires again. The handles live on `globalThis` under `Symbol.for("projects.jobs")`, and every `startJobs()` stops the previous loop first. Clearing a timer does not cancel a round that is already running, parked on an await; so every stop bumps a `generation`, and a round that resumes into an older generation does not arm the next one. The round itself finishes with the code it started with.

**Off.** `JOBS_ENABLED=false` arms nothing, not even a disabled timer. It is the default in `tests/setup.ts`, so no suite gets a tick it did not ask for; tests drive the queue with `runTickOnce({ now })` (the clock is injectable everywhere backoff, TTL and hour windows are measured) or with `startJobs` after flipping `config.jobs.enabled`. `stopJobs()` stops the loop.

| Variable | Default | |
| --- | --- | --- |
| `JOBS_ENABLED` | `true` | `false` turns the runtime off; anything else is refused at boot. |
| `JOBS_TICK_MS` | `1000` | Pause between two rounds. |
| `JOBS_BATCH` | `10` | Most jobs one round claims. |
| `JOBS_CONCURRENCY` | `4` | Most handlers running at once. Each may hold a pool connection, and the HTTP requests share that pool (`DATABASE_POOL_MAX`). |
| `JOBS_CLAIM_TTL_MS` | `300000` | Age at which a claim is presumed dead. Keep it above the longest handler. |

## Operating it

- `GET /api/v1/admin/jobs?status=&kind=&limit=&offset=` lists, newest first, `{ data, total, limit, offset }`.
- `POST /api/v1/admin/jobs/:id/retry` returns a `DEAD` or `FAILED` job to `PENDING`, due now, with `attempts = 0`; any other status is a 409. It is recorded as a `job.retried` activity on the job (`entityType: JOB`), with the operator as actor, and accepts `Idempotency-Key`.
- Both need the web session of an operator of the instance. An API key gets a 403, whatever its scopes.
- `bun jobs list [--status S] [--kind K] [--limit N]`, `bun jobs retry <id>` (recorded with `actorVia: SYSTEM` and no actor) and `bun jobs tick`, one round of the runtime with no timer and no planner, which prints how many jobs ran. Like the runtime it only claims the kinds it has handlers for, and when due jobs of other kinds are waiting it names them (`left N due job(s) of kinds this process has no handler for: kind (n), ...`), so a kind no deployed replica can run shows up instead of sitting in the queue unnoticed. The script imports the application on purpose, because `tick` runs the app's handlers: run it where the app runs.

Nothing else about the queue is recorded in `activities`: claims, outcomes and planner inserts are the queue's own bookkeeping, and the mutation that scheduled a job records its own activity.

## The residual window

Exactly-once is not on offer, and the design says where it breaks. A handler performs its external effect (deletes an object from the bucket, calls a webhook) and only then does its closing write mark the job `DONE`. A process that dies between the two leaves the job `CLAIMED`; the reaper hands it back after the TTL and the handler runs again, repeating the effect once. Handlers that must not repeat an effect record it first under a unique key of their own (the notification's `dedupeKey`) and treat a conflict as "already sent", which narrows the window to the moment between the external call returning and that row being written.

## Kinds in use

| kind | key | scheduled by | what it does |
| --- | --- | --- | --- |
| `notifications_dispatch` | `dispatch` | its planner (`createJobIfAbsent`), then itself | drains the activity outbox into notifications, rescheduling itself a second later |
| `webhooks_send` | `send` | its planner (`createJobIfAbsent`), then itself | starts a lane for each webhook with something due and returns without waiting for it, rescheduling itself a second later ([`webhooks.md`](webhooks.md)) |
| `webhooks_purge` | `purge:<day>` | its planner | deletes the deliveries older than 30 days |
| `reminder_fire` | `reminder:<reminderId>:<anchorMs>` | every task write (`syncTaskReminders`) | one reminder for one occurrence |
| `attachments_sweep` | `sweep` | its planner (`createJobIfAbsent`, only while attachments are configured), then itself | deletes the objects of abandoned uploads, removals past the 7-day retention and purged tasks and deleted projects, keeping a tombstone row that it deletes the key of once more a day later before dropping it, rescheduling itself five minutes later ([`attachments.md`](attachments.md#the-sweep)) |
| `request_usage_fold` | `fold` | its planner (`createJobIfAbsent`), then itself | folds the request budget's windows a minute closed into each person's days in `request_usage_daily` and deletes them, in one statement, rescheduling itself a minute later (`saas.md` section 4.5) |
| `request_usage_purge` | `purge:<YYYY-MM-DD>` | its planner, once per UTC day | deletes the days of `request_usage_daily` past the 400 kept |
| `export_build` | `export:<id>` | `POST /api/v1/exports` and `export_start`, in the transaction that creates the row | builds one export: the snapshot in one run kept alive by `keepAlive` (the claim renewed under its `claimSeq`), then the zip, rescheduling itself between checkpoints (`portability.md` section 3.3) |
| `export_ready_mail` | `export-mail:<id>` | the READY write of `export_build`, in its transaction | the ready e-mail, retried by the queue, one message by the provider's idempotency key `export:<uuid>` |
| `exports_sweep` | `sweep:<YYYY-MM-DDTHH>` | its planner, once an hour, rescheduling itself a minute later while a page comes back full | expires ready exports past their seven days, deletes what a finished export kept on the side (`cleaned_at`) and fails one left running with no live job |
| `import_parse` | `import:<id>` | the creation of an import run (`bun import-archive`), in its transaction | reads the archive with the limits of section 9 and writes the run's plan, REVIEW or FAILED with the plan's refusal (`portability.md` section 4.7) |
| `import_apply` | `import-apply:<id>:<ms>` | `requestApply`, in the transaction that moves the run to APPLYING (one per organization at a time, `imports_applying_key`) | the writer's four phases; a run that fails after writing stays FAILED with its `import_items`, and applying it again finishes it |
| `organization_deletion` | `request:<id>` | an owner's or the operator's request (`org_id` null) | at the due date, hides the organization, deletes its bucket objects and then every row of it ([`deletion.md`](deletion.md)) |
| `organization_deletion_warning` | `request:<id>` | the same request | the owners' e-mail a week before the due date |
| `organization_deletion_notice` | `request:<id>:<notice>:<owner id>` | the transaction that schedules or cancels, and the warning for the owners it did not reach (`org_id` null) | one owner's e-mail, dropped when it is no longer true, tried again every 15 minutes while the provider provably did not take it |
| `deletion_objects` | `request:<id>` | the purge | deletes the purged organization's bucket keys once more a day later, then clears them |
| `account_deletion` | `request:<id>` | the person's request for their own account (`org_id` null) | at the due date, erases the account and hands the organizations where the person was alone to `organization_deletion`, due now; waits a day at a time while the account cannot go yet ([`deletion.md`](deletion.md), section 8) |
| `account_deletion_warning` | `request:<id>` | the same request | the person's e-mail a week before the due date |
| `account_deletion_objects` | `request:<id>` | the execution, when the person's Pessoal had files | deletes those files from the bucket right after, and again a day after their last upload URL expires, then clears the keys on the request |

Details in [`notifications.md`](notifications.md).
