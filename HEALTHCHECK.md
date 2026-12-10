# `/api/health` is a liveness probe, and it must never gate a deploy

## In short

the two probes. Why `/api/health` answers **200 even when the database is unreachable** (it is liveness, and the image's `HEALTHCHECK` polls it, so a 503 on a blip would restart a container for an outage restarting cannot fix), and why that makes it the wrong probe to gate a zero-downtime deploy: a rolling update keeps the running container until the replacement reports healthy, so pointing it at an endpoint that cannot fail stops a working container in favour of one that cannot reach the database. `/api/health/ready` is the readiness probe a rolling update gates on: 503 when the database does not answer within 2 s (`DB_PROBE_TIMEOUT_MS`, which bounds liveness too) or once a stop signal arrived, the reason in the log and never in the answer, and a GET of it from loopback skips the global rate limit (`isLocalReadinessProbe`). The test goes through the real app, since the 503 is `onError`'s. Read before configuring a health check on any platform that does rolling deploys.

This template ships one health endpoint, and it **always answers 200**, even
when the database is unreachable, in which case `status` is `"degraded"` and
`db.ok` is `false`:

```jsonc
// GET /api/health, database down
{ "name": "app", "version": "0.0.0", "status": "degraded", "db": { "ok": false, "error": "…" } }
```

That is deliberate. The image declares its own `HEALTHCHECK` pointing at it, and
Docker marks a container unhealthy after enough consecutive failures. Answering
503 on a database blip would therefore pull a perfectly good process out of the
proxy, and under an orchestrator with a restart policy it would restart it, which
does not fix a database that is down: it adds a crash loop to an outage.

**The trap is reusing that endpoint as the gate of a zero-downtime deploy.**

## The failure

Rolling deploys (Coolify Applications, Dokploy, Swarm, Kubernetes readiness
probes) all work the same way: start the replacement, wait for it to report
healthy, then stop the container that is currently serving. So whatever the
platform polls **defines what "healthy" is allowed to mean**.

Point it at `/api/health` and the sequence is:

1. The new container starts with a wrong `DATABASE_URL`, or on a network that
   cannot reach the database, or against a database that is down
2. It answers `200 {"status":"degraded"}`
3. The platform reads 200, declares it healthy, and stops the old container
4. The old container was the one that worked

The deploy takes the site down in precisely the case zero-downtime exists to
survive. Pointing it at `/` is worse: that is `index.html` off disk, so it
answers 200 in a container with no database, no migrations and no config.

## The fix: the readiness probe, `/api/health/ready`

Liveness answers "is this process alive" and must tolerate a dependency being
down. Readiness answers "should traffic go here", and it must not. The template
ships the second one next to the first, in
`src/api/features/health/health.controller.ts`:

| Situation | `/api/health` | `/api/health/ready` |
| --- | --- | --- |
| Database answers | 200 `ok` | 200 `{ "status": "ready" }` |
| Database refuses or errors | 200 `degraded` | 503 `{ "error": "Database unreachable" }` |
| Database does not answer (paused, packets dropped) | 200 `degraded` after 2 s | 503 after 2 s |

Three details are deliberate:

- **It has a deadline** (`DB_PROBE_TIMEOUT_MS`, 2 s), and so does `/api/health`. A database that stops
  answering leaves the query waiting on the pool with no deadline of its own, and
  a probe that hangs past the platform's timeout gives no answer at all. The query
  left behind still finishes or fails by itself; the probe only stops waiting.
- **The 503 says nothing about why.** The database error goes to the log
  (`handleApiError` warns on every `ServiceUnavailableError`), not to whoever
  polls the endpoint.
- **A probe from inside the container skips the global rate limit.** The platform
  polls it every few seconds from loopback, and a 429 there reads as "not ready".
  Only a GET of this path whose resolved client is a loopback address skips
  (`isLocalReadinessProbe` in `src/api/middlewares/rateLimit.ts`); the same path
  reached through the proxy is keyed by the real client and counted, since it
  costs a database query.

**Leave the Dockerfile's `HEALTHCHECK` on `/api/health`.** The two probes have
different jobs, and that one is liveness.

## Wiring it up

How a deployment uses both probes (the graceful shutdown, the migration rule, the platform's fields) is in [`docs/self-hosting.md`](docs/self-hosting.md). The probe itself:

Coolify Application → *Configuration → Healthcheck*, type `cmd`:

```
wget -qO- http://127.0.0.1:3000/api/health/ready
```

`wget` ships in `oven/bun:1-alpine` (curl does not) and exits non-zero on any
error status, so the command inverts correctly with no extra shell.

## Test it through the real app, not the controller

The 503 is produced by `onError`, not by the handler. A test that mounts the
controller on a bare `new Elysia()` has no error handler, so it sees **500** and
passes on the wrong status, which is the exact status a rolling deploy reads to
decide whether to keep the old container. `tests/api/features/health/readiness.test.ts` imports the real app:

```ts
const app = (await import("@/app")).default;
const res = await app.handle(new Request("http://localhost/api/health/ready"));
```

## Measurements

From the `bi` project (this template plus a real workload), on the production
image rather than in a test:

| Situation | `/api/health` | `/api/health/ready` |
| --- | --- | --- |
| Database reachable | 200 | 200 |
| Database pulled out from under a running container | 200 (`degraded`) | **503** |
| Database unreachable at boot | container **exits**: the `CMD` runs `prisma migrate deploy` first and it fails | |

That last row is worth knowing before you conclude the probe is redundant: while
migrations run in the container's `CMD`, the worst case (wrong host, wrong
credentials) already kills the container instead of serving. The readiness probe
covers what that does not: a database lost *after* a successful boot, and any
change that moves migrations to a pre-deployment step, which is a common first
move when adopting rolling deploys.

Start-up budget, same image: **1576 ms** from `docker run` to the first 200 on
the readiness path, including `prisma migrate deploy` against an empty database
(440 ms for 8 migrations). A 15 s start period is already generous.
