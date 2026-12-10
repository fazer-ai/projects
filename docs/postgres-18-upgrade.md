# Upgrading to PostgreSQL 18

## In short

moving an existing PG 17 volume to PostgreSQL 18. Two things changed together — the major version *and* the image's storage layout (`PGDATA` is now a per-major subdirectory, so the mount moved from `/var/lib/postgresql/data` to `/var/lib/postgresql`). The container exits 1 rather than starting empty, so the failure is loud but takes the service down under Coolify's `restart: always`. Read before redeploying a stack that already has data.

projects moved from `postgres:17-alpine` to `postgres:18-alpine` in both `docker-compose.yml` (dev) and `docker-compose.coolify.yml` (deploy).

**A fresh project needs nothing from this document.** It only matters for an environment that already has PostgreSQL 17 data in its volume. Postgres majors are not upgraded in place by swapping the image tag: the new server refuses a data directory written by the previous major.

## What changed, and why the mount point moved too

Two separate things changed at once, and conflating them is the main source of confusion.

1. **The major version.** PostgreSQL 18 cannot read a PG 17 data directory. Standard for any Postgres major bump.
2. **The image's storage layout.** Starting at 18, the official images store data in a **major-version-specific subdirectory** so that `pg_upgrade --link` can run without crossing a mount boundary (see [docker-library/postgres#1259](https://github.com/docker-library/postgres/pull/1259)). `PGDATA` is now `/var/lib/postgresql/18/docker`, and the recommended mount moved accordingly:

   ```diff
   -  - postgres_data:/var/lib/postgresql/data
   +  - postgres_data:/var/lib/postgresql
   ```

Both compose files were updated to the new mount. Keeping the old `/var/lib/postgresql/data` mount would still work today, but it is the layout Postgres now advises against, and it makes the *next* major upgrade harder rather than easier.

## The failure mode is loud, not silent

Verified against `postgres:18-alpine` (18.6) with a volume carrying real PG 17 data, in both mount configurations:

| Volume contents | Mount | Result |
| --- | --- | --- |
| PG 17 data | `/var/lib/postgresql/data` (old) | Container **exits 1**. Log: `there appears to be PostgreSQL data in: /var/lib/postgresql/data` |
| PG 17 data | `/var/lib/postgresql` (new) | Container **exits 1**. Log: `there appears to be PostgreSQL data in: /var/lib/postgresql` |

The entrypoint checks both locations and refuses to start rather than initializing an empty cluster alongside the old files. **Your data is not touched, and you will not get a silently empty database.**

What you get instead is downtime. Under Coolify the postgres service has `restart: always`, so it crashloops, and the app has `depends_on: postgres: condition: service_healthy`, so it never comes up. A redeploy without running the migration below takes the service down until you do.

## Migration procedure (dump/restore)

Validated end to end: a table written under 17 was readable under 18 after these steps.

`pg_upgrade` is not practical with the official images, since it needs both major versions' binaries in the same container. Dump/restore is the supported path. For a large database where the dump/restore window is too long, [`pgautoupgrade`](https://github.com/pgautoupgrade/docker-pgautoupgrade) is a drop-in image that runs `pg_upgrade` internally; it is not used or tested here.

Plan for downtime proportional to the database size, and take the dump **before** deploying the new compose file.

### 1. Dump, with the old image still running

```sh
# Stop the app so nothing writes mid-dump; leave postgres up.
docker compose stop projects

docker compose exec -T postgres pg_dumpall -U "$POSTGRES_USER" > backup.sql

# Sanity check: non-trivial size, and your tables are in there.
wc -l backup.sql
grep -c "CREATE TABLE" backup.sql
```

### 2. Replace the volume

The old volume cannot be reused as-is; PG 18 must initialize a fresh cluster.

```sh
docker compose down

# Rename rather than delete, so you can roll back to 17 if the restore fails.
docker volume create postgres_data_pg17_backup
docker run --rm -v postgres_data:/from -v postgres_data_pg17_backup:/to alpine \
  sh -c 'cd /from && cp -a . /to'

docker volume rm postgres_data
```

Substitute the real volume name: `projects_postgres_data` in dev, `postgres` (Coolify-prefixed) in a deployed stack. Confirm with `docker volume ls`.

### 3. Start 18 and restore

```sh
docker compose up -d postgres

# Wait for the healthcheck to pass before restoring.
until [ "$(docker inspect -f '{{.State.Health.Status}}' projects-postgres)" = "healthy" ]; do sleep 2; done

docker compose exec -T postgres psql -U "$POSTGRES_USER" -d postgres < backup.sql
```

### 4. Verify, then bring the app back

```sh
docker compose exec postgres psql -U "$POSTGRES_USER" -c "SELECT version();"   # expect 18.x
docker compose exec postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\dt"

docker compose up -d
curl -s localhost:3000/api/health    # expect {"status":"ok","db":{"ok":true}}
```

`prisma migrate deploy` runs on app start and is a no-op when the restore brought the schema over: `_prisma_migrations` comes across in the dump, so applied migrations are not re-run.

Once the app is verified, drop `postgres_data_pg17_backup` and `backup.sql`. `backup.sql` is a plaintext copy of the entire database, credentials hashes included, so do not leave it lying around.

## Rolling back

If the restore fails, nothing is lost: point the compose file back at `postgres:17-alpine` with the old `/var/lib/postgresql/data` mount, restore the renamed volume under the original name, and you are back where you started.

## Dev shortcut

Local data is usually disposable. Recreating from scratch is one command:

```sh
docker compose down -v && docker compose up -d && bun prisma:migrate
```
