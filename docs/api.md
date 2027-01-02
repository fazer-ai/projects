# The `/api/v1` surface: activity feed, idempotent writes and search

## In short

the `activities` table that is audit trail, `changes since` feed and outbox at once (**written by `recordActivity(tx, ...)` inside the mutation's own transaction, never after it**), why `GET /api/v1/changes` withholds rows younger than two seconds (ids are handed out before commit, so a reader with no delay loses a row permanently) and why `nextCursor` echoes the cursor on an empty page, plus the `Idempotency-Key` contract: the reservation row IS the lock, the same key with a different request is a 422, one still running is a 409, and the recorded response is stored encrypted because replaying a key creation returns the same live token. Also the search: the filter DSL and its one compiler (`compileFilter`, with `visibleWhere` always inside), relative dates resolved in the caller's `tz` with `Temporal` (`today` is the start of the local day, `between` is inclusive, `endOfMonth+1m` is the end of next month), why `not`/`neq` include tasks without the date, the My tasks/Today/Upcoming views as filters of the DSL itself (the old undated view stays as a deprecated alias), and saved views. Read before adding a write to `/api/v1`, a producer of activity, or anything that filters tasks.

Two things every agent needs: a way to ask "what changed since I last looked" without re-reading the world, and a way to retry a write without creating it twice. Both are answered by the same table. The third is search: one filter language for the search, the My tasks/Today/Upcoming views, their counters and saved views, with every relative date read in the caller's time zone ([below](#search-the-filter-dsl)).

The authentication and scope contract for these routes is in [`principals.md`](principals.md).

## `activities`: one table, three readers

- **The audit trail.** Who did what, to which entity, through which channel, with `before` and `after`.
- **The feed** `GET /api/v1/changes` polls.
- **The outbox** the notification dispatcher drains ([`notifications.md`](notifications.md)): `dispatchedAt IS NULL` is the pending queue, and the partial index `activities_pending_idx` is what keeps its scan proportional to that tail instead of to the whole history. A new producer is dispatched like any other activity; it only notifies someone if the dispatcher has a rule for its action.

**It is written by `recordActivity(tx, ...)` inside the transaction of the mutation it describes, never after it.** The helper takes the transaction client rather than reaching for the singleton, so "write it afterwards" is not a shape the call site can have by accident. A mutation that commits without its activity would leave the audit trail lying and the dispatcher with nothing to send; an activity that survives a rolled-back mutation would announce something that never happened. One transaction makes both impossible, and `integration-tests/activity.test.ts` forces a failure between the two writes to prove it.

`entityId` carries no foreign key on purpose: the entity is polymorphic (`TASK`, `PROJECT`, `PAGE`, `USER`, `LABEL`, `STATUS`, `JOB`, `SAVED_VIEW`, `LINK`), which is what lets comments, links and the feed serve the wiki of a later phase without a schema change.

**The entity is the subject, the actor is who acted.** An admin minting a key for an agent records `entityId` = the agent, `actorId` = the admin. Collapsing the two loses exactly the fact an audit trail exists for.

**Only a mutation that changed something is recorded.** Revoking an already-revoked key still answers 200 (revocation is idempotent), and records nothing: a feed that says "revoked" twice describes an event that did not happen. The same holds for `PATCH /admin/agents/:id`: a patch that resubmits the current name, an empty patch, or `deactivated: true` on an agent already deactivated answers 200 with the current state and writes neither the row nor an activity; `updateAgent` compares the patch against the preimage it holds under the row lock and drops what is already so.

### Producers so far

| action | entity | meta |
| --- | --- | --- |
| `api_key.created` | the key's **owner** | `keyId`, `prefix` (never the token, never its hash) |
| `api_key.revoked` | the key's owner | `keyId`, `prefix` (the same pair as the creation, so the two lines of one key's life match) |
| `agent.created` | the **agent** | — (`after` carries handle, name, timezone) |
| `agent.updated` | the agent | — (`before`/`after` carry only the fields the patch touched) |
| `user.updated` | the **caller itself** (`PATCH /me`), human or agent | none; `before`/`after` carry only the `name`, `handle` or `timezone` that changed, and the actor is the subject |
| `job.retried` | the **job** (`entityType: JOB`) | `kind`, `dedupeKey` (`before`/`after` carry the fields the retry changed: status, attempts, runAt, lastError). Nothing else about the queue is recorded; see [`jobs.md`](jobs.md) |

