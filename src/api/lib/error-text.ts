import { databaseFailure, linkedTo } from "@/api/lib/error-copy";

const MAX_LINKED = 10;

// NOTE: a library may change the message after the stack was written, and then the stack has only the old one.
const withCalls = (error: Error) =>
  error.stack?.includes(error.message)
    ? error.stack
    : `${error}\n${error.stack ?? ""}`;

// NOTE: an error as the log writes it: the message, the calls, and the same of what it carries. The error
// service gets no detail of a message (docs/error-reporting.md), so this is the only record of it.
export function errorText(
  error: unknown,
  left = { count: MAX_LINKED },
): string {
  if (!(error instanceof Error))
    return typeof error === "object" ? "an object" : String(error);
  const { cause, errors } = linkedTo(error);
  const lines = [withCalls(error)];
  // NOTE: the code of the database, which the event carries too, and the text it goes with. The message of
  // some Prisma errors has both already.
  const database = databaseFailure(error);
  if (database?.code && !error.message.includes(database.code))
    lines.push(`database error ${database.code}: ${database.message}`);
  for (const [label, linked] of [
    ...(cause == null || (database && !(cause instanceof Error))
      ? []
      : [["caused by", cause] as const]),
    ...errors.map((one) => ["one of its errors", one] as const),
  ]) {
    if (left.count-- <= 0) break;
    lines.push(`${label}: ${errorText(linked, left)}`);
  }
  return lines.join("\n");
}
