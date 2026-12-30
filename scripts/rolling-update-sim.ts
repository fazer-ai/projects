// Simulates a rolling update on the local Docker daemon and counts the requests it breaks
// (docs/self-hosting.md, "Measure it"). A Postgres, a Traefik that routes only to healthy containers (the
// proxy many platforms run, configured from container labels the same way), the OLD image serving, a client
// sending a steady stream of requests through the proxy, then the swap: start the NEW image, wait
// until it is healthy on the readiness probe, stop the old one with the platform's stop timeout, and
// keep the load going until well after it is gone. Everything it creates is named after the run and
// removed at the end.
//
//   bun scripts/rolling-update-sim.ts --old <image> --new <image> [--rps 40] [--stop-timeout 30]
//
// Exit code: 0 when no request failed, 1 when any did, 2 when the setup itself failed.

import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    old: { type: "string" },
    new: { type: "string" },
    rps: { type: "string", default: "40" },
    "stop-timeout": { type: "string", default: "30" },
    port: { type: "string", default: "18080" },
    "before-s": { type: "string", default: "10" },
    "after-s": { type: "string", default: "10" },
    env: { type: "string", multiple: true, default: [] },
    // NOTE: the old image's healthcheck path. An image built before the readiness probe existed
    // answers only /api/health, and polling /ready there leaves it unhealthy forever, so the swap
    // never starts. The new image is always gated on readiness, which is what is being measured.
    "old-health": { type: "string", default: "/api/health/ready" },
  },
});

if (!values.old || !values.new) {
  console.error(
    "usage: bun scripts/rolling-update-sim.ts --old <image> --new <image> [--rps 40] [--stop-timeout 30] [--port 18080] [--old-health /api/health] [--env KEY=VALUE]...",
  );
  process.exit(2);
}

const OLD_IMAGE = values.old;
const NEW_IMAGE = values.new;
const RPS = Number(values.rps);
const STOP_TIMEOUT = Number(values["stop-timeout"]);
const PORT = Number(values.port);
const BEFORE_MS = Number(values["before-s"]) * 1000;
const AFTER_MS = Number(values["after-s"]) * 1000;
const RUN = `rolling-sim-${process.pid}`;
const NETWORK = RUN;
const DB = `${RUN}-db`;
const PROXY = `${RUN}-proxy`;
const BASE = `http://127.0.0.1:${PORT}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) =>
  console.log(`[${new Date().toISOString().slice(11, 23)}] ${msg}`);

async function docker(...args: string[]) {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(`docker ${args.join(" ")} failed (${code}): ${err.trim()}`);
  return out.trim();
}

const created: string[] = [];
// NOTE: each app container's address on the run's network, read while it runs (a stopped container
// has none), to tell from the proxy's access log which one served a request.
const ips = new Map<string, string>();

async function waitFor(
  what: string,
  ms: number,
  check: () => Promise<boolean>,
) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const health = (name: string) =>
  docker("inspect", "-f", "{{.State.Health.Status}}", name);

// NOTE: the app containers carry the same router and service labels, so Traefik serves them as one
// service with a server per healthy container, which is what a platform's rolling update produces.
// The healthcheck is the readiness probe (HEALTHCHECK.md) with the interval and retries docs/self-hosting.md
// recommends: every 3 s, unhealthy after 2 failures.
async function startApp(
  name: string,
  image: string,
  healthPath = "/api/health/ready",
) {
  created.push(name);
  await docker(
    "run",
    "-d",
    "--name",
    name,
    "--network",
    NETWORK,
    "-e",
    "NODE_ENV=production",
    "-e",
    "PORT=3000",
    "-e",
    "JWT_SECRET=rolling-sim-jwt-secret-not-a-real-secret",
    "-e",
    "ENCRYPTION_KEY=rolling-sim-encryption-key-not-a-real-key",
    "-e",
    "ACCOUNT_VERIFICATION=admin",
    "-e",
    "ATTACHMENTS_ENABLED=false",
    "-e",
    `DATABASE_URL=postgres://postgres:postgres@${DB}:5432/app`,
    "-e",
    "RATE_LIMIT_PER_MIN=1000000",
    ...values.env.flatMap((kv) => ["-e", kv]),
    "--health-cmd",
    `wget -qO- http://127.0.0.1:3000${healthPath}`,
    "--health-interval",
    "3s",
    "--health-timeout",
    "3s",
    "--health-retries",
    "2",
    "--health-start-period",
    "30s",
    "--label",
    "traefik.enable=true",
    "--label",
    `rolling-sim.run=${RUN}`,
    "--label",
    "traefik.http.routers.app.rule=PathPrefix(`/`)",
    "--label",
    "traefik.http.routers.app.entrypoints=web",
    "--label",
    "traefik.http.services.app.loadbalancer.server.port=3000",
    image,
  );
  ips.set(
    await docker(
      "inspect",
      "-f",
      `{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`,
      name,
    ),
    name.endsWith("-old") ? "old" : "new",
  );
}

type Result = { ok: boolean; status?: number; error?: string };
const results: { at: number; path: string; result: Result }[] = [];
let loading = true;

