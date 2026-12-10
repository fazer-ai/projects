// NOTE: fazer-ai/projects#820 (docs/legal-records.md). The pure half of `bun export-access-records`,
// the command that answers a court order for the access records (Marco Civil, art. 15, paragraph 3,
// and art. 22): parsing the request and formatting the answer. Lives in `src/shared/` because the
// CLI must not import `@/config` (see `tests/scripts/cli-app-independence.test.ts`).

export type ExportFormat = "csv" | "json";

export interface ExportRequest {
  // NOTE: an id works after the account is gone (the records outlive it); an email only while the
  // account exists, since the table keeps no email.
  user: { id: bigint } | { email: string };
  from: Date;
  to: Date;
  format: ExportFormat;
  withAgents: boolean;
}

export interface ExportRow {
  userId: bigint;
  principal: string;
  orgId: bigint | null;
  ip: string;
  port: number | null;
  channel: string;
  occurredAt: Date;
}

export const EXPORT_USAGE =
  "Usage: bun export-access-records --user <id|email> --from <date> --to <date> [--format csv|json] [--with-agents]";

// NOTE: a bare date is a whole day in UTC: `--from 2026-05-01 --to 2026-05-31` covers 01/05 00:00
// through the end of 31/05. A full ISO timestamp with its offset is taken as given.
function parseInstant(value: string, endOfDay: boolean): Date {
  const bareDate = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(bareDate ? `${value}T00:00:00.000Z` : value);
  // NOTE: the date must name a day that exists, in a bare date and in an instant alike:
  // `new Date("2026-02-31")` rolls over to 03/03 instead of failing, and an export of a period
  // nobody asked for is worse than a refusal.
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  const real =
    day !== null &&
    new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])))
      .toISOString()
      .slice(0, 10) === day[0];
  // NOTE: an instant names its offset (`Z` or `-03:00`): without one it would be read in the
  // operator's machine time zone, and the same arguments would export another period elsewhere.
  const zoned = bareDate || /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  if (Number.isNaN(date.getTime()) || !real || !zoned)
    throw new Error(`data inválida: ${value}`);
  if (bareDate && endOfDay) return new Date(date.getTime() + 86_400_000 - 1);
  return date;
}

export function parseExportArgs(argv: string[]): ExportRequest {
  const values = new Map<string, string>();
  let withAgents = false;
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index] ?? "";
    if (flag === "--with-agents") {
      withAgents = true;
      continue;
    }
    if (!["--user", "--from", "--to", "--format"].includes(flag))
      throw new Error(`opção desconhecida: ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${flag} pede um valor`);
    values.set(flag, value);
    index++;
  }
  const user = values.get("--user");
  const from = values.get("--from");
  const to = values.get("--to");
  if (!user || !from || !to) throw new Error(EXPORT_USAGE);
  const format = values.get("--format") ?? "csv";
  if (format !== "csv" && format !== "json")
    throw new Error(`formato inválido: ${format}`);
  const request: ExportRequest = {
    user: /^\d+$/.test(user)
      ? { id: BigInt(user) }
      : { email: user.trim().toLowerCase() },
    from: parseInstant(from, false),
    to: parseInstant(to, true),
    format,
    withAgents,
  };
  if (request.from.getTime() > request.to.getTime())
    throw new Error("--from depois de --to");
  return request;
}

const CSV_HEADER = "user_id,principal,org_id,ip,port,channel,occurred_at";

export function formatExport(rows: ExportRow[], format: ExportFormat): string {
  if (format === "json")
    return `${JSON.stringify(
      rows.map((row) => ({
        user_id: row.userId.toString(),
        principal: row.principal,
        org_id: row.orgId?.toString() ?? null,
        ip: row.ip,
        port: row.port,
        channel: row.channel,
        occurred_at: row.occurredAt.toISOString(),
      })),
      null,
      2,
    )}\n`;
  // NOTE: no field can hold a comma or a quote (ids, an inet, enum values, an ISO instant), so the
  // CSV needs no quoting.
  const lines = rows.map((row) =>
    [
      row.userId.toString(),
      row.principal,
      row.orgId?.toString() ?? "",
      row.ip,
      row.port ?? "",
      row.channel,
      row.occurredAt.toISOString(),
    ].join(","),
  );
  return `${[CSV_HEADER, ...lines].join("\n")}\n`;
}
