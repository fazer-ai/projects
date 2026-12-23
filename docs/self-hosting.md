# Self-hosting

## In short

running the app on a machine of your own: what it needs, starting it with Coolify or plain Docker Compose, the first administrator, the variables a deployment sets (**generated secrets are kept, never regenerated**), liveness and readiness, updating by release tag with zero downtime, the backup and how to check one in a throwaway database, and the rollback (**an applied migration does not roll back with the image**). Also the zero-downtime part: the graceful shutdown on SIGTERM (`src/api/lib/shutdown.ts`: drain with readiness at 503 and the job loop stopped, then the requests in flight and the `background(...)` work, then the pool and the error reports; production only), **work a request does not await goes through `background(...)`, never a bare `void`** (a lint plugin refuses it in `src/api`), and the migration rule that keeps the running version working during a swap (`bun run migrations:check`, expand/migrate/contract, `-- contract:` for the last step). Also the operator's new-version notice (fazer-ai/projects#739): `UPDATE_CHECK_URL` (unset takes the edition's default, the hub in the Free and the Pro and nothing in the Cloud, fazer-ai/projects#951; empty makes no request at all), `GET /api/updates` for the instance operator's session only (`requireOperator`, 403 to an organization's owner and to any key), a cached, fail-open check that sends nothing but the URL, the banner dismissed per version and the sidebar mark. It is what the derived editions carry in place of `docs/deploy.md`, so it holds no value of any one deployment. Read before touching the graceful shutdown, the readiness probe or a migration that a running version still reads.

How to run fazer.ai projects on a machine of your own: what it needs, the two ways to start it, the configuration it reads, how a new version reaches it, and how to back it up and roll it back. Nothing here is specific to one deployment; every value shown is an example.

## What it needs