async function hit(path: string): Promise<Result> {
  try {
    const res = await fetch(`${BASE}${path}`, {
      signal: AbortSignal.timeout(5000),
    });
    await res.arrayBuffer();
    return { ok: res.ok, status: res.status };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

async function load() {
  const inFlight: Promise<void>[] = [];
  let n = 0;
  while (loading) {
    const path = n++ % 2 === 0 ? "/" : "/api/health";
    const at = Date.now();
    inFlight.push(
      hit(path).then((result) => {
        results.push({ at, path, result });
      }),
    );
    await sleep(1000 / RPS);
  }
  await Promise.all(inFlight);
}

async function main() {
  log(
    `run ${RUN}: old=${OLD_IMAGE} new=${NEW_IMAGE} rps=${RPS} stop-timeout=${STOP_TIMEOUT}s`,
  );
  created.push(NETWORK);
  await docker("network", "create", NETWORK);
  created.push(DB);
  await docker(
    "run",
    "-d",
    "--name",
    DB,
    "--network",
    NETWORK,
    "-e",
    "POSTGRES_PASSWORD=postgres",
    "-e",
    "POSTGRES_DB=app",
    "postgres:18-alpine",
  );
  await waitFor("Postgres", 60_000, async () => {
    // NOTE: over TCP: on a fresh volume the image first runs a socket-only server for its init
    // scripts, which pg_isready without -h would accept while the app still cannot connect.
    await docker(
      "exec",
      DB,
      "pg_isready",
      "-h",
      "127.0.0.1",
      "-U",
      "postgres",
      "-d",
      "app",
    );
    return true;
  });
  created.push(PROXY);
  await docker(
    "run",
    "-d",
    "--name",
    PROXY,
    "--network",
    NETWORK,
    "-p",
    `127.0.0.1:${PORT}:80`,
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock:ro",
    "traefik:v3.6",
    "--providers.docker=true",
    "--providers.docker.exposedbydefault=false",
    `--providers.docker.network=${NETWORK}`,
    // NOTE: the Docker provider sees every container on the daemon; this keeps another run's (or
    // anything else's) labelled containers out of this proxy.
    `--providers.docker.constraints=Label(\`rolling-sim.run\`,\`${RUN}\`)`,
    "--entrypoints.web.address=:80",
    "--accesslog=true",
    "--accesslog.format=json",
  );

  const old = `${RUN}-old`;
  const fresh = `${RUN}-new`;
  await startApp(old, OLD_IMAGE, values["old-health"]);
  await waitFor(
    "the old container to be healthy",
    120_000,
    async () => (await health(old)) === "healthy",
  );
  await waitFor(
    "the proxy to route to the old container",
    30_000,
    async () => (await fetch(`${BASE}${values["old-health"]}`)).ok,
  );
  log("old is healthy and routed; load starts");

  const loader = load();
  await sleep(BEFORE_MS);

  log("starting new");
  await startApp(fresh, NEW_IMAGE);
  await waitFor(
    "the new container to be healthy",
    120_000,
    async () => (await health(fresh)) === "healthy",
  );
  log("new is healthy; stopping old");
  const stopAt = Date.now();
  await docker("stop", "-t", String(STOP_TIMEOUT), old);
  const stopMs = Date.now() - stopAt;
  const exitCode = Number(
    await docker("inspect", "-f", "{{.State.ExitCode}}", old),
  );
  log(`old stopped in ${stopMs} ms with exit code ${exitCode}`);

  await sleep(AFTER_MS);
  loading = false;
  await loader;

  // NOTE: which container served what, from the proxy's access log (one JSON line per request,
  // `ServiceAddr` is the upstream it picked), so the run shows both versions answering in the window.
  const servedBy: Record<string, number> = { old: 0, new: 0, none: 0 };
  let lastOldMsAfterStop: number | null = null;
  for (const line of (await docker("logs", PROXY)).split("\n")) {
    if (!line.startsWith("{")) continue;
    const entry = JSON.parse(line) as {
      ServiceAddr?: string;
      StartUTC?: string;
    };
    const who =
      ips.get((entry.ServiceAddr ?? "").split(":")[0] ?? "") ?? "none";
    servedBy[who] = (servedBy[who] ?? 0) + 1;
    if (who === "old" && entry.StartUTC)
      lastOldMsAfterStop = Date.parse(entry.StartUTC) - stopAt;
  }

  const failed = results.filter((r) => !r.result.ok);
  const summary = {
    run: RUN,
    old: OLD_IMAGE,
    new: NEW_IMAGE,
    total: results.length,
    failed: failed.length,
    oldExitCode: exitCode,
    oldStopMs: stopMs,
    servedBy,
    lastOldMsAfterStop,
    failures: failed.slice(0, 20).map((r) => ({
      msAfterStop: r.at - stopAt,
      path: r.path,
      ...r.result,
    })),
  };
  console.log(JSON.stringify(summary, null, 2));
  return failed.length === 0 ? 0 : 1;
}

let code = 2;
try {
  code = await main();
} catch (error) {
  console.error(String(error));
} finally {
  for (const name of created.reverse()) {
    const kind = name === NETWORK ? ["network", "rm"] : ["rm", "-f", "-v"];
    await docker(...kind, name).catch(() => {});
  }
}
process.exit(code);
