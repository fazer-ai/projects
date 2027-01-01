import { initSetupState } from "@/api/features/auth/setup.service";
import { resolveAwaitingReleaseUntilDone } from "@/api/features/bug-reports/bug-reports.service";
import { startJobs, stopJobs } from "@/api/features/core/jobs/jobs.runtime";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { registerAppJobs } from "@/api/jobs";
import { settleDefaultOrganizationAtBoot } from "@/api/lib/default-organization";
import {
  closeErrorReporting,
  initErrorReporting,
  logUncaughtUnderHot,
} from "@/api/lib/error-reporting";
import logger, { loggableConfig } from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import { checkRlsRole, RLS_REFUSAL } from "@/api/lib/rls-boot";
import {
  background,
  installGracefulShutdown,
  isDraining,
  releaseAll,
} from "@/api/lib/shutdown";
import app from "@/app";
import config from "@/config";

const MAX_PORT_ATTEMPTS = 10;

logUncaughtUnderHot();
// NOTE: before the server takes requests, so the first failing one is already reported.
await initErrorReporting();

// NOTE: fazer-ai/projects#648. Whether row-level security binds the app's own connection, before any
// request is served (src/api/lib/rls-boot.ts).
const rlsVerdict = await checkRlsRole(
  () =>
    prisma.$queryRaw<Array<{ bypasses: boolean }>>`
      SELECT (rolsuper OR rolbypassrls) AS bypasses FROM pg_roles WHERE rolname = current_user
    `,
  {
    production: config.env === "production",
    multiOrganization: config.organizationsMode === "multi",
    bypassAccepted: config.rlsBypassAccepted,
  },
);
if (rlsVerdict === "refuse") {
  logger.fatal(RLS_REFUSAL);
  process.exit(1);
}

let port = config.port;

// NOTE: Everything that needs the bound server runs in the listen callback,
// never via a synchronous `app.server` read after `app.listen()`. Under
// `bun --hot` the underlying server is reused and `app.server` is (re)assigned
// on a later tick, so a synchronous read races and yields `undefined:undefined`
// for host/port and a silently-unwired publisher. The callback fires once the
// server is actually bound, on both cold start and hot reload.
for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
  try {
    app.listen(port, (server) => {
      // Wire the realtime service's publisher to the underlying Bun server's
      // `publish(topic, data)`. Every realtime event (organization topics,
      // per-user push) flows through this. without it they silently no-op.
      setPublisher((topic, data) => server.publish(topic, data));
      // NOTE: Here and not at module level: this callback fires on every `bun --hot` reload too, and
      // `startJobs` stops the loop the previous module left armed before arming its own.
      registerAppJobs();
      startJobs();
      logger.info(
        `${config.packageInfo.name}@${config.packageInfo.version} running on http://${server.hostname}:${server.port}`,
      );
    });
    break;
  } catch (error) {
    const code =
      error instanceof Error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code === "EADDRINUSE" && attempt < MAX_PORT_ATTEMPTS - 1) {
      logger.warn("Port %d is in use, trying %d...", port, port + 1);
      port++;
      continue;
    }
    throw error;
  }
}

// NOTE: only in production: under `bun --hot` this module re-runs on every reload, and a developer's
// Ctrl-C should not wait out a drain meant for a proxy that is not there.
if (config.env === "production") {
  installGracefulShutdown({
    ...config.shutdown,
    server: () => app.server ?? undefined,
    // NOTE: the job loop claims nothing more once draining starts. a round already running finishes
    // inside the drain or is reaped by its claim TTL like any other cut run (docs/jobs.md).
    stopWork: stopJobs,
    // NOTE: the SDK's own process hooks are off, so the reports the last requests queued are flushed
    // here, next to the pool, inside the same RELEASE_TIMEOUT_MS.
    release: () => releaseAll(() => prisma.$disconnect(), closeErrorReporting),
    exit: (code) => process.exit(code),
  });
}

logger.info("Loaded config %s", loggableConfig({ ...config, port }));

if (config.proxyHopsNotice) logger.warn(config.proxyHopsNotice);

// NOTE: Resolve first-run setup state once at boot (logs the setup URL/token
// when no users exist). Called explicitly here rather than via app.onStart so
// `bun --hot` reloads don't re-run it and regenerate the token. Tolerant of a
// DB outage: setup stays "required" and the atomic insert still guards it.
try {
  await initSetupState();
} catch (error) {
  logger.warn({ error }, "Failed to initialize first-run setup state");
}

// NOTE: fazer-ai/projects#823. Organization 1 with no members leaves the listings in `multi`
// (src/api/lib/default-organization.ts). tolerant of a database outage like the setup state.
await settleDefaultOrganizationAtBoot(config.organizationsMode);

// NOTE: fazer-ai/projects#654. Reports the operator marked "fixed, awaiting the next version" under an
// earlier version are resolved now, in this one, with the "fixed in version X" email (docs/bug-reports.md).
// Off the boot path, so a slow mail provider never delays the server, and tried again until the database
// answers; under `bun dev` nothing runs, since a dev server is not a version anyone ships.
if (config.bugReports.enabled && config.env !== "development") {
  resolveAwaitingReleaseUntilDone(config.packageInfo.version, {
    track: background,
    stopped: isDraining,
  });
}
