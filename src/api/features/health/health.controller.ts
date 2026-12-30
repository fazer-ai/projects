import Elysia, { t } from "elysia";
import { ServiceUnavailableError } from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import prisma from "@/api/lib/prisma";
import { isDraining } from "@/api/lib/shutdown";
import config from "@/config";
import { EDITION } from "@/shared/edition";
import { literalUnion } from "@/shared/literal-union";

type DbHealth = { ok: true } | { ok: false; error: string };

async function checkDb(): Promise<DbHealth> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// NOTE: a database that stops answering (a paused container, a dropped
// packet) leaves the query waiting on the pool with no deadline of its own, and
// a probe that hangs is read by a platform as a timeout at best. Both probes
// stop waiting after this long, well inside the image's 10 s HEALTHCHECK
// timeout: liveness reports `degraded` and readiness answers 503. The query
// left behind still finishes or fails on its own; this only stops waiting.
export const DB_PROBE_TIMEOUT_MS = 2000;

export async function checkDbWithin(ms: number): Promise<DbHealth> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<DbHealth>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, error: `no answer within ${ms} ms` }),
      ms,
    );
  });
  try {
    return await Promise.race([checkDb(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export const healthController = new Elysia({
  prefix: "/health",
  tags: ["System"],
})
  .get(
    "/",
    async () => {
      const base = {
        name: config.packageInfo.name,
        version: config.packageInfo.version,
        // NOTE: which edition this instance runs, so support can tell (docs/editions.md, section 5).
        edition: EDITION,
      };

      const db = await checkDbWithin(DB_PROBE_TIMEOUT_MS);
      return {
        ...base,
        status: db.ok ? "ok" : "degraded",
        db,
      };
    },
    {
      detail: {
        ...doc(
          docText(
            "openapi.health.livenessAndDatabaseProbe.summary",
            "Liveness and database probe",
          ),
          docText(
            "openapi.health.livenessAndDatabaseProbe.description",
            "Always 200, within about 2 s: `status` is `ok` or `degraded`, and `db.ok` says whether the database answered in time. `edition` is `saas` (the Cloud edition), `pro` or `free`. The Docker healthcheck polls this.",
          ),
        ),
        security: [],
        responses: {
          200: jsonResponse(
            docText(
              "openapi.health.serviceNameVersionEditionStatus",
              "Service name, version, edition, status and database probe.",
            ),
            t.Object({
              status: t.String(),
              db: t.Union([
                t.Object({ ok: t.Literal(true) }),
                t.Object({ ok: t.Literal(false), error: t.String() }),
              ]),
              name: t.String(),
              version: t.String(),
              edition: literalUnion(["saas", "pro", "free"]),
            }),
          ),
        },
      },
    },
  )
  // NOTE: readiness, the probe a rolling deploy gates on (HEALTHCHECK.md). It
  // fails when the database does not answer, which `/health` must never do.
  .get(
    "/ready",
    async () => {
      // NOTE: a stop signal arrived (src/api/lib/shutdown.ts): this process still serves, but a proxy
      // routing on health must stop sending it new requests before the listener closes.
      if (isDraining()) throw new ServiceUnavailableError("Shutting down");
      const db = await checkDbWithin(DB_PROBE_TIMEOUT_MS);
      // NOTE: the signal may have arrived while the probe waited on the database.
      if (isDraining()) throw new ServiceUnavailableError("Shutting down");
      if (!db.ok) {
        // NOTE: the caller gets a generic 503; the reason (refused, bad
        // credentials, no answer in time) stays in the log, where a failed
        // deploy is diagnosed.
        logger.warn({ reason: db.error }, "Readiness probe failed");
        throw new ServiceUnavailableError("Database unreachable");
      }
      return { status: "ready" as const };
    },
    {
      detail: {
        ...doc(
          docText("openapi.health.readinessProbe.summary", "Readiness probe"),
          docText(
            "openapi.health.readinessProbe.description",
            "200 once the database answers, 503 while it does not, takes longer than 2 s, or the process is shutting down. This is the probe a rolling deployment should poll; `/health` is liveness and never fails.",
          ),
        ),
        security: [],
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.health.success.ready",
              "The server is ready to take requests.",
            ),
            t.Object({ status: t.Literal("ready") }),
          ),
        }),
      },
      response: errors(503),
    },
  );