- A Linux host with Docker. Two vCPUs and 2 GB of memory are enough for a team; add swap on a host with 2 GB, since the image build and a migration can briefly need more.
- PostgreSQL 18. The compose files below bring their own; an existing server works too (`DATABASE_URL`).
- HTTPS in front of port 3000: the Caddy of `deploy/compose.caddy.yaml`, or a reverse proxy of your own (Traefik, nginx, Coolify's). The app trusts `X-Forwarded-For` only from an address in `TRUSTED_PROXIES` (`TRUST_PROXY=auto`), which defaults to the private ranges, what a proxy on the same host or Docker network looks like ([The client's real IP](#the-clients-real-ip)).
- Nothing else to sign in: people get in with an email and a password, the first administrator included (`/setup`, below). `ACCOUNT_VERIFICATION` is the one choice the install has to make (fazer-ai/projects#1032, the configuration table below), since every account has to be verified to use the app: with `email` a sign-up proves its address with a code mailed to it, which needs a mail provider ([`email.md`](email.md)), Resend or any SMTP server. With `admin` the account is created pending from the email and the password, no mail is needed, and an administrator verifies it in Admin → Users. Without mail nobody can reset a forgotten password by themselves. A Google OAuth client ([`google-oauth.md`](google-oauth.md)) is optional, and with `PASSWORD_LOGIN_ENABLED=false` it becomes the only way in, which the boot then requires.
- Optionally: a private S3-compatible bucket (attachments, [`attachments.md`](attachments.md)).

## Starting it

The image runs `bun prisma migrate deploy` and then the app, so every start applies the pending migrations of the image it starts before serving a request.

### With the files in `deploy/`

The supported install, and the one the guide on docs.fazer.ai and its runbook for agents follow:

- `deploy/compose.yaml`: the app and Postgres 18, the app bound to `127.0.0.1:3000` (`APP_BIND`, `APP_PORT`), the health check on `/api/health/ready`, a volume for the exports. Every variable of `.env` reaches the app (`env_file`), so an optional setting is a line in `.env` and a `docker compose up -d`; the compose derives `DATABASE_URL` from `POSTGRES_PASSWORD`, and `PUBLIC_URL` and `CORS_ORIGIN` from `DOMAIN` unless they are set.
- `deploy/compose.caddy.yaml` and `deploy/Caddyfile`: automatic HTTPS. `COMPOSE_FILE=compose.yaml:compose.caddy.yaml` in `.env` turns it on for every `docker compose` command of the folder; the app then publishes no port and Caddy takes 80 and 443.
- `deploy/.env.example`: every variable the compose reads, the required ones uncommented. The image is `PROJECTS_IMAGE` (the Free's `ghcr.io/fazer-ai/projects` or the Pro's `harbor.fazer.ai/projects-pro/projects`) at `PROJECTS_VERSION`, a release tag. Both are empty in the example and the compose refuses to start without them, so the edition is always chosen, never defaulted.

Copy the folder from the release tag you install (the Free on GitHub: `https://raw.githubusercontent.com/fazer-ai/projects/vX.Y.Z/deploy/...`; the Pro by a clone of the tag through the repository address and credential the hub's page gives a member, since the Pro repository itself is private), so the files and the image are the same version, and generate the three secrets on the server:

```bash
test -f Caddyfile || cd deploy   # the release's folder: the downloaded files, or deploy/ of a clone at the tag, never the clone's root, whose compose is the development one
test -f Caddyfile && test ! -e .env && (umask 077 && cp .env.example .env)   # refuses an existing .env, whose secrets are kept
# set PROJECTS_IMAGE (Free or Pro, no default), PROJECTS_VERSION, DOMAIN, and POSTGRES_PASSWORD, JWT_SECRET, ENCRYPTION_KEY from `openssl rand -hex 32`
# in a folder named deploy/, also set COMPOSE_PROJECT_NAME to a name of this installation: Compose names the project after the folder
test -f Caddyfile && docker compose up -d --wait   # only from the release's folder
```

With `DATABASE_URL` pointing at an external server, the compose's own `postgres` still starts, empty: back up and restore the server the app uses, not that service. On an installation that already has a `.env`, never run this again: change only `PROJECTS_VERSION` to update (below), and keep the secrets.

### With Coolify

`docker-compose.coolify.yml` is a one-click Coolify service: the app and its Postgres in one stack, with the secrets generated by Coolify (`SERVICE_PASSWORD_64_*`) and the public URL taken from the service's domain. Create a service from it, set the domain and `PROJECTS_VERSION` (the release tag to run, such as `v1.24.0`, never `latest`), and deploy. To update, change `PROJECTS_VERSION` and redeploy.


For a deployment that should outlive the stack, split it instead: the app as a **docker image** application pinned to a release tag, and the database as a managed Postgres with its own backups. The database then has its own lifecycle and survives the app being recreated.

`docker-compose.yml` at the root of the repository is the development database only, not a deployment.

### The first administrator

While the database has no person, the app redirects to `/setup` and prints a one-time token and a ready URL (`<PUBLIC_URL>/setup?token=...`) in its log (`docker compose logs app | grep setup`). The token changes on every restart until someone signs up, and `SETUP_TOKEN_REQUIRED=false` drops it (only on a trusted network). `/setup` takes the token, the organization's name and address (both optional), and then either:

- an email and a password (`POST /api/auth/setup`, fazer-ai/projects#1021), with no mail provider and no Google needed, never a code by email.
- or, with Google configured, the Google button. With `PASSWORD_LOGIN_ENABLED=false` the page has no password form and this is the only way.

Either way that account becomes the instance's administrator, a single winner even across replicas (an advisory lock), and the window closes.

Later administrators are named with `bun set-admin <email>` from a shell in the container; the person claims the account on their first sign-in with that address, with Google, or by setting a password through the reset by a code mailed to it.

## Configuration

Every variable is in `.env.example`, with its default and what it does. The ones a deployment sets:

| Variable | Meaning |
| --- | --- |
| `NODE_ENV` | `production`. The app then refuses to boot with the default `JWT_SECRET` or `ENCRYPTION_KEY`. |
| `PORT` | The port the app listens on (3000), the one the proxy and the health check target. |
| `PUBLIC_URL` | The absolute base URL links are built with (`https://projects.example.com`). |
| `CORS_ORIGIN` | The origins the realtime WebSocket accepts a handshake from (`projects.example.com`). |
| `API_CORS_ORIGINS` | Sites whose pages may call the API by key (`/api/v1`) from a browser, comma-separated bare origins. Unset is `https://docs.fazer.ai`, for the playground of the API reference; empty turns CORS off, and an origin of the app itself is refused at boot ([api.md](api.md#cors-for-the-browser)). With `deploy/compose.yaml` a line in `.env` sets it, since every line there reaches the app. `docker-compose.coolify.yml` does not forward it, so the default holds there: add a bare `- API_CORS_ORIGINS` entry to that service's `environment` list to change it, which passes the variable only when it is set (`API_CORS_ORIGINS=${API_CORS_ORIGINS}` would turn an unset one into an empty one, and CORS off). |
| `DATABASE_URL` | The connection string. **Secret.** Row-level security keeps each organization's rows apart only when this is a role that is neither a superuser nor `BYPASSRLS`; the compose files connect as the database's bootstrap user, a superuser, so with them the app starts and logs `rls:` once at boot. To bind it, create the app role ([The app role](#the-app-role)) and set `MIGRATION_DATABASE_URL`. |
| `MIGRATION_DATABASE_URL` | The owner's connection (the superuser), for the migrations, the operator scripts and the system client, when `DATABASE_URL` is the app role. Unset, `DATABASE_URL` is used for everything. **Secret.** |
| `JWT_SECRET` | Signs the session cookie. **Generated secret.** |
| `ENCRYPTION_KEY` | The key for data encrypted at rest. **Generated secret.** |
| `SIGNUP_ENABLED` | Whether a new person may create an account on their own, with a password or Google. `false` (the default) leaves only invites, `/setup` and `bun set-admin`. This, with the two lists below, is who may sign up, and `ACCOUNT_VERIFICATION` only decides how the account is verified. |
| `ACCOUNT_VERIFICATION` | **Required in production**, `email` or `admin`, with no default: unset or any other value refuses the boot, naming both (fazer-ai/projects#1032). Every account has to be verified to use the app. `email`: a password sign-up mails a 6-digit code and the account exists only once it is spent, which needs a mail provider, or the boot is refused. `admin`: the account is created pending from the email and the password, signs in nowhere (the login says it waits for an administrator), and Admin → Users lists it under "Waiting for verification", with "Mark as verified" and "Refuse", and counts it on the Admin link. A Google sign-in with its address, a code by email or a reset by code also verify it, dropping the password chosen at sign-up. Google, an invite and the `/setup` account are verified either way. An invite's password set with no code (`admin`) proves no mailbox, since the link may have been handed to someone else: when the address's owner proves it (Google, a code by email, a reset by code), that password goes, with the passkeys and the two-step verification added under it, and the account's agents lose their keys (fazer-ai/projects#1053). Until then the account is not made an administrator: Admin > Users refuses it, and so does `bun set-admin`, which changes nothing unless you know who holds the account and keep its password with `bun set-admin <email> --keep-password`, the only way on an install with neither mail nor Google. `bun set-admin` verifies a pending account and makes it an administrator only with `--keep-password`, which keeps the password chosen at sign-up: without it the command changes nothing, and you verify the account in Admin > Users first, or the person proves the address (Google, a code, a reset). With `admin` the lists below only filter who may ask, and the administrator's verification is the proof. Outside production unset is `admin`. Both `docker-compose.coolify.yml` (which requires it) and `deploy/.env.example` carry it. |
| `PASSWORD_LOGIN_ENABLED` | Password sign-in, on unless `false` (the template's switch). Off, every route that takes a password answers 403, the screens offer Google and the passkey only, and `/setup` only Google, so `false` without `GOOGLE_CLIENT_ID` refuses the boot. Off again, stored passwords are kept for a later flip. Any other value refuses to boot. |
| `EMAIL_CODE_LOGIN_ENABLED` | Sign-in by a 6-digit code mailed to the address, off unless `true` (any other value refuses the boot). On, the login offers it next to the password and Google, and it needs a mail provider, or the boot is refused. The code proves the address: it verifies a pending account, as a reset by code does, and for an address with no account it signs up under `SIGNUP_ENABLED` and the two lists below. Off, `POST /api/auth/code` and `/api/auth/code/verify` answer 403 and no screen offers it. |
| `ALLOWED_SIGNUP_DOMAINS`, `ALLOWED_SIGNUP_EMAILS` | Who may create an account when signup is on: the domains, and single addresses. Both empty means anyone. With `ACCOUNT_VERIFICATION=admin` a password sign-up proves no address, so the lists only filter who may ask: the account stays pending until an administrator verifies it. |
| `FRAME_ANCESTORS` | Origins allowed to show the app inside an iframe, when another app of yours shows it in a panel. Empty keeps it unframable. |
| `JOBS_ENABLED` | Arms the job queue (reminders, notifications, purges). `true` on exactly the instances that should run jobs. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Sign-in with Google ([`google-oauth.md`](google-oauth.md)). |
| `MAIL_PROVIDER` and its settings | Transactional mail ([`email.md`](email.md)): invites, password resets, notifications and, with `ACCOUNT_VERIFICATION=email`, the sign-up codes. `docker-compose.coolify.yml` passes `MAIL_PROVIDER`, `MAIL_FROM`, `RESEND_API_KEY` and the `SMTP_*` settings, with `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SIGNUP_ENABLED`, `EMAIL_CODE_LOGIN_ENABLED` and the two `ALLOWED_SIGNUP_*` lists. |
| `GITHUB_OAUTH_*`, `FORGEJO_OAUTH_<n>_*` | A link to a file on GitHub or on a listed Forgejo host shows the file inside the task, read with the account each person connects in Profile ([`forge-files.md`](forge-files.md), "Configuration"). One OAuth app per forge, one numbered group per Forgejo host; a forge without its app is off and its links stay plain links. `docker-compose.coolify.yml` passes GitHub and the first Forgejo group (`FORGEJO_OAUTH_1_*`); a second host needs its `FORGEJO_OAUTH_2_*` entries added to the stack. |
| `ATTACHMENTS_S3_*` | The bucket for task attachments, all four or none ([`attachments.md`](attachments.md)). |
| `EXPORTS_DIR` | Where an export is spooled and, with no bucket, where its zip is kept for seven days (default `./data/exports`, `/app/storage/exports` in the Coolify compose, on its volume). With no bucket, one replica owns it, so an instance with several replicas sets the `ATTACHMENTS_S3_*` bucket. Give it a volume, or a container replacement loses the ready exports (`portability.md` section 3.6). |
| `IMPORT_MAX_TASKS`, `IMPORT_MAX_ARCHIVE_BYTES` | The bounds of one import run: the tasks it may write (default 50,000) and the size of the archive it reads, in bytes (default 5 GB). An archive over either is refused in the plan, with the number, before anything is written (`portability.md` section 8). With `deploy/compose.yaml` a line in `.env` sets either. `docker-compose.coolify.yml` lists the service's environment one by one and does not forward them: add `IMPORT_MAX_TASKS=${IMPORT_MAX_TASKS:-}` and `IMPORT_MAX_ARCHIVE_BYTES=${IMPORT_MAX_ARCHIVE_BYTES:-}` to it to set either. |
| `DATABASE_POOL_MAX` | Connections the app opens to Postgres (default 10), split between the requests and the system work. An export's snapshot holds one request connection for its whole read, so below 3 an export fails at once instead of making requests wait. |
| `ATTACHMENTS_ORG_MAX_BYTES` | Optional. What one organization's attachments may take in the bucket, in bytes; unset is no ceiling ([`attachments.md`](attachments.md), "Storage quota"). The Admin page's Limits card shows it with what the whole instance stores, all organizations together. |
| `AGENTS_PER_PERSON_MAX` | Optional, 10 by default. Live agents one person may own, the default agent included ([`principals.md`](principals.md)). Shown on the Admin page's Limits card. |
| `AGENT_REQUESTS_PER_MIN_PER_PERSON` | Optional. Unset is no budget. Requests per minute the API keys and connected apps of one person's agents may make in an organization, REST and MCP together. Each person has their own, so one person's batch agent never slows anyone else's. Over it they get a 429 with `Retry-After`. Browser sessions (metered by `USER_RATE_LIMIT_PER_MIN`) and the export never count. Shown on the Admin page's Limits card. Every member sees their own use in Settings → Usage, and an owner or admin sees everyone's. The Cloud uses 500. |
| `SENTRY_DSN` | Where errors are reported over the Sentry protocol. Empty leaves reporting off. |
| `TERMS_URL`, `PRIVACY_URL` | Optional. The terms of use and the privacy policy, as http(s) addresses. Set, the sign-up (by Google, by password and by invite) and `/setup` say under the button that creating the account agrees to them, the login screen's footer and Settings → About link them, each in a new tab, and the Admin page's Limits card shows them. Empty, no screen changes. Anything that is not an absolute http(s) URL refuses to boot, naming the variable. |
| `SUPPORT_EMAIL` | Optional. The support address the members of a suspended organization are told to write to, shown as a `mailto:` link on the suspension notice (below). Empty, the notice shows no address and tells them to contact whoever runs the instance. A value that is not one plain e-mail address refuses to boot, naming the variable. `docker-compose.coolify.yml` passes it to the container. |
| `PLUGIN_SLUG` | Optional. The name of this instance's plugin for Claude Code and Codex, served at `/git/plugins.git` ([agent-plugin.md](agent-plugin.md)): the marketplace, the plugin, its MCP server and the prefix of every tool name. Empty derives it from `PUBLIC_URL`'s host (`projects.example.com` is `projects-example-com`). **Permanent once people install the plugin**: a new value is a new plugin, which everyone adds again by hand, and moving `PUBLIC_URL` with this empty changes it too, so set it before moving. The derivation can collide: `example.com` and `projects.example.com` both give `projects-example-com`, so set a name of your own when your people also use an instance whose host gives the same one. `docker-compose.coolify.yml` passes it. |
| `UPDATE_CHECK_URL` | Where the operator's new-version notice reads the latest release ([The new-version notice](#the-new-version-notice)). Unset asks `https://app.fazer.ai/api/latest-version?instance_type=projects&edition=free`. Another absolute http(s) URL reads a source of your own. Empty leaves it off. |


**A CDN is optional and changes none of these.** The app serves its own scripts, styles and fonts, the build's hashed files under `/assets/build/` cached for a year. To serve those from Cloudflare's edge, fill a bucket of your own with `bun cdn:upload` and put the worker of `workers/cdn` on your host ([`cdn-r2-setup.md`](cdn-r2-setup.md)). The server reads no CDN variable: `CDN_URL` and `BUN_PUBLIC_CDN_URL`, from the template this app came from, are no longer read, and a value left in an environment does nothing.

**Generated secrets are kept, never regenerated.** When the app or the database is moved, cloned or rebuilt, copy the existing `JWT_SECRET`, `ENCRYPTION_KEY` and database password. A new `JWT_SECRET` signs everyone out; a new `ENCRYPTION_KEY` makes everything already encrypted unreadable; a new database password with the old volume locks the app out of its own data.

### The client's real IP

The rate limiters key on the client's address, and the Marco Civil access records store the same address ([`legal-records.md`](legal-records.md)), so every layer in front of the app has to hand it through. Measured on a k3s cluster on 10/12/2026 (fazer-ai/fullstack-master#802): a Service with `externalTrafficPolicy: Cluster` made the load balancer masquerade every connection, Traefik saw the balancer's pods (`10.42.x`) instead of the clients, and so did the app. The limiters grouped clients by the node they entered through, and the stored addresses identified nobody.

**Where the app reads it.** The socket peer is believed as the client unless it is a trusted proxy. When it is (`TRUST_PROXY=auto` and the peer in `TRUSTED_PROXIES`, which defaults to the private ranges), the app walks `X-Forwarded-For` from the right, skips every entry in `TRUSTED_PROXIES`, and takes the first one outside it. An entry that is not an address, an empty one included, stops the walk and the peer is used. Details and the reasons in [`rate-limiting.md`](rate-limiting.md), "Which address is the client".

**What each layer has to do.**

| Layer | What it must do | How |
| --- | --- | --- |
| Load balancer or Kubernetes Service | Deliver the connection with the client's source address | `externalTrafficPolicy: Local`, a proxy protocol the next hop reads, or a proxy that binds the node's port itself (`hostPort`) |
| Traefik (Coolify's proxy included) | Append the address it saw to `X-Forwarded-For`, and believe an incoming one only from the hops in front of it | Traefik appends by default. `forwardedHeaders.trustedIPs` on the entry point lists the hops in front (Cloudflare's ranges). Without it Traefik replaces an incoming header |
| Caddy (`deploy/compose.caddy.yaml`) | The same | `reverse_proxy` appends the peer it saw to `X-Forwarded-For`, and `trusted_proxies` in the global options lists the hops in front (Cloudflare's ranges). Without it Caddy replaces an incoming header |
| nginx | The same | nginx does not write the header on its own: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` in the `location` that proxies to the app appends the peer it saw. Leave `real_ip_header`/`set_real_ip_from` out of that server, or `$remote_addr` becomes a value taken from the header |
| Cloudflare, when the DNS is proxied | Nothing on Cloudflare's side. The app has to know its ranges | `TRUSTED_PROXIES=private,` followed by the ranges published at https://www.cloudflare.com/ips/. The same value works with the DNS proxied and not proxied, and for a request that reaches the origin directly |
| The app | Trust only the hops above | `TRUST_PROXY=auto` (default) and `TRUSTED_PROXIES` as above |


**When clients are on a private network too.** A list replaces the default, and `private` trusts every private address. That is right when only proxies live there. When people reach the app from private addresses as well (an internal install over a VPN, an office network), a trusted private client could prepend an entry and pick its own bucket, because the walk skips its address like a proxy's. There, list the proxies' exact addresses or a subnet only they use instead of `private`, or make the outermost proxy replace the header rather than append to it.

**Moving off `TRUSTED_PROXY_HOPS`.** The hop count the list replaced still works on its own: with `TRUSTED_PROXY_HOPS` set and `TRUSTED_PROXIES` not, the client is the entry that many from the right of `X-Forwarded-For`, as before, so swapping the image changes nothing for an installation that has it. Every boot then logs a notice to move to the list, since the count is wrong the moment the number of proxies changes (Cloudflare switched on or off, a layer added). Only a value that is not a positive whole number stops the boot. With `TRUSTED_PROXIES` set, the count is ignored and the boot log says so, naming the value that counted. With `TRUST_PROXY=false` neither setting counts, since the header is never read: the notice says the client is the address of the connection and asks to remove the count (#1221). That allows a migration in two steps that keeps a rollback safe, since an image from before this change reads only the count:

1. Add `TRUSTED_PROXIES` (for example `private` plus Cloudflare's ranges) and keep `TRUSTED_PROXY_HOPS` as it was. `deploy/compose.yaml` hands every variable of `.env` to the app. On a Coolify resource built from `docker-compose.coolify.yml`, the compose Coolify holds is the one from the first deploy, and it does not forward `TRUSTED_PROXIES`: update its `environment` to the current file's. Until then the app does not see the list. That file never forwarded `TRUSTED_PROXY_HOPS`, so such a resource always ran with one hop, and a rollback keeps that. Rolling back by the image tag alone brings the old image up with the count it expects.
2. Once a rollback past this version is no longer needed, remove `TRUSTED_PROXY_HOPS`.

**How to check in production.** An address from `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` or `100.64.0.0/10` where a person from the internet should be is the symptom. In production the app watches this for you: when more than half of the last 200 requests resolve to such an address, it logs a warning starting with the count, at most once an hour. Health checks made straight at the app (the image's own, a kubelet probe from the node) are left out of that count, since they carry no `X-Forwarded-For`. Look for it after a deploy that changed anything in front of the app. An install whose users really are all on the private network gets that line by design. For everyone else it means a layer above is not handing the address through.

To check by hand, read the `RateLimit-Remaining` header, which counts down per client address. The counters live in each app process, so with more than one replica run this against a single one, and finish within the minute the budget covers: `curl -sI https://<host>/api/health | grep -i ratelimit-remaining`, a few times. Then run the same command from another network (a phone's hotspot). If the count carries on from where the first network left it, both networks share one bucket and the app is not seeing their addresses. Run it again from the first network with `-H "X-Forwarded-For: 192.0.2.1"`: the count must carry on there too, or a client can name its own bucket. The access records give a second check: the address stored for your own sign-in (`bun export-access-records --user <your email> --from <date> --to <date>`, with a range that covers the sign-in) should be the one a "what is my IP" page shows you.

### The app role

Row-level security binds the app only when `DATABASE_URL` connects as a role that is neither a superuser nor `BYPASSRLS`. The compose files connect as the database's bootstrap user, a superuser, so out of the box the app runs without that second barrier and logs `rls:` once at boot. That user is the database's `POSTGRES_USER`: `projects` in `deploy/compose.yaml`, the value of `SERVICE_USER_DBUSER` in `docker-compose.coolify.yml`. `postgres` is the service's host name, not a login.

Connected as that user to the app's database (`docker compose exec postgres psql -U projects -d projects` with `deploy/compose.yaml`), create a login role for the app. `\password` asks for its password at the prompt, so it stays out of the `psql` history and the server log. Generate it with `openssl rand -hex 32`: a hex password goes into a connection URL as it is, while `/`, `#` or `@` would have to be percent-encoded there. Run `CREATE ROLE` on its own first. If it fails because the role already exists, another installation on the server uses that name: stop, pick another, and use it in every line below, since `\password` on the existing role would lock that installation out. On the bundled database, which holds nothing else, the two predefined data roles are enough:

```sql
CREATE ROLE projects_app LOGIN NOSUPERUSER NOBYPASSRLS;
\password projects_app
GRANT pg_read_all_data, pg_write_all_data TO projects_app;
```

Those two roles reach every table of every database on the server. On a server shared with other applications, grant the app's schema only, including the tables the next migrations create, with `projects_owner` standing for the role that runs the migrations:

```sql
CREATE ROLE projects_app LOGIN NOSUPERUSER NOBYPASSRLS;
\password projects_app
GRANT USAGE ON SCHEMA public TO projects_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO projects_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO projects_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO projects_app;
ALTER DEFAULT PRIVILEGES FOR ROLE projects_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO projects_app;
ALTER DEFAULT PRIVILEGES FOR ROLE projects_owner IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO projects_app;
```

Then point `DATABASE_URL` at `projects_app` and set `MIGRATION_DATABASE_URL` to the connection that runs the migrations today, which keeps running them and the system client. On the bundled database that is the bootstrap user. On a shared server it is the role that owns the app's tables (`projects_owner` above), not another login, because the default privileges above cover only the tables that role creates. That connection must also bypass row-level security: the tables force it on their owner, and the system client reads across organizations (API keys among them, so without it every key gets 401 while the `rls:` line is gone all the same). Connected through it, `SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user` must return `t`. If not, a superuser runs `ALTER ROLE projects_owner BYPASSRLS`. Then:

- `deploy/compose.yaml`: both lines go in `.env`, and `docker compose up -d` recreates the app with them. `docker compose restart` keeps the old environment.
- The Compose file of the installation guide (`docs/site/en/self-hosted/docker-compose.mdx`, and its `pt-BR` twin): it writes `DATABASE_URL` in the app service's `environment` and reads from `.env` only the variables it names, so a `DATABASE_URL` line in `.env` changes nothing by itself. In that block, `DATABASE_URL: ${DATABASE_URL:?}` reads the app role's URL from `.env` (`DATABASE_URL=postgres://projects_app:<its password>@postgres:5432/projects`), and `MIGRATION_DATABASE_URL: postgres://projects:${POSTGRES_PASSWORD:?}@postgres:5432/projects` keeps the line `DATABASE_URL` had. A file copied before the guide gave the app its `exports` volume keeps the export archives and the copies of imports in progress only inside the container, and recreating it drops them: first add the volume to that file and move them into it with the block in the guide's Update section. Then `docker compose up -d`.
- `docker-compose.coolify.yml`: the app service builds `DATABASE_URL` from the bootstrap credentials and does not forward `MIGRATION_DATABASE_URL`, so variables set in Coolify change nothing. Edit the service's `environment` list: the `DATABASE_URL` entry points at `projects_app`, and a new `MIGRATION_DATABASE_URL` entry carries the line `DATABASE_URL` had. Then redeploy.

After the app comes back, the `rls:` line is gone from the log. The new role's password is a secret like the others, kept when the database is moved.


### Suspending an organization

The instance operator (`users.role = ADMIN`) suspends an organization from the Admin page, in the Organizations card: find it by name or address, Suspend with an internal reason (required, recorded with the operator and the time, never shown to the organization), Reactivate when it is settled. While it is suspended, every access to it is refused with 403 `organization_suspended`: its members in the browser, its agents' API keys and OAuth connections on REST and MCP, and the realtime socket. Its members see only that it is suspended and how to reach support (`SUPPORT_EMAIL`), and keep using any other organization they are in. Nothing on the server is deleted or revoked, so reactivating gives every access back as it was, but the changes members made offline and had not synced yet are discarded from the devices that learn of the suspension (a device offline through the whole suspension sends them after the reactivation). An attachment link signed just before the suspension still works until it expires, after `ATTACHMENTS_URL_TTL_SECONDS` (five minutes by default). The default organization (organization 1) cannot be suspended. The same is available through `GET /api/admin/organizations`, `POST` and `DELETE /api/admin/organizations/:id/suspension`, and through the MCP tools `operator_organizations_list`, `operator_organization_suspend` and `operator_organization_reactivate`, which only a credential the operator gave them on purpose sees (an OAuth connection with "Instance operator tools" turned on in the consent screen, or the switch of the same name on a new `admin` key of the operator's own agent, in Settings → Agents). The suspension through MCP takes `confirm: true`. The suspension is enforced by the application, not by the database: an image from before it (fazer-ai/projects#887) ignores `suspended_at` and lets every suspended organization in. So finish the rollout (no replica of the previous image left serving) before suspending anyone, and do not roll back past this release while an organization must stay suspended.

## Health and readiness

- `GET /api/health` is the liveness probe: `200` while the process answers, with `status` and `db.ok` in the body. It stays `200` when the database is unreachable (`status: "degraded"`), so a database blip does not restart a container that restarting cannot fix ([`HEALTHCHECK.md`](../HEALTHCHECK.md)).
- `GET /api/health/ready` is the readiness probe: `200` only while the database answers within 2 s and no stop signal arrived, `503` otherwise. It is the one a rolling update gates on.

The image has `wget` and no `curl`: a health check written as `wget -qO- http://127.0.0.1:3000/api/health/ready` works as is.

## Updating

Pin the image to a release tag (`vX.Y.Z`), never to `latest`: a moving tag changes what runs without anyone deciding it, and a pinned one makes the rollback a one-field change. To update, change the tag and redeploy; the new container migrates on start.

**From a release before v1.15.0, update to v1.15.0 first, or stop and start** (fazer-ai/projects#872). Since #872 an address an organization leaves names nothing and another organization can take it at once, and what keeps a page still open at that address from acting in the organization that took it is the pin a page sends since v1.15.0. A release before it resolves an address by its slug alone, so in a rolling update straight from it the old container, still serving while the new one migrates, could read or write the other organization's rows for a person who is a member of both. Through v1.15.0 every container that serves beside this one checks the pin; a stop-and-start leaves no old container serving at all. The same holds for a rollback ([Rollback](#rollback)).

### Updating from v1.24.0: account verification

The release after v1.24.0 brings account verification (fazer-ai/projects#1032), and in production it refuses to boot without `ACCOUNT_VERIFICATION` ([Configuration](#configuration)). Set it in the environment before deploying the new tag: without it the new container exits at start, and in a rolling update the old one keeps serving until someone notices. A Coolify stack made from `docker-compose.coolify.yml` passes the app only the variables its compose lists, and v1.24.0's file lacks this one: replace the stack's compose with this release's file, or add `ACCOUNT_VERIFICATION=${ACCOUNT_VERIFICATION:?}` to the app's `environment` (with `email`, also `MAIL_PROVIDER`, `MAIL_FROM` and `RESEND_API_KEY` or the `SMTP_*` settings in use, which that file does not forward either and without which that mode refuses to boot), and check the rendered configuration before stopping the old app. A Compose install made from the Docker Compose guide has the same gap in its `app` service's `environment` block.

Deploy it with the old container stopped before the new one serves. Two versions answering together let an account made by one sign in through the other's rules: a sign-up by mailed code on v1.24.0 skips the administrator's verification, and an invite's password set on the new version survives a Google sign-in through v1.24.0, which links the identity without dropping it. `docker compose up -d` already replaces the container that way. On Coolify or any orchestrator with rolling updates, stop the app first and deploy the new tag after it. A rolling update from v1.24.0 has no safe variant: pausing sign-up does not close it, since an invite already sent still admits its address.

### Updating from before v1.24.0

The migrations up to v1.30.0 are one migration since the release after it, `20261210120000_baseline` (fazer-ai/projects#1150). It replaces an earlier baseline (`20261201230000_baseline`, the history up to v1.24.0, fazer-ai/projects#1065) and the five migrations that came after that one. Updating needs nothing new when the database is at v1.24.0 or later:

- at v1.30.0, the baseline finds every one of those migrations applied, creates nothing and is recorded as applied;
- between v1.24.0 and v1.30.0, it runs the released SQL of the migrations the database lacks, in their order, and records each under its own name and checksum, exactly as those releases' deploys would have. The database ends as one migrated to v1.30.0, so an image of the release it came from, or of v1.30.0, still finds nothing to migrate;
- a new database runs it whole.

The step from v1.24.0 is still the account-verification one above (set `ACCOUNT_VERIFICATION`, stop the old container first).

A database older than v1.24.0 has only part of that history, and the baseline refuses it: the container fails to start with `baseline: this database has part of the migration history before v1.24.0`, and nothing in the schema or the data changed. Prisma records the attempt as a failed migration, which blocks every later deploy, the v1.24.0 one included, until it is marked rolled back. To recover:

1. With the newer image (or any `prisma` CLI pointed at the database), run `bunx prisma migrate resolve --rolled-back 20261210120000_baseline` (on a release between v1.24.0 and v1.30.0 that refused, the name it printed: `20261201230000_baseline`).
2. Deploy v1.24.0 and let it start: it applies the rest of the old history.
3. Deploy the newer release again.

To skip the failed attempt, update to v1.24.0 first whenever the installation runs an older release. The steps on the way to v1.24.0 are the old releases' own, with their own notes: from v1.11.0 or earlier, the first release that carries `20261105120000_remove_telegram` (#635) is a stop-and-start, not a rolling update, because it drops tables, columns and enum values the older container reads. From before v1.15.0, the organization-address note above applies too.

**Rolling back across the squash.** A database goes back only as far as the history it actually ran. One that came through the 94 migrations up to v1.24.0 can take an image of any release from v1.24.0 to v1.30.0: each finds every one of its migrations recorded and migrates nothing. One created on a release from v1.25.0 to v1.30.0 (by the first baseline) has none of those 94 records, the new baseline does not add them, and an image of v1.24.0 would try to create what already exists and leave a failed migration that blocks the newer image too: it can go back to v1.25.0 at the earliest. That says nothing about the application, and the rest of [Rollback](#rollback) applies as for any release (what the newer migrations added stays, and the older code runs against it). A database the new baseline created has none of the earlier rows, so an image of v1.30.0 or older would try to run its first migration on it and fail: an installation started on the release after v1.30.0 or later cannot go back to a release before it.

**Development databases.** `bun prisma:migrate` runs `prisma migrate dev`, which reads the history and asks to reset a database that has the old rows (the 94 up to v1.24.0, v1.30.0's six, or both) and not their folders. To keep the data of a development database that has the old history: apply the new folder first (`bun prisma migrate deploy`), then remove the old rows, which only that database needs, never a production one (they are what lets an image of an older release run):

```bash
bun -e 'const { SQL } = require("bun"); const sql = new SQL(process.env.DATABASE_URL); await sql`DELETE FROM _prisma_migrations WHERE migration_name < ${"20261210120000_baseline"}`; await sql.end()'
```

After it, `prisma migrate dev` finds the history and the folder in agreement and creates nothing. A test database (`bun db:test:setup`) runs `migrate deploy` and needs neither step.

The version a server runs is the one the About page shows: `BUN_PUBLIC_APP_VERSION` when the build was stamped with a full release number (`1.2.3`, a leading `v` and a suffix allowed), otherwise the `version` field of `package.json`, which the release workflow stamps with the tag before building (a stamp that is a git sha is not a version, so `package.json`'s is used). The repository carries `0.0.0`, and that is what `bun dev` runs: older than any release, so with a source configured it is told about the latest one like any other server.

### The new-version notice

The instance's operator (a person with `users.role = ADMIN`, who can update the server; an organization's owner or admin is not one, `organizations.md`) sees, when a newer version is out:

- a banner over the content naming the new version and the running one, with a link to the release when the source gives one. "Dismiss" hides it in that browser until a newer version appears;
- a mark at the foot of the sidebar, "Version vX.Y.Z available", linking to the same release (in the mobile drawer too). It stays until the server is updated.

Nobody else sees either. `GET /api/updates` answers the operator's browser session only (`requireOperator`): 401 without a session, 403 to anyone else and to any API key, so the announced version reaches no other account. This is not the service worker's "reload" toast ([`pwa.md`](pwa.md)), which tells a tab that the server it talks to already runs a newer build.

| Variable | Default | What it does |
| --- | --- | --- |
| `UPDATE_CHECK_URL` | `https://app.fazer.ai/api/latest-version?instance_type=projects&edition=free` | The full URL of the latest version. Unset takes the default. To read another source, set the variable to its absolute http(s) URL. Empty, set explicitly, turns the check off: no request leaves the server and nothing is shown. Anything that is not an absolute http(s) URL refuses to boot, naming the variable. The boot log masks it |
| `UPDATE_CHECK_TTL_MS` | `3600000` (1 h) | How long an answer is reused before asking again |

The URL is infrastructure, set per deployment, so it has no screen. Its default is the edition's, written in `src/shared/edition.ts` (`UPDATE_CHECK_DEFAULT_URL`), which the derivation rewrites for each tree (`editions.md`): this edition asks `https://app.fazer.ai/api/latest-version?instance_type=projects&edition=free`, which answers the newest GitHub release of the Free. Unset and empty differ: unset takes that default, `UPDATE_CHECK_URL=` turns the notice off. `deploy/.env.example` leaves it commented out, and `docker-compose.coolify.yml` passes it bare (`- UPDATE_CHECK_URL`), so an install that never names it keeps the default and an empty value set in Coolify turns it off. The `.env.example` at the root, for development, sets it empty. A Coolify stack created from a `docker-compose.coolify.yml` of v1.30.0 or earlier still has `UPDATE_CHECK_URL=${UPDATE_CHECK_URL:-}`, which passes an empty value and keeps the notice off. Do not fix that entry with a redeploy of its own: that template runs `git.fazer.ai/fazer-ai/projects:latest`, the Cloud's build, with `pull_policy: always`, so any redeploy pulls whatever release the tag points at by then (fazer-ai/projects#1149). From v1.24.0 or later, change the stack once, before one redeploy: replace its compose with this release's `docker-compose.coolify.yml`, which has the bare `- UPDATE_CHECK_URL` and this edition's image pinned by `PROJECTS_VERSION` to a release tag, and carry over the entries the old one had that the new one lacks, such as a `MIGRATION_DATABASE_URL` and an app role's `DATABASE_URL` ([The app role](#the-app-role)) or the `ATTACHMENTS_S3_*` settings, then check the rendered configuration before stopping the app. Before either redeploy below, check where the running app keeps exports (`EXPORTS_DIR`, read in the container, where unset means `/app/data/exports`): a template before `EXPORTS_DIR` was added mounts `/app/storage` and still writes outside it, so when that directory is not on a volume the pending import files go with the container even with a bucket, and with no bucket the ready exports do too. Finish the imports and download the exports first. A stack on v1.24.0 itself also follows [Updating from v1.24.0](#updating-from-v1240-account-verification) (`ACCOUNT_VERIFICATION` and the mail settings, the old app stopped first), which v1.24.0's template does not pass. A stack on a release older than v1.24.0 first goes to v1.24.0, with the image it runs now pinned to that tag instead of `latest` (`git.fazer.ai/fazer-ai/projects:v1.24.0`, checked to pull before the app is stopped), as [Updating from before v1.24.0](#updating-from-before-v1240) says, and only then takes the steps above for v1.24.0. A Compose install whose `app` service lists its own `environment` instead of reading `.env` needs an entry there too: `UPDATE_CHECK_URL: ""` in a mapping turns the notice off, and `- UPDATE_CHECK_URL` in a list passes the value from `.env`. Check its storage before the first `docker compose up -d` after any change to that entry or to a value of `.env` it interpolates, since that run recreates the container. With no volume for `/app/storage`, the pending import files live in the container and go with it even with a bucket, and with no bucket the ready exports do too, so finish the imports and download the exports first.

**The source.** `GET <UPDATE_CHECK_URL>` with `Accept: application/json` must answer 200 with:

```json
{ "latestVersion": "1.4.0", "releaseUrl": "https://example.com/releases/v1.4.0" }
```

`latestVersion` is a release number (`1.4.0`, a leading `v` accepted, a pre-release suffix ignored); `releaseUrl` is optional and only an absolute http(s) URL is kept. The request is the URL as configured and nothing more: no query string is added, no cookie, no body, nothing about a person. Whatever a source needs to know (the product, the edition) goes in the URL itself.

**Caching and failures.** The server asks only when an operator's page does (when it opens, every hour, and when the window regains focus), at most once per TTL, and concurrent reads share one request. A source that is down, slow (5 s timeout), answers a non-2xx, more than 64 KiB or anything that is not a version counts as a failure: it never produces a notice, the app keeps working, and the check is retried after 5 minutes (or after the TTL, when it is shorter). A failure after a good answer keeps that answer, so an outage of the source neither invents a notice nor takes back one that was true. What a failure logs is the source's origin, never the URL, since a private source may carry its credential in it.

**Trying it locally.** Serve a file with a newer version and point the variable at it with a short TTL:

```sh
mkdir -p ~/.local/state/update-check && echo '{"latestVersion":"9.9.9","releaseUrl":"https://example.com/r"}' > ~/.local/state/update-check/latest.json
python3 -m http.server 4010 -d ~/.local/state/update-check   # or any static server
UPDATE_CHECK_URL=http://localhost:4010/latest.json UPDATE_CHECK_TTL_MS=10000 bun dev
```

Sign in as the operator: the banner and the mark appear. Stop the static server and the notice already shown stays; serve a lower version and, after the TTL and a focus of the window, it goes away.

The code is `src/api/features/updates/` (the cached check and `GET /api/updates`), `src/client/lib/updateStatus.ts` (the tab's copy and the dismissal), `UpdateBanner.tsx` and `SidebarUpdateItem` in `Sidebar.tsx`.

## Zero-downtime deploys

The app does its part of a rolling update; the platform does the rest (start the new container, wait for it to be ready, stop the old one). The topology, the platform's fields and the measurements are the template's, ported from bunfire (#449).

**Graceful shutdown** (`src/api/lib/shutdown.ts`, production only). On SIGTERM or SIGINT the process:

1. Drains for `SHUTDOWN_DRAIN_MS` (default 8000): the readiness probe answers 503 at once, the job loop claims nothing more (`stopJobs`, and a round already running stops claiming at its next job), and every request is still served, so a proxy routing on health drops the container before the listener closes.
2. Closes the listener and waits up to `SHUTDOWN_TIMEOUT_MS` (default 10000) for the requests in flight and for the work they started without awaiting it, which server code starts with `background(...)` and never with a bare `void` (`biome-plugins/no-void-promise-in-server.grit`). That set is the one `src/api/lib/background.ts` keeps, so a job round in flight and a review's ending are waited for too.
3. Cuts whatever is still open (websockets get 1001), releases the database pool and flushes the queued error reports (at most 2 s together) and exits 0.

Without the handler, Bun as PID 1 ignored SIGTERM and the old container served until the platform's SIGKILL cut every request in flight. Both variables are whole milliseconds, 0 or more; anything else fails at boot. The drain must outlast the healthcheck's interval times its retries, and drain plus timeout plus 2 s must stay under the platform's stop timeout (Coolify's default stop grace period is 30 s; never below 20 s with the defaults).

**Migrations during a rolling update.** The new container migrates while the old one serves, so for the length of the swap the old code runs against the new schema. A single release cannot drop or rename a column, table, enum value, schema, sequence or view the old version reads, change a column's type, or tighten a column (`NOT NULL`, a `NOT NULL` column with no default, a `CHECK`, a primary key, a removed default). Such a change ships as expand, migrate, contract, one release each. `bun run migrations:check` (`scripts/check-migrations.ts`) refuses those statements in every migration after the baseline (`20261210120000_baseline`, which on a database that already has a schema creates nothing or runs only released migrations, each checked when it shipped), plus any `DO` block and any `ALTER` whose target it cannot read; it runs in the pre-commit hook and in CI. The contract step marks itself on a line of its own:

```sql
-- contract: since 1.13 nothing reads or writes "name" (expand was 1.12)
ALTER TABLE "users" DROP COLUMN "name";
```

**Measure it.** `bun run rolling-update:sim --old <image> --new <image>` (`scripts/rolling-update-sim.ts`) reproduces the swap on the local Docker daemon behind a Traefik that routes on container health, with a client sending 40 requests per second, and exits 1 when any request failed. An old image built before the readiness probe existed (any release up to v1.11.0) needs `--old-health /api/health`, since it has no `/api/health/ready` to report healthy on. On bunfire's image it measured 7 failed requests and a SIGKILL without the handler, and 0 failed with the defaults.

For a rolling update with no failed request, the platform needs: the health check on `/api/health/ready` (for example `wget -qO- http://127.0.0.1:3000/api/health/ready`, interval 3 s, timeout 5 s, 2 retries, start period 30 s), no port mapped to the host, and a stop timeout above the drain plus the timeout plus 2 s (Coolify's default of 30 s fits).

## Backup

A daily `pg_dump` in custom format is enough (`pg_dump -Fc`), kept off the host. Coolify's scheduled database backup does exactly that, to an S3-compatible destination.

**Check a backup by restoring it into a throwaway database**, never into the live one:

```bash
docker run -d --name projects-restore-check -e POSTGRES_PASSWORD=check postgres:18-alpine
until docker exec projects-restore-check pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done
docker exec projects-restore-check createdb -U postgres projects_restore
docker exec -i projects-restore-check pg_restore -U postgres -d projects_restore --no-owner --no-acl < backup.dmp
docker exec projects-restore-check psql -U postgres -d projects_restore \
  -c 'SELECT migration_name FROM _prisma_migrations ORDER BY finished_at DESC LIMIT 1' \
  -c 'SELECT count(*) FROM users' -c 'SELECT count(*) FROM tasks'
docker rm -fv projects-restore-check
```

The restore should finish with no errors and the last migration should match the release that was live when the dump ran. The readiness probe goes over TCP on purpose: during its first start the Postgres image runs a temporary server on the Unix socket only, and a socket probe can answer before the real one comes up. `docker rm -fv` also removes the container's data volume, which holds a copy of your data.

## Rollback

Go back to the previous release's tag and redeploy. **A migration the newer release applied is not undone by the older image**: the container only migrates forward, and the older release boots against the newer schema. An additive migration (a new table, a nullable column) is harmless to it; one that renamed, dropped or tightened something can break it, and then the way back is a forward release that repairs the problem or a restore of the backup taken before the update, which loses what was written since. So before rolling back, check what the newer release migrated (`git diff --stat vPREV vNEW -- prisma/migrations`), and take a backup before any release whose notes mention a destructive migration.

**Pending accounts** (fazer-ai/projects#1032). A release from before account verification (v1.24.0 and earlier) does not know an account can be pending. A pending account's password is kept apart from the one the login reads (fazer-ai/projects#1053), so that release does not let it in, but it does let the owner of the address sign in with Google or reset the password by code without the account's agent and membership, which only this release creates. Before rolling back to such a release, approve or refuse every pending account in Admin → Users.

**Invite passwords set with no code** (fazer-ai/projects#1053). With `ACCOUNT_VERIFICATION=admin`, an account that accepted an invite with a password carries a mark until the address's owner proves it, and it is verified, so the pending list does not show it. A release before this one ignores the mark: the owner's Google sign-in links the account and keeps the invite's password, its passkeys and its agents' keys, and nothing drops them after the update again. Before rolling back, list the marked accounts (`SELECT email FROM users WHERE password_unproven`) and settle each one: its owner proves the address on this release (Google, a code by email or a reset). While any owner has not done so, wait to roll back. An installation with neither mail nor Google has no way to prove an address, so a marked account there cannot be settled and the fix goes forward instead of back. Both lists are snapshots, and a sign-up or an open invite can land after them, so run `SELECT email FROM users WHERE password_unproven OR email_verified_at IS NULL` once more with the current release stopped, and start the old one only when it returns no rows. v1.24.0 also predates `PASSWORD_LOGIN_ENABLED`: on an installation that turned password login off, the passwords its accounts still hold sign in again there, so that installation fixes forward too.

**Organization addresses** (fazer-ai/projects#872). Once any organization changed its address, a release before v1.15.0 is not a safe rollback target: it resolves an address by its slug alone, so a page still open at an address another organization took could act there. Roll back to v1.15.0 or later.
