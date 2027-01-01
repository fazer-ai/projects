import { linkedTo } from "@/api/lib/error-copy";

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
  for (const [label, linked] of [
    ...(cause == null ? [] : [["caused by", cause] as const]),
    ...errors.map((one) => ["one of its errors", one] as const),
  ]) {
    if (left.count-- <= 0) break;
    lines.push(`${label}: ${errorText(linked, left)}`);
  }
  return lines.join("\n");
}
