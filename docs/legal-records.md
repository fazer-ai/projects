# Access records (Marco Civil da Internet)


fazer-ai/projects#820. Every edition (Free, Pro, the internal instance and the Cloud) keeps the access records that Lei 12.965/2014 (the Marco Civil da Internet) requires of an application provider: art. 15 says a provider run as a business keeps them under secrecy, in a controlled and secure environment, for 6 months, and art. 5º, VIII defines them as the date and time an internet application was used from a given IP address. They are not a feature: there is no screen, no route and no MCP tool, and the app itself cannot read them. They exist to answer a court order (art. 15, § 3º, and art. 22) and nothing else.

## 1. What is stored

One row of `access_records` per access, with no foreign key on purpose: a record outlives the account and the organization it names, since the law keeps it for 6 months whatever happens to them (the privacy policy's "ressalvados os registros que a lei manda guardar").

| Column | What it holds |
| --- | --- |
| `user_id` | who used the application: the person, or the agent (whose owner is a person, `docs/principals.md`) |
| `principal` | `HUMAN` or `AGENT` |
| `org_id` | the organization an API key or an OAuth grant acted in. Null for a session (a sign-in or the browser's use), which is the person's across all of their organizations |
| `ip` | the client's address, as the rate limiters resolve it (`src/api/lib/clientIp.ts`): `X-Forwarded-For` walked from the right past the proxies in `TRUSTED_PROXIES` when the peer is one of them, the socket peer otherwise, always in one spelling (an IPv4 client on a dual-stack socket as its IPv4 address, IPv6 compressed, no zone). The address is only as good as the layers in front of the app ([`self-hosting.md`](self-hosting.md), "The client's real IP") |
| `port` | the client's source port, only when `ip` is the socket peer itself. Behind a proxy it is null: the socket's port is the proxy's, and no header carries the client's port reliably |
| `channel` | `web` (the browser session), `api` (a key on `/api/v1`) or `mcp` |
| `occurred_at` | when, to the millisecond, in UTC |

No user agent, no path, no body. A request whose address cannot be resolved writes nothing.

## 2. When a record is written

- At every sign-in, whatever the method (password, password and code, Google, passkey): `setAuthCookie` writes it, always, even when a second sign-in in the same second got the same token.
- At the first use of an IP by a credential in each clock hour (UTC). For a session that is any request it authenticates, the cookie-only routes (`/api/auth/me`, two-step, passkeys) and the browser's `/api/v1` alike, written where the session is read (`readSession`). For an API key or an OAuth grant it is a request on `/api/v1` or MCP, written where the principal is resolved. The rest of that hour writes nothing. A sign-in marks its session's pair, so the session's first request in the same hour writes nothing more.

The dedupe lives in memory, per process: it costs one set lookup per request and holds at most one hour of (credential, IP) pairs. With more than one replica each may write the same pair once in the hour, which only adds a row. A restart forgets the hour, which adds at most one row per active pair.

Writing never holds or breaks a request: the insert runs in the background (`track`), and a failure is logged (`access record: write failed`) and dropped, with the pair unmarked so the next request of the hour tries again. A gap in the records shows in the logs, which is where to look when an export comes back thinner than expected.

## 3. Who can read them

The app role (`projects_app`) can only insert. It is a member of `pg_read_all_data` and `pg_write_all_data` (`docs/deploy.md`), which no per-table `REVOKE` undoes, so the restriction is row-level security: the table is forced under RLS with a single `INSERT` policy (the row's `org_id` is null or the transaction's organization) and no `SELECT`, `UPDATE` or `DELETE` policy. For the app role a `SELECT` sees no row and an `UPDATE` or `DELETE` touches none, and for the same reason the insert has no `RETURNING`. A leaked session, key or SQL injection through the app cannot list who accessed from where.

Only the owner role (the one in `MIGRATION_DATABASE_URL`, with BYPASSRLS: `projects` on the cluster) reads them, through the export script below, and deletes them, through the purge.

## 4. Retention

The job `access_records_purge` runs once per UTC day (`dedupeKey = "purge:<YYYY-MM-DD>"`, `docs/jobs.md`) and deletes every record whose `occurred_at` is older than `interval '6 months'` from the job's clock, by the UTC calendar: a record from 18/05 goes on 18/11. Nothing is kept past the term. A record a court ordered kept longer (art. 15, § 2º) is exported before the term and kept with the order, outside the database.

## 5. Answering a court order

The order names a person (or an account) and a period. On the instance, with the owner role:

```bash
MIGRATION_DATABASE_URL=postgres://projects:...@host/projects \
  bun export-access-records --user ana@example.com --from 2026-05-01 --to 2026-05-31 --format csv --with-agents > ordem-123.csv
```

- `--user` takes an account id or an e-mail. The table keeps no e-mail, so an account deleted since is found by its id only, which the order or an earlier export has to give.
- `--from` and `--to` are dates (whole UTC days, both included) or ISO instants with their offset (`2026-05-01T10:00:00-03:00` or `...Z`). An instant without one is refused. The times in the output are UTC.
- `--format csv` (the default) or `json`.
- `--with-agents` adds the records of the agents the person owns today. An agent deleted before the order is found by its own id.

The script prints the records on stdout and the count on stderr, and connects as `MIGRATION_DATABASE_URL`, falling back to `DATABASE_URL` on an install that has not split the roles. Like the other maintenance commands it does not load the app's configuration, so it runs on a production box with the database URL and nothing else.

Deliver the file as the order says, and keep the order and a copy of what was delivered with the company's legal records, never in a repository.

## 6. The privacy policy

The policy at fazer.ai/privacidade, section 10, says the access records are kept for 6 months and deleted after, except by court order (10.7), and cites art. 15 (10.3). That is what this table stores and for how long. The policy's "uso e segurança" item (10.2) also names the browser, which these records do not store.