The project tree (issue #5) adds nine `project.*` verbs, listed in [`projects.md`](projects.md). Tasks (issue #6) add `task.*`, `label.*` and `status.*`, listed in [`data-model.md`](data-model.md). Comments, links and subscriptions (issue #7) add `comment.*`, `link.*` (on their own entity type, `LINK`) and `subscription.*`, listed in [`collaboration.md`](collaboration.md). Saved views (issue #8) add `saved_view.created`, `saved_view.updated` and `saved_view.deleted`, [below](#saved-views). Reminders (issue #88) add `reminder.added` and `reminder.removed` on the task (and `reminder.updated`, fazer-ai/projects#738), and `task.assigned` now carries `meta.atCreation: true` when the assignment was part of the task's creation ([`notifications.md`](notifications.md)). Review requests (fazer-ai/projects#259) add `review.requested`, `review.approved`, `review.changes_requested`, `review.canceled` and `review.cleared` on the task, listed in [`reviews.md`](reviews.md). Attachments (issue #210) add `task.attachment_added`, `task.attachment_removed` and `task.attachment_restored` on the task, with `meta { attachmentId, fileName, contentType, size }` ([`attachments.md`](attachments.md)).

Each later issue adds its own verbs. `action` is a string (`dominio.verbo`), not an enum, so that does not cost a migration each time. **But the code knows every one of them** (fazer-ai/projects#278): `ACTIVITY_ACTIONS` in `src/shared/activity.ts` lists the actions by the entity type they are recorded on, and `recordActivity` takes only an action from its entity's list, so a new verb is added there first or the producer fails to type-check. The task panel's feed (`useDescribeActivity`) switches over the TASK list with a `satisfies never`, so an action recorded on a task without a sentence in the feed fails `tsc` and never reaches a screen as `task.attachment_added`, which is how #234 shipped. Rows already in the table are still strings: an action the client does not know (a retired one, or a newer API) reads as a neutral "updated the task". See [`i18n.md`](i18n.md) for the rule that covers every identifier a screen names.

## `GET /api/v1/changes`

`?since=<cursor>&entityType=&limit=` with `read`. Ids ascending, `since=0` (the default) is the beginning of the feed, `limit` up to 500 (default 100). `since` goes through `parseCursor` (`src/shared/ids.ts`): the same signed-bigint range as every row id, with zero admitted, and a value past the ceiling is a 422 rather than the 500 PostgreSQL would answer with.

```json
{
  "data": [
    {
      "id": "12",
      "at": "2026-09-18T12:00:00.000Z",
      "actor": { "id": "7", "handle": "gabriel", "name": "Gabriel", "kind": "HUMAN", "avatarUrl": null, "owner": null },
      "via": "WEB",
      "action": "api_key.created",
      "entityType": "USER",
      "entityId": "7",
      "before": null,
      "after": { "name": "laptop", "scopes": ["read"], "expiresAt": null },
      "meta": { "keyId": "3", "prefix": "fzp_mXyHT2xm" },
      "redacted": false
    }
  ],
  "nextCursor": "12"
}
```

**`nextCursor` is the last id of the page, or the `since` it was given when nothing new has happened.** Not `0` and not `null`: a poller stores what it gets back, and either of those would rewind it to the start of the feed the first time nothing had happened, replaying the whole history. A page comes back empty only when nothing past `since` is visible to the caller, and it still advances, or a poller would rescan the same hidden run forever. With `entityType` it advances to the feed's high-water mark across every type, never to the last hidden row of the type asked for: that id told a reader filtering by `USER` when somebody else touched a key (issue #19). The high-water mark is the same number whether the type had hidden rows or none, so an empty filtered page says nothing about what was left out.

**Rows younger than two seconds are withheld, and this is the load-bearing part.** `bigserial` hands out ids when the row is inserted, not when the transaction commits, so a transaction that commits later can carry an id *below* one already committed. A reader with no delay would take the higher id as its cursor and never see the lower row again, with nothing to notice it by. The cost is that a write takes up to two seconds to show up in the feed; the alternative is a feed that silently loses rows, which is worse than a slow one.

**The guarantee, exactly: a row is never skipped as long as the transaction that wrote it commits within the window after writing it.** Two things make that the real interval and not a looser one. `activities.created_at` defaults to `clock_timestamp()`, the clock at the INSERT, and not to `now()`, which is the *start* of the transaction: stamped with the start, a row written late in a long transaction would be born already older than the window, surface the instant it committed, and be taken as a cursor while a lower id from a younger transaction was still in flight, so that lower row would be lost even though both transactions finished within two seconds. And every producer calls `recordActivity` as the last statement before its commit, so the interval between writing the activity and committing is the commit itself, not the whole request. **A producer writing more than one row uses `recordActivities` (one `createMany`), never `recordActivity` in a loop**: a membership PATCH touching many users, or a merge re-parenting many children, would otherwise hold the FIRST row's commit hostage to the whole loop, and at a few milliseconds per round trip a few hundred rows alone can exceed the window before the transaction is even done writing, let alone committing. Both halves are measured: `integration-tests/activity.test.ts` arranges the race (a transaction that takes the smaller id and commits last), arranges the transaction-start case (a transaction open for longer than the window before it writes, with a lower id in flight) and walks the cursor in each to prove nothing is skipped; `tests/prisma/activities-migration.test.ts` pins the column default in the migration. A write whose last steps may wait on a lock records its activities inside `activitiesLast(tx, run)`, which holds them back and inserts them in one batch once `run` returns (the tasks service does, since re-planning reminders waits on the task's status row). A transaction that holds its activity for longer than the window before committing is outside the guarantee; nothing in this codebase does that, and a producer that must should record the activity in a short final transaction of its own. The cutoff is read from the database's clock (`visibilityCutoff`), never from the process's, so the comparison is between two timestamps the same clock produced.

**The feed answers what the reader may see, and PostgreSQL decides it in the query that pages** (fazer-ai/projects#22). An activity on an entity the caller cannot open (a private project they are not a member of, someone else's personal project) is left out. `core` cannot import the modules that own visibility, so each registers a **predicate** with `registerVisibleEntities(entityType, (viewer) => Prisma.Sql)`: a boolean SQL expression over the activity row, which the feed names `a` (`a.entity_id` is the entity's id), true when this reader may see activities on that entity. `listChanges` ANDs one clause per registered type, `(a.entity_type <> 'X' OR COALESCE(<predicate>, false))`, into the one statement that reads the rows past `since` and cuts the visible ones to `limit`, so no id travels to the process and back: the parameters a poll sends depend on the reader and the registered types, never on how much of the history is hidden (measured on 5,000 hidden tasks: 20 parameters in two statements, where the previous design, which asked each module about a batch of candidate ids, sent 2,006 in three). The contract for a predicate:
- it is an expression over `a`, with the reader's ids as bound parameters (`Prisma.sql`), never interpolated;
- it is never NULL: a subquery test is an `EXISTS` or `NOT EXISTS`, and a comparison with a nullable column carries its own `IS NOT NULL`. The feed wraps it in `COALESCE(..., false)`, so a NULL that slips through hides the row rather than leaking it;
- it filters by privacy, not by deletion: `project.deleted` and `task.deleted` have to reach the clients that cached them, which is why the task and project predicates look at the rows whatever their `deleted_at`;
- a type with no predicate is visible to every reader.

The project privacy those predicates use is `privacySql` in `projects.service.ts`, `privacyWhere` written in SQL, and `integration-tests/changes.privacy-sql.test.ts` compares the two over every shape of project and every kind of reader, so one cannot change without the other. **A reader can also get a row as a former viewer, redacted** (fazer-ai/projects#204). A write that changes who sees a project records who could see it before as `meta.audienceBefore` (`{ everyone, userIds }`, admins left out since they see it either way) on the activity that can hide it (`project.moved` for a move into another branch or a child a merge re-parents, `project.updated` for a change of privacy, `project.member_removed` for a removed member, and `project.access_changed` for each sub-project below that lost someone). Deletions record it always, on `project.deleted` and `task.deleted` (the audience of the task's project), because the feed judges a deleted row against today's privacy and a later narrowing of the branch would hide the deletion from whoever cached the entity; `task.moved` records it on every move to another project (a task move, or a merge), since the target can narrow before a reader polls. The `project_access_inheritance` migration gives the history written before it the same field: every `PROJECT` row of a project it stops showing to everyone (deleted ones included) and every `TASK` row of a task in one gets `audienceBefore` = everyone, who saw it under the old rules, so a client whose cursor predates the deploy still gets those lines, redacted. The tasks module registers the same former-viewer clause for `TASK`. A task whose project merely turns private gets no line of its own: the project's line tells a client to drop the project, and with it its tasks. Besides the visibility predicates, a module registers a **former-viewer predicate** with `registerFormerViewers(entityType, (viewer) => Prisma.Sql)`, an expression over the activity row; the projects module's is "the reader is in `meta.audienceBefore`" (everyone, or their `visibleAs` among the ids). The paging statement computes both verdicts per row in one scan: a row the visibility predicate admits comes back whole, and a row only the former-viewer predicate admits comes back with `redacted: true` and nothing but its `id`, `at`, `via`, `action`, `entityType` and `entityId` (`actor`, `keyId`, `oauthClientId`, `before`, `after` and `meta` are null). That is the line that tells a client which cached the project to drop it, and it never carries what the write put into the project (a PATCH that makes a project private and rewrites its description in the same body would otherwise hand the new description to exactly the people it was hidden from). Every other row carries `redacted: false`. The clause reads the activity row, not the project, so it stays out of `privacySql` and out of the comparison above; `integration-tests/changes.audience-before.test.ts` covers it. **A row a reader sees in full can still name things they cannot see**, and a module filters its own entity's payloads with `registerPayloadFilter(entityType, (viewer, rows) => rows)`: the feed hands it this reader's full rows of that type, in page order, and answers what it hands back. The projects and tasks modules use it to turn every other project a project's or a task's activity names (a parent, a merge's source or target, where a task moved from or to) into `null` for a reader who cannot see that project (fazer-ai/projects#264, `docs/projects.md`). `audienceBefore` itself is routing, not part of what happened, and lists people the reader may have no business knowing about, so `serializeActivity` leaves it out of every answer (a `meta` holding nothing else answers `null`). A task is visible exactly when its project is (`taskVisibleSql`); a link unless one of its own activity rows names, on either end, a task the reader cannot see; someone else's personal saved view never. **`limit` is exact: there is no cap on how many hidden rows one read walks past.** A page is short only at the end of the feed, never because a stretch of history was hidden, so a reader drains the feed in as many polls as its visible rows need (measured: 300 visible rows behind 10,000 hidden ones, 4 polls, where the previous 2,000-row window took 9, 6 of them empty). The worst case is a reader who sees nothing past `since`, whose read walks every hidden row to the end: measured at about 3 ms for 10,000 hidden rows and 6.5 ms for 50,000. PostgreSQL builds each predicate's set once per statement (the visible tasks, the hidden links) and checks each row against it with a hash lookup, so that cost grows with the rows walked and with the size of those sets, not with a per-row query.

**Activities on a `USER` entity** (`api_key.*`, `user.updated`, `agent.*`) reach the person the entity is, the OWNER of an agent entity (fazer-ai/projects#80: a person follows their own agents' keys and lifecycle) and any caller holding the `admin` scope, nobody else: they carry key names, scopes and prefixes. An agent reads as its owner here as everywhere, so it sees its owner's entity and its sibling agents'. The scope decides, not the role, so an ADMIN reading through a key without `admin` sees only their own and their agents'. Its predicate lives in `principals.service.ts`: the reader's own id, or a user whose owner is the reader's owner, and every row for `admin`.

**Every activity recorded through an API key names the key.** `activities.actor_key_id` (`keyId` in the feed, null for the browser session and for `SYSTEM`) is stamped by `recordActivity` from an async context that `withRequestIdempotency` enters around the work with the principal's key (`src/api/lib/actor-key.ts`), so every write under `/api/v1` and every MCP write carries it without a service passing it by hand. Only rows whose channel is `API_KEY` or `MCP` get it: a side effect the app records as `SYSTEM` in the same request (a personal project created on the way) is the app's, not the key's. **An MCP write over an OAuth token names the client instead** (fazer-ai/projects#190): `activities.actor_oauth_client_id` (`oauthClientId` in the feed, a foreign key that goes null when an admin deletes the client) is stamped from the same context (`withActorCredential`), and `keyId` stays null on that row.

Ids cross the wire as **strings**, here and everywhere else in this API: JSON has no bigint (`JSON.stringify` throws on one) and a number would silently lose digits past 2^53.

## The request budget and its 429

Every request a key or an OAuth token makes under `/api/v1` (the export's routes excepted) counts against the budget of the **person** who owns the credential's agent, in the credential's organization (fazer-ai/projects#697 and #804, `saas.md` section 4): 500 a minute per person in the Cloud, `AGENT_REQUESTS_PER_MIN_PER_PERSON` on a self-hosted install (unset, no budget). Every agent of one person shares it, and no other person spends it. A browser session never counts. Over the budget the request is refused before any work:

```
HTTP/1.1 429 Too Many Requests
Retry-After: 17
RateLimit-Limit: 500
RateLimit-Remaining: 0
RateLimit-Reset: 17

{ "error": "Your agents used your budget of 500 API requests per minute in this organization. Retry in 17 s.",
  "code": "request_budget_exceeded", "retryAfterSeconds": 17, "limitPerMinute": 500,
  "hint": "Read changes with GET /api/v1/changes?since=... (or the changes_since tool) instead of polling lists." }
```

`Retry-After` is the wait until the sliding window admits one more request, so it can pass 60 seconds after a minute packed past the budget. **The refusal counts too**: a client that retries before `Retry-After` stays refused, so back off for the seconds given. A refused write did nothing, and the same `Idempotency-Key` retried after the wait runs once. The cheapest way to stay inside the budget is to read [`GET /api/v1/changes`](#get-apiv1changes) instead of polling lists. The person's use per day, with the refused requests, is `GET /api/v1/organization/usage` (Settings → Usage). The same refusal on MCP is a tool error, see [`mcp.md`](mcp.md).

## CORS for the browser

The playground of the API reference on docs.fazer.ai calls `/api/v1` straight from the reader's browser with the reader's own key, so the key never passes through a server of ours (fazer-ai/projects#987, fazer-ai/docs#12). `API_CORS_ORIGINS` lists the sites allowed to do that, comma-separated bare origins: unset is `https://docs.fazer.ai`, empty turns CORS off, and anything that is not an origin fails the boot. The whole policy is `src/api/lib/public-api-cors.ts`: the headers are set in `onRequest`, and the preflight is a route of its own (`OPTIONS /api/v1/*` in `src/app.ts`), so it goes through the limiters and the access log like any request:

- **Only the routes a key can call.** Which ones is read from each route's own declaration, `detail.security` (`isKeyRoute`, the table built at boot by `registerPublicApiRoutes`): the document's default (cookie or Bearer) and any declaration naming the Bearer answer CORS; the session-only routes under `/api/v1` (`[{ sessionCookie: [] }]`: agents, their keys, `/me/api-keys`, push) and the public ones (`[]`) answer none, nor do `/api/auth/*`, OAuth, MCP and `/.well-known/*`. A path that more than one template could answer is a key route only when every one of them is. The app's own pages are same-origin and need none, which is why the app no longer mounts `@elysiajs/cors`: that plugin wrote `Access-Control-Allow-Methods`, `-Allow-Headers` and `-Expose-Headers` on every request whatever its origin, and in development it reflected any origin on every route.
- **Every answer under `/api/v1` carries `Vary: Origin`**, whatever the origin and with none: a response the browser may cache (a photo is `private, max-age=300`) must not be reused for a listed origin after it was stored without CORS.
- **A listed origin** gets `Access-Control-Allow-Origin` with its own value and `Access-Control-Expose-Headers` on every answer, refusals, errors and 429s included, since they are set before the route runs. A preflight (`OPTIONS`) is a 204 with no credential checked, metered on the caller's IP budget: `Access-Control-Allow-Methods` naming only the method asked about (a list would be cached, and a method the same path keeps for a session would then skip its preflight), headers `Authorization, Content-Type, Idempotency-Key`, `Access-Control-Max-Age: 600`, `Cache-Control: no-store`.
- **Any other origin, or a route a key cannot call,** gets no CORS header at all; its preflight is the same 404 as an unrouted path.
- **No credentials, ever.** `Access-Control-Allow-Credentials` is never sent, so a browser never lets a page read an answer to a call that carried the session cookie. On top of that, a request whose `Origin` is listed signs nobody in by cookie on any route (`isListedCrossOrigin`, read by `src/api/lib/session-token.ts`, so the auth layer and the per-person limiter agree): docs.fazer.ai and projects.fazer.ai are one site, so `SameSite=Lax` would send the cookie along. The boot refuses a list naming one of the app's own origins (`PUBLIC_URL`, `PUBLIC_URL_ALIASES`, `refuseOwnOrigins`), so that never signs the app's own pages out.
- **Exposed headers:** `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `Retry-After`, `Idempotent-Replayed`, `Content-Disposition` (an export's file name when the app serves the zip itself), `X-Organization-Error` and `X-Organization-Error-Id` (a suspended organization's refusal), `WWW-Authenticate`, `X-Attachment-Size`, `X-Attachment-Shown` and `X-Attachment-Truncated`. Pagination is in the body ([`pagination.md`](pagination.md)) and there is no request id header. `Idempotency-Key-Unused` is read by the app's own pages and is not exposed. A route that starts sending a header a script should read adds it to `CORS_EXPOSE_HEADERS`; one that starts reading a request header adds it to `CORS_ALLOW_HEADERS`.

**What stops at the API.** The variable covers the app's answers, not the bucket's. A file's download (`GET /api/v1/attachments/:id/content`) redirects to a presigned GET on the bucket, and an upload is a presigned PUT to it, and the bucket's own CORS rule allows only `PUT` from the app's origin ([`attachments.md`](attachments.md)): from the playground the begin and complete calls work, the transfer itself does not, and changing `API_CORS_ORIGINS` does not change that. The text route (`/text`) and an export served by the app (no bucket) are answered by the app and are readable.

The rate limits and the request budget are unchanged: a call from the playground is a key's call like any other. `integration-tests/public-api-cors.test.ts` covers the cases above.

## `Idempotency-Key`

Accepted on writes under `/api/v1`, 1 to 128 characters. Implemented today on `POST /agents`, `POST /agents/:id/api-keys`, `PATCH /me`, `PATCH /me/notification-preferences`, `POST /notifications/read`, `POST /notifications/unread`, `POST /notifications/archive` and every write under `/projects`, `/tasks`, `/comments`, `/labels`, `/statuses`, `/saved-views` and `/webhooks` (its test left out); a route without the wrapper ignores the header rather than failing on it. Every MCP write tool takes the same key as its `idempotencyKey` argument and goes through the same wrapper and the same ledger (see [`mcp.md`](mcp.md)).

| Case | Answer |
| --- | --- |
| First call | the route's own response |
| Same key, same request | the **recorded response**, byte for byte, plus `Idempotent-Replayed: true`; a task route that rebuilds its answer for the caller (`reauthorize` in `taskWrite`: creating, editing, completing, reopening, moving, restoring a task) answers the task as it is now instead, with the same header (fazer-ai/projects#476) |
| Same key, different request | `422` |
| A task write its own rules refuse (a blank title, an unknown status) | `422` with `Idempotency-Key-Unused: true`: the key was looked up first, holds no answer and stays free, so nothing was saved under it by this call or an earlier one. A `422` from the body's schema comes before the lookup and does not carry it, nor does the one for a reused key (fazer-ai/projects#1366) |
| Same key, first call still running | `409` |
| Key longer than 128 characters | `422`, before anything runs |
| Same key, different user | independent: the ledger is scoped by principal |

"The same request" is the method, the path and the body, and for a task write whose effect depends on a query parameter, that parameter too: the route hands `taskWrite` the query it read and the ledger hashes it with the body (`ledgerBody`), so `DELETE /tasks/:id/review?reviewId=` with the same key and another `reviewId` is a different request. A fence test (`tests/api/features/tasks/write-query-fence.test.ts`) fails on a write route that reads the query without handing it over.

**The reservation row is the lock.** `withIdempotency` inserts `(principalUserId, key)` *before* running the handler, so the unique constraint is what decides the answer for a second call: the insert either wins or fails, and the row it collided with says whether the first call finished. Reserving after the work would leave the window the whole thing exists to close. A handler that throws releases its reservation, or a retry of a write that never happened would answer 409 until the TTL ran out.

**A reservation left incomplete for longer than `IDEMPOTENCY_STALE_MS` (60 s) is treated as abandoned and taken over.** A process that dies between reserving and completing leaves a row nothing will ever finish, and without a takeover every retry of that write would answer 409 until the 24 h TTL. The takeover is a `deleteMany` conditioned on the staleness, so only one of several racing retries wins it, and the loser asks the row again. **Completion and release then address the reservation by its own id, never by `(principalUserId, key)`.** A worker that merely stalled past the window (rather than died) may resume to find a retry has taken its key over and completed; addressed by key, its completion would commit a second mutation and overwrite the response the retry recorded, and its error path would delete the retry's reservation. Addressed by id, it finds no incomplete row of its own, its transaction rolls back with the work inside it, and it answers what the retry recorded (or 409 while the retry still runs). `integration-tests/idempotency.test.ts` runs that sequence for real: a worker whose reservation is aged and taken over from inside its own `run`.

**Two requests are "the same request" when method, path and body match.** The body is canonicalized by sorting object keys, because JSON object order carries no meaning and a client that serializes differently on the retry is still retrying. Array order is left alone: it is data, and normalizing it would make this layer decide that two different requests are one.

**`responseBody` is stored encrypted (`encryptJson`).** Replaying `POST /agents/:id/api-keys` has to return the same token, which means a live credential sits in this table for the 24 h TTL. Issue #2 established that a token is never at rest in the clear, and this is the same token: anyone who reads the database gets ciphertext, and the key lives in the environment. The alternative, not applying idempotency to that route, would leave the one write where a lost response is most expensive without a safe retry.

TTL is 24 h. `purgeExpiredIdempotencyKeys(now)` deletes only rows already past their expiry and takes the clock as an argument; the `idempotency_purge` job calls it once per hour ([`jobs.md`](jobs.md)).

**A committed write keeps rereading instead of answering 503 (fazer-ai/projects#770).** After the ledger's transaction commits, a write rereads what it wrote for the credential asking (`reauthorize` on REST, `present` on MCP), and a 503 there told a client to retry a write that had happened: without a key the retry made it twice. A transient failure of that reread is tried again (`presentCommitted` in `src/api/lib/after-commit.ts`): on the request that did the work up to 9 times, about 20 s of a pool that cannot hand out a connection (kept inside the server's 30 s idle timeout, so the socket does not close on a committed write; every attempt races what is left of 20 s from the first, so a query still waiting for a connection does not hold the answer past it), and on a replay 3 times, after which it answers 503, safe to retry with its key. The recorded body is never answered in place of the reread: it was built before the commit and is not reauthorized, so a project made private and renamed between the write's lock and its final read would reach a credential that cannot see it. A 503 for a committed write therefore remains possible only past those 20 s.

## Refusal codes

fazer-ai/projects#727. `error` is a sentence for a person, in their language, so a client never branches on it. A 422 that a rule of the task family, a project or a saved view refuses also answers `code`, the rule's name, which is the same in every language and never changes once released:

```json
{ "error": "Every label must be an existing label", "code": "unknown_label" }
```

| Refusal | `code` |
| --- | --- |
| Task fields | `agent_needs_project`, `foreign_inbox`, `project_merged`, `unknown_status`, `status_outside_workflow`, `unknown_assignee`, `not_a_member`, `unknown_label`, `title_blank`, `invalid_date`, `invalid_timezone`, `all_day_mismatch`, `reorder_duplicate`, `reorder_projects`, `reopen_not_undoable`, `merge_self`, `labels_conflict`, `assignees_conflict` |
| Links | `link_self`, `link_cycle` |
| Labels and comments | `label_title_blank`, `comment_blank`, `comment_reaction_emoji` |
| Reviews | `review_self`, `review_unknown_approver`, `review_not_a_member`, `review_approver_cannot_see`, `review_task_closed`, `review_comment_blank`, `review_on_approve_invalid` |
| Reminders | `reminder_shape`, `reminder_in_past`, `reminder_offset`, `reminder_not_a_member`, `reminder_recipient`, `reminder_limit` |
| Statuses | `status_duplicate_id`, `status_duplicate_external_id`, `status_no_default`, `status_multiple_defaults`, `status_default_closed`, `status_no_done`, `status_name_blank`, `status_unknown`, `status_in_use`, `status_category_in_use` |
| Workflows | `workflow_name_blank`, `workflow_in_use`, `workflow_default` |
| Attachments | `attachment_invalid_type`, `attachment_invalid_sha256`, `attachment_invalid_base64`, `attachment_empty`, `attachment_not_uploaded`, `attachment_mismatch`, `attachment_no_preview`, `attachment_not_text` |
| Recurrence | `recurrence_spec_or_rrule`, `recurrence_no_date`, `recurrence_never_occurs`, `recurrence_mode_conflict`, `recurrence_invalid_dtstart`, `recurrence_timezone_conflict`, `recurrence_spec_empty`, `recurrence_spec_unknown`, `recurrence_spec_month_day`, `recurrence_spec_weekday`, `recurrence_spec_interval`, `recurrence_spec_rrule`, `recurrence_spec_from_completion` |
| Projects | `project_cycle`, `project_tree_too_deep`, `project_inbox_locked`, `project_into_inbox`, `project_merge_self`, `project_already_merged`, `project_has_children`, `project_not_empty`, `project_before_not_sibling`, `project_unknown_member`, `project_not_a_member`, `project_title_blank`, `project_access_at_root`, `project_access_public_below_private`, `project_access_conflict`, `project_icon_emoji`, `project_icon_image_alone`, `project_members_conflict`, `photo_type`, `photo_pixels` |
| Saved views | `view_name_blank`, `view_slug_invalid`, `view_unknown_label`, `view_unknown_status`, `view_incomplete` |

- **No `code` on a 422** means the request failed its schema, or repeated an `Idempotency-Key` with another body.
- **MCP answers the same name in `reason`**, beside its own small set of codes ([`mcp.md`](mcp.md)): `{ code: "unprocessable", message, reason: "unknown_label" }`. A label title or a handle nobody has answers it as an unknown id does (fazer-ai/projects#1653).
- **Other statuses** keep their status as the answer to branch on. A 409 names its `code` only where the route's schema says so, and one without it can be an `Idempotency-Key` still running, which the offline queue sends again.
- The table lives in `src/api/features/tasks/tasks/refusal-codes.ts`, keyed by each rule's type, so a new rule does not compile without a code. The OpenAPI spec lists the codes once, in the Tasks tag. `tests/api/features/tasks/refusal-codes.test.ts` fails when this section and the code disagree, or when two rules share a name.

## Search: the filter DSL

One filter language serves the task search, the My tasks/Today/Upcoming views, their counters and saved views, and the Kanban and the Gantt. The grammar and its validation live in `src/shared/filter-dsl.ts` (isomorphic: the client builds and checks the same filters), the relative dates in `src/shared/dates.ts`, and the one compiler to a Prisma `where` in `src/api/features/tasks/tasks/tasks.filter.ts` (`compileFilter`). Every filter is compiled with the caller's project visibility inside it (`taskVisibleWhere`, which is `projects.visibleWhere` plus "not in the trash"), so a filter can narrow what a person sees and never widen it: searching someone else's private project answers `total: 0`, not a 404, and says nothing about what is in it.

| Route | Scope | Answer |
| --- | --- | --- |
| `POST /tasks/search { filter?, sort?, limit?, offset?, tz? }` | read | `{ data, total, limit, offset, meta: { resolved, tz } }` |
| `GET /tasks?filter=<json>&sort=&limit=&offset=&tz=` | read | the same, for a client that can only GET |
| `GET /views/today?tz=` | read | `{ overdue, today, inProgress, awaitingReview, waiting, counts: { overdue, today, todayTotal, inProgress, awaitingReview, waiting } }` |
| `GET /views/upcoming?days=7&tz=` | read | `{ days: [{ date, tasks }], total }` |
| `GET /views/mine?filter=<json>&sort=&limit=&offset=&tz=` | read | `{ data, total, limit, offset, groups, meta: { resolved, tz } }`, every task with its `due` group, `overdue` and `reason` |
| `GET /views/mine/today?filter=<json>&sort=&flat=&tz=` | read | `GET /views/today`'s answer, narrowed by `filter` and ordered by `sort` |
| `GET /views/mine/upcoming?filter=<json>&sort=&flat=&tz=` | read | `GET /views/upcoming`'s answer (7 days), narrowed by `filter` and ordered by `sort` |
| `GET /views/counts?tz=&filter=&days=` | read | `{ overdue, today, todayTotal, inProgress, upcoming, mine, noDate, awaitingReview, waitingOnOthers }`; `filter` narrows every counter as it narrows the lists; `days` (1 to 60, default 7) is the window of `upcoming` alone, as `GET /views/upcoming` takes it |
| `GET /views/reviews?waitingOn=me\|others&filter=&limit=&offset=&tz=` | read | `{ data, total, limit, offset }`: the tasks under review, waiting on me or on others, narrowed by `filter` (and `total` with them) ([`reviews.md`](reviews.md)) |
| `GET /people/:handle` | read | `{ id, handle, name, kind, timezone, avatarUrl, owner }`, the person card; `owner` is `{ id, handle, name, avatarUrl }` for an agent, null for a human |
| `GET /people/:handle/tasks?agents=&filter=<json>&sort=&limit=&offset=&tz=` | read | `GET /views/mine`'s shape, of the tasks assigned to that person |
| `GET /people/:handle/tasks/today` and `/upcoming` `?agents=&filter=<json>&sort=&flat=&limit=&offset=&tz=` | read | `GET /views/mine/today`'s and `GET /views/mine/upcoming`'s shapes, of that person |
| `GET /people/:handle/tasks/completed?agents=&limit=&offset=&tz=` | read | a search page of what they delivered in the last 7 days, newest first: tasks closed for good and each completion of a recurring task, each row with `completedAt` and `completionId` |
| `GET /people/:handle/tasks/counts?agents=&tz=` | read | `{ person, includeAgents, assigneeIds, counts: { overdue, today, todayTotal, upcoming, all, completed } }` |
| `GET/POST /saved-views`, `GET/PATCH/DELETE /saved-views/:id`, `GET /saved-views/:id/tasks` | read / write | [below](#saved-views) |
| `GET/POST /webhooks`, `PATCH/DELETE /webhooks/:id` and the routes under it | read / write | [`webhooks.md`](webhooks.md) |

`limit` is 1 to 200 (default 50), and a `limit` of 201 is Elysia's own 422. Without a `filter` the search lists every task the caller can see.

### Grammar

A node is exactly one of:

- `{ "and": [node, ...] }`: every child matches. `{ "and": [] }` matches everything.
- `{ "or": [node, ...] }`: at least one child matches. `{ "or": [] }` matches nothing.
- `{ "not": node }`: the child does not match.
- a condition `{ "field": ..., "op": ..., "value": ... }`, plus `"includeChildren": true` on `project` only.

A filter is at most 10 levels deep and 200 nodes, and a list operand holds 1 to 200 values. An unknown key anywhere is refused rather than ignored, because an ignored typo silently widens the result.

| Field | Value | Operators |
| --- | --- | --- |
| `project` | a project id | `eq neq in nin`; `includeChildren: true` adds every descendant of the project(s) |
| `status` | a status id | `eq neq in nin` |
| `statusCategory` | `BACKLOG TODO IN_PROGRESS DONE CANCELED` | `eq neq in nin` |
| `done` | `true` / `false` | `eq` |
| `assignee` | a user id or `"me"` | `eq neq in nin empty notEmpty` |
| `creator` | a user id or `"me"` | `eq neq in nin` |
| `creatorKind` | `HUMAN AGENT` | `eq neq in nin` |
| `label` | a label id | `eq neq in nin empty notEmpty` |
| `priority` | an integer 0 to 5 | `eq neq in nin lt lte gt gte between` |
| `dueAt`, `startAt`, `doneAt` | a date (below) | `eq neq lt lte gt gte between empty notEmpty` |
| `createdAt`, `updatedAt` | a date | `eq neq lt lte gt gte between` |
| `projectArchived` | `true` / `false` | `eq`: whether the task's own project is archived (its parent's archive does not count) |
| `recurring` | `true` / `false` | `eq` (no task is recurring until issue #9) |
| `reviewer` | a user id or `"me"` | `eq neq in nin empty notEmpty`: the approver of the task's open review request; `"me"` covers my agents ([`reviews.md`](reviews.md)) |
| `reviewRequester` | a user id or `"me"` | `eq neq in nin`: who asked for the open review request |
| `externalId` | a string, 1 to 255 characters | `eq neq in nin empty notEmpty` |
| `text` | a string, 1 to 200 characters | `contains` |
| `mentions` | a user id or `"me"` | `eq neq in nin empty notEmpty` |

- Ids are strings, like everywhere in this API; a JSON number is also taken and normalized. `"me"` is the caller, whoever reads (a shared saved view shows each reader their own tasks). For an agent, `"me"` is its owner (fazer-ai/projects#80: an agent reads through its owner's eyes). On `creator`, and only there, `"me"` also takes in the person's agents: a task one of my agents created is mine, so it counts in My tasks, in every "mine" view and in their counters (`creator eq me` compiles to "created by me, or by an agent whose owner is me"; `neq me` excludes both). `assignee` and `mentions` read `"me"` as the person alone.
- `eq` on a field that holds several values (`assignee`, `label`, `mentions`) means "among them", `neq` "not among them"; `empty` means none at all.
- `between` takes `[from, to]` and is **inclusive at both ends**. `in`/`nin` take a list; `empty`/`notEmpty` take no value (a `null` is tolerated).
- **`done` is the tasks service's `openTaskWhere`**, the same definition the project tree's `openCount` uses: open is not completed, not in a `CANCELED` status, not in the trash. `done: true` is completed or cancelled.
- **`not` and `neq` are the complement.** `{ "not": { "field": "dueAt", "op": "lt", "value": "today" } }` includes the tasks with no due date, and `dueAt neq X` includes them too. In SQL `due_at < x` is NULL, not false, for a row without a date, and `NOT NULL` is still NULL, so the compiler guards every comparison on a nullable column with `IS NOT NULL` to keep each condition true or false.
- `text` matches the generated `search_vector` (the title and the description without markup, `simple` configuration, see [`data-model.md`](data-model.md)). The query is never tokenized in JavaScript: it is handed to PostgreSQL itself (`unnest(to_tsvector('simple', text))`), the exact same parser and config that indexed the document, and every lexeme it comes back with has to be the start of a word in the task, so `relat` finds `relatório` and `fecha relat` needs both. Because the query's lexemes are read back from PostgreSQL rather than approximated, whatever PostgreSQL treats as ONE token on either side of the search stays one token on both: `contato@exemplo.example` finds `contato@exemplo.example.net`, `AT&T` finds `AT&T` (not the unmatchable "att" a naive split-and-delete would produce), and a URI scheme (`https://`) contributes no lexeme on either side, so `https://exemplo.com/pagina` finds a task with that URL even wrapped in punctuation (`(https://exemplo.com/pagina)`). Earlier revisions of this search hand-rolled the tokenization in JavaScript to approximate PostgreSQL's own rules, and each approximation missed another edge (a compound token torn apart, an operator character deleted instead of split on, a URI scheme left in as an unmatchable term, a backslash gluing two words together); reading PostgreSQL's own lexemes back removes the second tokenizer instead of patching it again. Accents are compared as written: `relatorio` does not find `relatório`.
- `text` that is a task's id also finds that task (fazer-ai/projects#450): `412`, `#412` or the task's link (`/t/412`, with any origin, query or fragment after it; `taskIdInSearch` in `src/shared/task-search.ts`). The id is one more match of the same condition, never a replacement: the words still match as above (`#412` also finds a task that says "412"), the rest of the filter still applies, and the task must be visible and out of the trash like any other. `POST /tasks/search` (and `tasks_search`, the header's search and the link picker, which call it) lists a task named by its id first, in any sort, counted once in `total`; the pages after the first start with the words' matches. Ids past PostgreSQL's `bigint` are not ids.

### Dates

A date operand is one of:

- a **relative date** (table below), resolved in `tz`;
- a **calendar date** `YYYY-MM-DD`: where that day starts in `tz` (`dueAt lt 2026-10-01` is "before October"; unlike a task's own input, where a bare date is the whole day at noon);
- an **ISO 8601 instant with an offset or `Z`**, taken as that exact instant. A timestamp without an offset is a 422: guessing the zone is what makes a filter round in UTC.

`tz` is the request's (an IANA name, 422 otherwise), else the caller's own `timezone`. Resolution uses `Temporal`, so a day across a daylight-saving change is 23 or 25 hours long and a day whose midnight does not exist starts at its first real instant.

| Expression | Resolves to | 22:00 of Wed 2026-09-23 in `America/Sao_Paulo` |
| --- | --- | --- |
| `now` | the request's instant | `2026-09-23T22:00:00-03:00` |
| `today`, `hoje` | the start of today | `2026-09-23T00:00:00-03:00` |
| `tomorrow`, `amanhã` (also `amanha`) | the start of tomorrow | `2026-09-24T00:00:00-03:00` |
| `yesterday`, `ontem` | the start of yesterday | `2026-09-22T00:00:00-03:00` |
| `startOfWeek` | Monday 00:00 of this week (weeks start on Monday) | `2026-09-21T00:00:00-03:00` |
| `endOfWeek` | the last millisecond of Sunday | `2026-09-27T23:59:59.999-03:00` |
| `startOfMonth` | the first day of the month, 00:00 | `2026-09-01T00:00:00-03:00` |
| `endOfMonth` | the last millisecond of the month | `2026-09-30T23:59:59.999-03:00` |
| any of them + `[+-]N[dwm]` | moved N days, weeks or months in the local calendar | `today+1d` = `tomorrow`; `now+2d` = `2026-09-25T22:00:00-03:00` |

- `today` is the **start** of the local day, so "by the end of today" is `dueAt lt today+1d` (or `lt tomorrow`).
- The `end*` bases are the last millisecond of the period (the precision the database stores), computed from the start of the NEXT period and moved by the suffix before stepping back, so `endOfMonth+1m` is the end of next month (`2026-10-31T23:59:59.999-03:00`), not October 30. That is also why `between [startOfWeek, endOfWeek]` is exactly the week.
- `now` keeps its wall-clock time when moved by days (`now-1d` across a daylight-saving change is still the same hour yesterday). `N` has at most four digits.
- Spelling is case-insensitive (`StartOfWeek`, `HOJE`), with no inner spaces.
- **A whole day is the day its author picked, for every caller** (fazer-ai/projects#231). On `dueAt` and `startAt` an exact time is compared as the instant it is, and a whole day (stored as noon in the task's own `timezone`) as that same calendar day in `tz`: an all-day task of São Paulo due on the 12th is overdue on the 13th in Tokyo, and in Today there on the 12th, even though its noon is already Tokyo's 13th. The compiler does it by moving each bound to the same day in every other zone that holds whole-day tasks (`allDayBound` in `src/shared/dates.ts`, one branch per zone), and the views read a task already on the page through `taskDay` (`src/shared/task-day.ts`), the reading the client's chip and groups use too, so a task's group, its chip and the counters agree. `tests/shared/task-day-fence.test.ts` fails on a task's date compared as an instant or read as a day in another zone anywhere in `src/`.
- **`meta.resolved`** maps every relative expression and calendar date of the request, as written, to the instant it became, in ISO with the offset of `tz`. An instant written with its own offset is not listed.
- **The words mean the same day in a task's input.** `POST /tasks { dueAt: "amanhã" }` (issue #6) and a filter's `amanhã` go through one parser and one clock (`src/api/lib/clock.ts`), so a task created "for tomorrow" is found by `dueAt between [amanhã, amanhã+1d)` and listed under tomorrow in Upcoming.

### Sort

`sort` is `[{ "field": ..., "dir": "asc" | "desc" }]` (`dir` defaults to `asc`), most significant first, over `dueAt`, `startAt`, `priority`, `createdAt`, `updatedAt`, `title` and `sortOrder`, each at most once. Tasks without a value come **last in both directions**, and the id breaks every tie, so a page boundary never shuffles. The default is `sortOrder`, each project's manual order, except for a search with a `text` condition, whose default is `relevance`.

**`relevance` is the order of a text search** (fazer-ai/projects#582), best match first: the task the text names by its id, then a title that starts with a text the task matched (accents, case and runs of spaces ignored), then the sum of each text's `ts_rank` over `search_vector` (where the title weighs `A` and the description `B`), open before closed, the most recently updated, and the id. It is a whole order, so it stands alone (`[{ "field": "relevance" }]`, `asc` only; with any other item, or `desc`, it is a 422), and it needs a `text` condition (a 422 at `/sort/0/field` otherwise, also when a saved view is created or changed into that pair, so a view can never store a sort its own tasks would refuse). A task of the filter that no text matches (a `text` inside an `or`) ranks 0 and follows the matches in the same order. It is ranked in memory (`relevanceOrder` in `tasks.filter.ts`) over at most the 20,000 tasks every lookup is bounded by; a filter past that is the same `filterTooBroad` 422. Only the search takes it (`POST /tasks/search`, `GET /tasks`, a saved view's tasks, `tasks_search`): the views (My tasks, Today, Upcoming, Reviews, a person's page) keep their own orders and refuse it. Before it, every picker that searched by text (the editor's `#`, the header's search, the link picker) asked for `updatedAt desc`, so a closed task edited yesterday that mentioned the word came ahead of an open one titled exactly what was typed, and with a limit of 8 the better match could drop out of the list. A board under its search box sends its manual order as `sortOrder` itself, so searching never reorders what the reader drags. In `GET /tasks` the same thing is written `sort=dueAt,-priority` (a leading `-` is descending; `priority:desc` and the JSON list are also read).

### Errors

A filter, sort or `tz` that cannot be read is a **422** that names where, instead of Elysia's report of a failing union (TypeBox reports a union at the union, never at the node inside it that is wrong, which is why the routes take `filter` and `sort` as any JSON and let the shared validators check them):

```json
{ "error": "Invalid filter (/filter/and/1): Operator \"contains\" is not allowed for field \"dueAt\"; it takes eq, neq, lt, lte, gt, gte, between, empty, notEmpty", "path": "/filter/and/1", "code": "operatorNotAllowed" }
```

`path` is a JSON Pointer into the request: the invalid **node** of the filter (`/filter/or/1/not`), the sort item (`/sort/0/field`, or `/sort/1` in the query-string form), or `/tz`. `code` is one of `invalidNode`, `unknownKey`, `unknownField`, `unknownOperator`, `operatorNotAllowed`, `invalidValue`, `tooDeep`, `tooManyNodes`, `invalidSort`, `invalidTimezone` or `invalidJson` (the `filter` of `GET /tasks` is not JSON). The headline of `error` is translated; the detail after it names fields and operators, which are the DSL's own words in any language. The published document shows the grammar as the `FilterNode` and `TaskSort` schemas.

## Views

The views are filters of the DSL itself (`src/shared/view-filters.ts`), compiled by the same `compileFilter` (`myTasksWhere`, `dueGroupWhere`, `todayWhere`, `todayTotalWhere`, `overdueWhere`, `upcomingWhere` in `tasks.filter.ts`). A search or a saved view with one of these filters is the same query, and so is each view's counter.

**Mine** is assigned to me, or created by me (or by one of my agents, see `creator` above) and assigned to nobody:

```json
{ "or": [
  { "field": "assignee", "op": "eq", "value": "me" },
  { "and": [ { "field": "creator", "op": "eq", "value": "me" }, { "field": "assignee", "op": "empty" } ] }
] }
```

**Open** is `{ "field": "done", "op": "eq", "value": false }`: not completed and not cancelled.

**Active** is `{ "field": "projectArchived", "op": "eq", "value": false }` (fazer-ai/projects#225). Every personal view below (My tasks and its groups, Today and its buckets, Upcoming) carries it next to open and mine, so archiving a project takes its tasks out of all of them, out of every counter of `GET /views/counts` and `views_counts`. They are not touched: the archived project's own list (`GET /projects/:id/tasks`) and a search inside it still show them, and unarchiving puts them back in the views. The condition reads the task's own project only. Archiving does not cascade to subprojects, so a subproject that is not archived keeps its tasks in the views even when its parent is archived, the same answer its own project page gives. Active is not part of mine: the board's "mine" quick filter is mine alone and keeps working on an archived project's board.

**My tasks** (fazer-ai/projects#84) is open, mine and active, dated or not, in any project the caller sees: `{ "and": [open, mine, active] }`. `GET /views/mine` pages it (default order: due date, dateless last, then start date, then priority; `sort` takes what `GET /tasks` takes) and gives every task its `due` group in `tz`. Today is what the word counts everywhere (fazer-ai/projects#220): due or started by the end of today, overdue included, so it is the Today view's `overdue` and `today` buckets together and its size is `todayTotal`. A task that started yesterday and is due next week is in Today here and in `GET /views/today` alike. Every task also carries `overdue`, true for a task of Today due before today: a client lists those first in the group (the web does, whatever the sort) and keeps their red date. The other groups go by the due date, minus what is already today:

| `due` | Filter (besides open, mine and active) |
| --- | --- |
| `today` | `dueAt lt tomorrow` or `startAt lt tomorrow` (`todayTotalCondition`: the Today view's `overdue` and `today` buckets) |
| `next7` | Upcoming's own condition (fazer-ai/projects#216): `not (dueAt lt tomorrow)`, `not (startAt lt tomorrow)`, and `dueAt` or `startAt` in `[tomorrow, tomorrow+7d)` |
| `later` | `dueAt gte tomorrow+7d`, `not (startAt lt tomorrow+7d)` |
| `noDate` | `dueAt empty`, `not (startAt lt tomorrow+7d)`: no due date, and no start before the end of the window, so a task that starts after the window and has no due date is here (the web names this group "No due date" and shows that start on the row) |

The groups partition the list. The default order is the due date, so the groups read top to bottom except for a task that is in Today because it started: it keeps its due date's place (or the end, with no due date). `due` is what says its group, and a client that shows the groups groups by it, after reading every page. `groups` has the size of each, counted over the same filters in the same `REPEATABLE READ` snapshot as the page, and `due` is read against the very instants those filters resolved to (`meta.resolved` shows `today`, `tomorrow` and `tomorrow+7d`), so a task's `due` and the group sizes cannot disagree about which day is today. Every task also carries `reason`, the date that put it in its group (fazer-ai/projects#222), read as `GET /views/today` and `GET /views/upcoming` read theirs: in `today` it is `due` for a task due before tomorrow (overdue included) and `start` otherwise; in `next7` it is the earliest of its dates in the window, `due` or `start`; in `later` it is `due`; in `noDate` it is `null`. A task that started yesterday and is due in three weeks is in `today` with `reason: "start"`, and a client that shows a date or postpones the task reads `reason` to pick which one: the web's "Postpone to tomorrow" moves that start, not the due date. `filter` narrows the view and its groups alike (`{ and: [myTasks, filter] }`), which is how the web's search box narrows the page.

**Today** is open, mine, active, and `dueAt lt tomorrow` or `startAt lt tomorrow` or `statusCategory eq IN_PROGRESS`, in three buckets taken in this order, so a task lands in one only:

| Bucket | Filter (besides open, mine and active) | `reason` |
| --- | --- | --- |
| `overdue` | `dueAt lt today` | `due` |
| `today` | `not (dueAt lt today)` and (`dueAt lt tomorrow` or `startAt lt tomorrow`) | `due` when due before tomorrow, else `start` |
| `inProgress` | `statusCategory eq IN_PROGRESS`, `not (dueAt lt tomorrow)`, `not (startAt lt tomorrow)` | `status` |

**A task with an open review request is in none of the three buckets** (fazer-ai/projects#259, [`reviews.md`](reviews.md)): each of them, and `todayTotal`, also carries `reviewer empty`. The view answers two more lists, oldest request first: `awaitingReview`, the open tasks whose request is with me whatever their dates and assignees, and `waiting`, the tasks under someone else's review that are mine or that I asked about. My tasks and Upcoming keep a task under review where its dates put it, so My tasks' `today` group can hold more than Today does.

Today, the number every "Today" shows (the web sidebar, the Today tab's title), is `overdue` + `today` + `awaitingReview`: `counts.todayTotal`. `waiting` is in no number. `inProgress` is a section of its own on the Today page, with its own number, and is never added to it (fazer-ai/projects#220).

`overdue` is `dueAt < today`, the start of the local day in `tz`: a task due at 20:00 today is not overdue at 22:00, it is today's. The same instant is another day in another zone. At 22:00 in São Paulo it is already 01:00 of the next day in UTC, so with `tz=UTC` a task due 20:00 in São Paulo (23:00 UTC of the day before) is overdue, and one due 23:30 in São Paulo (02:30 UTC, today there) is still today's. Each bucket lists up to 200 tasks, ordered by due date, then start date, then priority; `counts` always has the full sizes. A saved view with the Today filter lists the three buckets flattened.

**Upcoming** is open, mine, active, `dueAt` or `startAt` in `[tomorrow, tomorrow+Nd)`, and neither overdue nor Today (`not (dueAt lt tomorrow)`, `not (startAt lt tomorrow)`), with `days` from 1 to 60 (default 7). A task is in one of Overdue, Today and Upcoming (fazer-ai/projects#216): one that started and is due on Sunday is in Today, not under Sunday too, and with the default 7 days Upcoming is exactly My tasks' `next7` group, so the sidebar counter and the group always agree. `days` has one entry per local date of the window, empty ones included; a task is listed once, under the earliest of its dates that falls in the window, with `reason` `due` or `start`. It lists up to 500 tasks; `total` is the full count.

**My tasks' Today and Next 7 days scopes.** The web shows Today and Upcoming as scopes of My tasks, on the same board as All, so their search and sort have to reach the API. `GET /views/mine/today` and `GET /views/mine/upcoming` are those two views with a `filter` ANDed to every part of them (each Today bucket and its count, Upcoming's window and its `total`) and a `sort` that replaces the view's order inside each bucket or day. `flat=true` adds `order`, the ids of every listed task across the buckets or days in that order (or the view's), merged by the database in the same snapshot, so a board grouped another way (by project, status, priority, or not at all) follows the sort instead of a bucket's order. With neither they answer exactly what `GET /views/today` and `GET /views/upcoming` answer, which the tests compare whole; so does the filter the web sends when nothing is searched (the view's own filter and open, which is what "Save as view" keeps). `GET /views/today` and `GET /views/upcoming` themselves take no filter and stay as they were.

**Counters.** `GET /views/counts` answers `todayTotal`, the size of Today (`overdue` + `today`, counted over `todayTotalWhere`, plus `awaitingReview`, what waits on my review), which is the number to show for Today: the sidebar reads it, and no client adds buckets up on its own (fazer-ai/projects#220). `overdue`, `today` and `inProgress` stay as the Today view's buckets: `today` keeps meaning the part that is not overdue, as the skill has always read it, and `inProgress` is not part of Today. Then the sizes of Upcoming (7 days), of My tasks (`mine`) and of its `noDate` group (no due date and no start before the end of the 7-day window, shown as "No due date" on the web). They are one `COUNT` each over the very `where`s the lists compile, run in one `REPEATABLE READ` transaction so they read one snapshot, and `GET /views/today` and `GET /views/mine` read their lists and their counts the same way. `days` (fazer-ai/projects#230, 1 to 60, default 7, refused out of range as `GET /views/upcoming` refuses it) is the window of `upcoming` alone, so the counter is the size of `GET /views/upcoming` asked with the same `days`; My tasks' `next7` group, `noDate` and every other counter stay on the 7-day window, which is what the sidebar and My tasks read. `filter` (the search DSL, as JSON, fazer-ai/projects#255) is ANDed to every one of them, so the numbers beside a searched list are that list's: My tasks' tab titles read theirs with the board's search through it, as a person's page does with `GET /people/:handle/tasks/counts`. The sidebar reads them without it. Not a single `count(*) FILTER (...)` statement: that needs the filters as SQL, Prisma cannot render a `where` as SQL, and a second compiler to SQL is exactly the drift between lists and counters this design exists to prevent.

The Today buckets are exclusive; the views are not exclusive of each other. An in-progress task with no date is in the Today page's In progress section (`inProgress`) and in My tasks' `noDate` group; one due in 20 days is in In progress and in `later`, and one due this week in In progress and in `next7`. My tasks' groups go by dates only, and In progress by the status only, so that overlap is by design; it never reaches the Today number.

**A person's page** (fazer-ai/projects#248). `GET /people/:handle/tasks`, `/tasks/today`, `/tasks/upcoming` and `/tasks/counts` are My tasks' views with one part swapped: where every filter above says `mine`, these say "assigned to this person", `{ "field": "assignee", "op": "in", "value": [id] }` (`assignedToFilter` in `src/shared/view-filters.ts`, which every view filter takes as its `whose`). A task the person created with nobody assigned is therefore not in them, though it is in the person's own My tasks. `agents=true` adds the ids of the agents the person owns to that list, deactivated ones included (a task assigned to an agent that was switched off is still work on the person's plate); for an agent's own handle it changes nothing and `includeAgents` comes back false. `/tasks/completed` lists two kinds of delivery since the start of the day 7 days ago in `tz`, merged newest first and paged as one list (fazer-ai/projects#253): the tasks of `{ "and": [whose, { "field": "doneAt", "op": "gte", "value": "today-7d" }] }`, closed for good, and every `task_completions` row of a roll (`nextDueAt` not null) with `completedAt` in the same window whose task matches `whose` and `filter` and is visible to the caller. A recurring task that rolled stays open, so it comes once per completion in the window. Each row is the task's usual shape plus `completedAt` (its `doneAt`, or the completion's `completedAt`) and `completionId` (the roll's completion, null for a task closed for good). Whose a completion is follows the task's assignee, the same rule as a plain task, not who pressed complete. The completion that ended a series closed the task, so it is the task's own row and is not listed twice; a completion undone by a reopen is deleted with it, and a trashed task's completions go with the task. The `completed` counter is the sum of both. A cancelled task has no `doneAt` and is not listed. Tasks of an archived project are out of All, Today, Next 7 days and their counters, exactly as in My tasks (every one of those filters carries **Active** next to open and `whose`); `/tasks/completed` and its counter do not carry it, because that list is the record of what was delivered and a delivery stays one when its project is archived. `filter` on `/tasks/counts` and `/tasks/completed` is ANDed to each of those filters exactly as on the lists, so the counters of a filtered page are the sizes of its filtered lists: the web page sends its search (`{ "field": "text", "op": "contains", ... }`) with the counts read, and a search that matches nothing the caller can see answers 0 for every one.

Two people are involved in each of these requests and they never mix. `whose` names the person asked about; the **caller** is `ctx.viewer`, and `compileFilter` puts `taskVisibleWhere(viewer)` inside every list and every counter, as it does for any search. Anyone may ask about anyone, and gets only what they can see themselves: a task in the person's Personal project, or in a private project the caller is not in, or in a sub-project that inherits from one or is restricted to people the caller is not among (access is inherited down the tree, `docs/projects.md`), is in no list and in no count, and no field of it (title, project, id) is in any answer. The numbers therefore differ from the ones the person reads in `GET /views/counts`, and the web page says so. An agent asking sees as its owner, like everywhere. "Today" is the caller's day: dates are read in `tz`, the caller's zone by default, not the person's. A handle nobody has and a deactivated account are a 404 on all of them (`getPersonByHandle`, the same rule as `GET /people`), and the MCP tool `person_tasks` answers the same service calls.

**Today of several people** (fazer-ai/projects#870). `POST /people/tasks/today` with `{ "handles": [...] }`, 1 to 50 of them, answers the `overdue` and `today` buckets of `GET /people/:handle/tasks/today` for each, compiled once for the caller. A client that shows a number by many people (the collab's desks) makes one request instead of one per person. `data` has one entry per handle, in the order asked, a repeated one included: `counts` is of the whole buckets, and the two lists together have the first 10 tasks, overdue first, each with only its title, project, dates (in the task's own `timezone`) and status. A handle `GET /people/:handle` answers 404 for has `person` and `counts` null, since one person who left must not cost the client the others. The number of queries does not depend on the number of handles.

**Undated tasks.** Before My tasks, undated tasks had a view of their own, `GET /views/inbox` with `views_inbox` and an `inbox` counter. They were removed in fazer-ai/projects#229, so that "inbox" names the notifications only: My tasks' `noDate` group is the cut to read (no due date and no start before the end of its window), and for exactly open, mine, active and neither date, `POST /tasks/search` takes this filter:

```json
{ "and": [
  { "field": "done", "op": "eq", "value": false },
  { "or": [
    { "field": "assignee", "op": "eq", "value": "me" },
    { "and": [ { "field": "creator", "op": "eq", "value": "me" }, { "field": "assignee", "op": "empty" } ] }
  ] },
  { "field": "projectArchived", "op": "eq", "value": false },
  { "field": "dueAt", "op": "empty" },
  { "field": "startAt", "op": "empty" }
] }
```

It differs from My tasks' `noDate` group in one case: a task that starts after the 7-day window and has no due date is in `noDate` and not here.

## Saved views

A saved view is a named filter with its sort and presentation (`saved_views`: `ownerId`, `name`, `slug`, `filter`, `sort`, `groupBy`, `layout`, `externalId`).

- `GET /saved-views` lists mine, then the shared ones, each by name. `GET /saved-views/:id/tasks?limit=&offset=&tz=` is `tasks/search` with the saved filter and sort, for the reader, in the reader's `tz` unless one is given.
- **Mine are mine alone**: someone else's personal view is a 404 on every route, to an admin too, exactly like a private project. **A shared view** has `ownerId: null` and `shared: true`; everyone reads it, and only the `admin` scope creates (`POST { ..., "shared": true }`), changes or deletes it (403 otherwise). Whether a view is shared is fixed at creation.
- `slug` defaults to the name in lowercase ASCII words joined by hyphens (`Minhas da semana` is `minhas-da-semana`) and is unique per owner; the shared views are one namespace of their own (the unique index is partial on the views not deleted and `NULLS NOT DISTINCT`, raw SQL in the migration). A repeat is a 409.
- `layout` is `list` (default), `kanban` or `gantt`; `groupBy` is `status`, `assignee`, `priority`, `label` or `subproject` (a view whose filter is one project with `includeChildren`, saved from that project's board, fazer-ai/projects#1236), or `null`.
- The filter and the sort are validated on every write with the same 422 as the search (`/filter/and/0`), and again when a view is read, since the grammar can narrow after a view was saved.
- **An imported view can be incomplete** (fazer-ai/projects#1049, `portability.md` 4.4): a label or a status of the archive had no match here. `missing` lists each, `{ ref, field, name, workflow, excluded }` (`excluded`: the condition leaves tasks out), and `filter` has `{ missing: <ref>, name, workflow }` where its id would go. `GET /saved-views/:id/tasks` is then a 422 naming them. `PATCH` with a `filter` that has an id of this organization in the place of each marker completes the view. An id that is no label or status of this organization is a 422 there. `missing` is empty for every other view.
- `PATCH` is partial (`null` clears `groupBy` and `externalId`), and one that changes nothing records nothing. Every write goes through `Idempotency-Key`, and reauthorizes the view for the credential asking before the ledger is consulted, like the task routes.
- `DELETE` keeps the row with `deletedAt` set: the view is gone for every route and its slug is free again, and the row still says whose it was.
- Activities: `saved_view.created` (`after`), `saved_view.updated` (`before`/`after` of the changed fields), `saved_view.deleted` (`before: { name, slug }`), each with `meta.ownerId`. `/changes` hides someone else's personal views from a reader, deleted ones included, which is why a delete keeps the row.

## Performance

`bun scripts/bench-search.ts` seeds 5,000 tasks in 40 projects (a tree of roots with children, a few private projects of someone else, assignees, labels, descriptions) into the `_test` database, runs 50 searches through the same service functions the routes call (the three views, the counters, full text with one and two words, a project with its children, this week, this month by date, mine by priority), prints p50/p95/max per kind and overall, and exits 1 when the p95 passes 200 ms. `--max-p95-ms=1` fails, which is the proof that it measures; `--tasks`, `--projects` and `--searches` resize the run. It empties the test database before seeding and after measuring, so nothing else may be using it. Measured on a laptop against PostgreSQL 18 in Docker: p95 about 30 ms, with the indexes the tasks migration already had (the partial ones on open tasks by `due_at` and `start_at`, `(project_id, status_id, sort_order)`, and the GIN on `search_vector`); none were added here.
