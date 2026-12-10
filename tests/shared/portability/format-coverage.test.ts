import { describe, expect, test } from "bun:test";
import type { TSchema } from "@sinclair/typebox";
import {
  COLUMN_MAP,
  ENTITIES,
  type EntityName,
  EXCLUDED_MODELS,
} from "@/shared/portability/format";

const SCALARS = new Set([
  "String",
  "Int",
  "BigInt",
  "Boolean",
  "DateTime",
  "Json",
  "Float",
  "Decimal",
  "Bytes",
]);

// NOTE: Each model's columns, read from the schema text: a field whose type is a scalar, an enum or
// `Unsupported(...)` is a column; one whose type is another model is a relation and has no column.
function prismaModels(schema: string): Map<string, string[]> {
  const enums = new Set(
    [...schema.matchAll(/^enum\s+(\w+)\s*\{/gm)].map((m) => m[1] as string),
  );
  const models = new Map<string, string[]>();
  for (const match of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const columns: string[] = [];
    for (const raw of (match[2] as string).split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const [name, type] = line.split(/\s+/) as [string, string | undefined];
      if (!type) continue;
      const base = type.replace(/[?[\]]/g, "");
      if (
        SCALARS.has(base) ||
        enums.has(base) ||
        type.startsWith("Unsupported(")
      )
        columns.push(name);
    }
    models.set(match[1] as string, columns);
  }
  return models;
}

function unwrap(schema: TSchema): TSchema {
  if (schema.anyOf) {
    const member = (schema.anyOf as TSchema[]).find((s) => s.type !== "null");
    return member ? unwrap(member) : schema;
  }
  if (schema.type === "array" && schema.items) return unwrap(schema.items);
  return schema;
}

function recordProperties(path: string): Record<string, TSchema> | null {
  const [root, ...rest] = path.split(".");
  let schema: TSchema | undefined = ENTITIES[root as EntityName];
  for (const key of rest) {
    schema = schema ? unwrap(schema).properties?.[key] : undefined;
  }
  return schema ? (unwrap(schema).properties ?? null) : null;
}

function coverageProblems(schemaText: string): string[] {
  const models = prismaModels(schemaText);
  const problems: string[] = [];
  const mapped = new Set(COLUMN_MAP.map((m) => m.model));
  for (const model of models.keys()) {
    if (!mapped.has(model) && !EXCLUDED_MODELS[model])
      problems.push(
        `model ${model} is neither mapped in COLUMN_MAP nor in EXCLUDED_MODELS`,
      );
  }
  for (const model of Object.keys(EXCLUDED_MODELS)) {
    if (!models.has(model))
      problems.push(`EXCLUDED_MODELS names ${model}, which no longer exists`);
  }
  for (const mapping of COLUMN_MAP) {
    const columns = models.get(mapping.model);
    if (!columns) {
      problems.push(
        `COLUMN_MAP names ${mapping.model}, which no longer exists`,
      );
      continue;
    }
    const properties = recordProperties(mapping.record);
    if (!properties) {
      problems.push(`${mapping.model}: record ${mapping.record} not found`);
      continue;
    }
    for (const column of columns) {
      const target = mapping.columns[column];
      if (target === undefined)
        problems.push(
          `${mapping.model}.${column} is neither in ${mapping.record} nor excluded in format.ts`,
        );
      else if (typeof target === "string" && !(target in properties))
        problems.push(
          `${mapping.model}.${column} maps to ${mapping.record}.${target}, which the record does not declare`,
        );
    }
    for (const column of Object.keys(mapping.columns)) {
      if (!columns.includes(column))
        problems.push(
          `COLUMN_MAP lists ${mapping.model}.${column}, which is not a column`,
        );
    }
  }
  return problems;
}

const schemaText = await Bun.file("prisma/schema.prisma").text();

describe("every column of an exported table is in its record or excluded by name", () => {
  test("the real Prisma schema is fully covered", () => {
    expect(coverageProblems(schemaText)).toEqual([]);
  });

  test("the parser reads the columns it is meant to read", () => {
    const models = prismaModels(schemaText);
    expect(models.get("Task")).toContain("searchVector");
    expect(models.get("Task")).toContain("descriptionFormat");
    expect(models.get("Task")).not.toContain("project");
    expect(models.get("Notification")?.length).toBeGreaterThan(0);
  });

  test("a column added to tasks later fails, naming it", () => {
    const grown = schemaText.replace(
      /^model Task \{\n/m,
      'model Task {\n  reviewedAt DateTime? @map("reviewed_at")\n',
    );
    expect(coverageProblems(grown)).toEqual([
      "Task.reviewedAt is neither in tasks nor excluded in format.ts",
    ]);
  });

  test("a column added to a folded relation fails too", () => {
    const grown = schemaText.replace(
      /^model TaskAssignee \{\n/m,
      "model TaskAssignee {\n  role String?\n",
    );
    expect(coverageProblems(grown)).toEqual([
      "TaskAssignee.role is neither in tasks.assigneeIds nor excluded in format.ts",
    ]);
  });

  test("a model added later fails until it is placed", () => {
    const grown = `${schemaText}\nmodel Goal {\n  id BigInt @id\n  title String\n}\n`;
    expect(coverageProblems(grown)).toEqual([
      "model Goal is neither mapped in COLUMN_MAP nor in EXCLUDED_MODELS",
    ]);
  });

  test("a mapping to a key the record does not declare fails", () => {
    const task = COLUMN_MAP.find((m) => m.model === "Task");
    if (!task) throw new Error("Task is not mapped");
    const original = task.columns.title;
    task.columns.title = "headline";
    try {
      expect(coverageProblems(schemaText)).toEqual([
        "Task.title maps to tasks.headline, which the record does not declare",
      ]);
    } finally {
      task.columns.title = original as string;
    }
  });
});
