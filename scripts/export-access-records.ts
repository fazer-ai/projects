#!/usr/bin/env bun
// NOTE: fazer-ai/projects#820 (docs/legal-records.md). Exports a person's access records for a period,
// to answer a court order (Marco Civil da Internet, art. 15 and art. 22). The only way to read the
// table: the app role cannot (no SELECT policy), so this connects as the owner role, like the other
// maintenance CLIs, and stays clear of `@/config` for the same reason (see `set-admin.ts`).
// The output goes to stdout; the operator writes it to a file and delivers it as the order says.

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import {
  type ExportRequest,
  type ExportRow,
  formatExport,
  parseExportArgs,
} from "../src/shared/access-records-export";

let request: ExportRequest;
try {
  request = parseExportArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const databaseUrl =
  process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL environment variable is required");
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: databaseUrl }),
});

async function userIds(): Promise<bigint[]> {
  let personId: bigint;
  if ("id" in request.user) personId = request.user.id;
  else {
    const found = await prisma.user.findFirst({
      where: { email: request.user.email },
      select: { id: true },
    });
    if (!found)
      throw new Error(`nenhuma conta com o e-mail ${request.user.email}`);
    personId = found.id;
  }
  if (!request.withAgents) return [personId];
  // NOTE: the agents the person owns today. An agent deleted before the order is found only by its
  // own id, which the person's earlier exports or the order itself has to name.
  const agents = await prisma.user.findMany({
    where: { ownerId: personId },
    select: { id: true },
  });
  return [personId, ...agents.map((agent) => agent.id)];
}

try {
  const ids = await userIds();
  // NOTE: the bounds go in as UTC whatever the session's time zone: the driver sends a Date with no
  // offset (see `purgeExpiredAccessRecords` in the app).
  const rows = await prisma.$queryRaw<
    Array<{
      user_id: bigint;
      principal: string;
      org_id: bigint | null;
      ip: string;
      port: number | null;
      channel: string;
      occurred_at: Date;
    }>
  >`SELECT user_id, principal::text AS principal, org_id, host(ip) AS ip, port, channel::text AS channel, occurred_at
    FROM access_records
    WHERE user_id = ANY(${ids}::bigint[]) AND occurred_at BETWEEN (${request.from}::timestamp AT TIME ZONE 'UTC') AND (${request.to}::timestamp AT TIME ZONE 'UTC')
    ORDER BY occurred_at, id`;
  const exported: ExportRow[] = rows.map((row) => ({
    userId: row.user_id,
    principal: row.principal,
    orgId: row.org_id,
    ip: row.ip,
    port: row.port,
    channel: row.channel,
    occurredAt: row.occurred_at,
  }));
  process.stdout.write(formatExport(exported, request.format));
  console.error(`${exported.length} registro(s)`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
