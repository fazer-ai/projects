// NOTE: The CSVs of docs/portability.md 2.4: one per entity, for reading in a spreadsheet and never
// for the import. RFC 4180 (comma, CRLF, a field quoted when it holds a comma, a quote or a line
// break, quotes doubled), UTF-8 with a BOM so Excel reads the accents, and OWASP's CSV injection
// rule: a text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading
// `'`, since a title anyone in the organization wrote would otherwise run as a formula. Numbers
// and booleans are written as they are: they come from the format's own integer and boolean
// fields, never from what a person typed, and a negative number is not a formula.

import {
  ENTITIES,
  type EntityName,
  type EntityRecord,
} from "@/shared/portability/format";

export const CSV_BOM = "﻿";
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  let text = typeof value === "string" ? value : JSON.stringify(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvRow(values: readonly unknown[]): string {
  return `${values.map(csvCell).join(",")}\r\n`;
}

// NOTE: What a flattened cell needs to name people and labels by what a person reads (a handle, a
// title) rather than by id. The archive writer fills it from people.jsonl and labels.jsonl, which
// are written before every entity that references them.
export interface CsvLookups {
  handles: Map<string, string>;
  labels: Map<string, string>;
}

export function emptyLookups(): CsvLookups {
  return { handles: new Map(), labels: new Map() };
}

export function csvColumns(entity: EntityName): string[] {
  return Object.keys(ENTITIES[entity].properties);
}

const join = (values: string[]) => values.join("; ");

function flatten(column: string, value: unknown, lookups: CsvLookups): unknown {
  if (value === null || value === undefined || typeof value !== "object")
    return value;
  const handle = (id: string) => lookups.handles.get(id) ?? id;
  const rows = Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
  switch (column) {
    case "assigneeIds":
    case "memberIds":
    case "subscriberIds":
      return join(rows.map((row) => handle(String(row.personId))));
    case "labelIds":
      return join(
        rows.map((row) => {
          const id = String(row.labelId);
          return lookups.labels.get(id) ?? id;
        }),
      );
    case "reactions":
      return join(
        rows.map(
          (row) => `${String(row.emoji)} ${handle(String(row.personId))}`,
        ),
      );
    case "statuses":
      return join(rows.map((row) => String(row.name)));
    case "recurrence":
      return (value as { ical: string }).ical;
    case "external": {
      const external = value as { source: string; id: string };
      return `${external.source}:${external.id}`;
    }
    case "importedAuthor": {
      const author = value as { name: string; email: string | null };
      return author.email ? `${author.name} <${author.email}>` : author.name;
    }
    default:
      return JSON.stringify(value);
  }
}

export function csvHeader(entity: EntityName): string {
  return `${CSV_BOM}${csvRow(csvColumns(entity))}`;
}

export function csvLine<E extends EntityName>(
  entity: E,
  record: EntityRecord<E>,
  lookups: CsvLookups,
): string {
  const fields = record as Record<string, unknown>;
  return csvRow(
    csvColumns(entity).map((column) =>
      flatten(column, fields[column], lookups),
    ),
  );
}
