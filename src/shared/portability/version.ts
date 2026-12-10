// NOTE: How an importer reads an archive's `formatVersion` (docs/portability.md 2.6). Same major and
// an older or equal minor: read as is. Same major and a newer minor: read, with the fields this
// release does not know dropped and reported, since a minor only adds optional fields. An older
// major: walked up through `UPGRADERS`, one major at a time. A newer major: refused, naming the
// version needed, because a major is a change this release cannot interpret.

import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
  FORMAT_MAJOR,
  FORMAT_MINOR,
  FORMAT_VERSION,
  SEMVER_RE,
} from "@/shared/portability/format";

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

export type VersionVerdict =
  | { ok: true; version: ParsedVersion; newerMinor: boolean; upgrades: number }
  | {
      ok: false;
      code: "malformed_version" | "newer_major" | "no_upgrader";
      message: string;
    };

// NOTE: An archive of major N is turned into one of major N+1 by `UPGRADERS[N]`, over the parsed
// manifest and every line of every entity. Empty while the format has had only major 1; the first
// `upgradeV1toV2` lands with format 2.0.0 and its fixture.
export type Upgrader = (archive: {
  manifest: Record<string, unknown>;
  data: Record<string, Record<string, unknown>[]>;
}) => {
  manifest: Record<string, unknown>;
  data: Record<string, Record<string, unknown>[]>;
};

export const UPGRADERS: Readonly<Record<number, Upgrader>> = {};

export function parseVersion(value: unknown): ParsedVersion | null {
  if (typeof value !== "string" || !new RegExp(SEMVER_RE).test(value))
    return null;
  const [major, minor, patch] = value.split(".").map(Number) as [
    number,
    number,
    number,
  ];
  return { major, minor, patch };
}

export function checkFormatVersion(value: unknown): VersionVerdict {
  const version = parseVersion(value);
  if (!version) {
    return {
      ok: false,
      code: "malformed_version",
      message: `formatVersion ${JSON.stringify(value)} is not a version (MAJOR.MINOR.PATCH)`,
    };
  }
  if (version.major > FORMAT_MAJOR) {
    return {
      ok: false,
      code: "newer_major",
      message: `This archive is format ${value}; reading it needs a release that reads format ${version.major}.x, and this one reads ${FORMAT_VERSION}.`,
    };
  }
  for (let major = version.major; major < FORMAT_MAJOR; major++) {
    if (!UPGRADERS[major]) {
      return {
        ok: false,
        code: "no_upgrader",
        message: `No upgrader from format ${major}.x to ${major + 1}.x`,
      };
    }
  }
  return {
    ok: true,
    version,
    newerMinor: version.major === FORMAT_MAJOR && version.minor > FORMAT_MINOR,
    upgrades: FORMAT_MAJOR - version.major,
  };
}

export interface UnknownField {
  path: string;
}

// NOTE: Dropping walks the schema and removes every key an object does not declare, at every depth,
// and the report is the list of what went, so an importer of 1.N reading 1.M tells the person what
// the newer release wrote that this one could not keep. Not `Value.Clean`: it cleans a union only
// through a member the value already passes, and a strict object with an extra key passes none, so
// an unknown field inside `external` or `recurrence` would survive it.
export function dropUnknownFields(
  schema: TSchema,
  record: unknown,
): { value: unknown; dropped: UnknownField[] } {
  const dropped: UnknownField[] = [];
  const value = clean(schema, structuredClone(record), "", dropped);
  return { value, dropped };
}

function clean(
  schema: TSchema,
  value: unknown,
  path: string,
  out: UnknownField[],
): unknown {
  if (schema.anyOf) {
    for (const member of schema.anyOf as TSchema[]) {
      const trial: UnknownField[] = [];
      const cleaned = clean(member, structuredClone(value), path, trial);
      if (Value.Check(member, cleaned)) {
        out.push(...trial);
        return cleaned;
      }
    }
    return value;
  }
  if (schema.type === "array" && Array.isArray(value) && schema.items) {
    return value.map((item, index) =>
      clean(schema.items as TSchema, item, `${path}/${index}`, out),
    );
  }
  if (schema.type === "object" && isObject(value) && schema.properties) {
    const properties = schema.properties as Record<string, TSchema>;
    for (const key of Object.keys(value)) {
      const child = `${path}/${key}`;
      const inner = Object.hasOwn(properties, key)
        ? properties[key]
        : undefined;
      if (inner) value[key] = clean(inner, value[key], child, out);
      else {
        delete value[key];
        out.push({ path: child });
      }
    }
  }
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
