import type { FilterNode } from "@/shared/filter-dsl";

// NOTE: fazer-ai/projects#1049 (docs/portability.md 4.4). A saved view imported from another
// organization may filter by a label or a status that has no match here. The view comes in with that
// operand replaced by a marker, an object where the grammar takes an id, so every reader of the
// filter refuses it (`validateFilter`) instead of showing tasks as if the condition were there.

export const MISSING_FIELDS = ["label", "status"] as const;
export type MissingField = (typeof MISSING_FIELDS)[number];

// NOTE: `missing` numbers the operand inside its view, so the same label named in two conditions is
// chosen once. The names are what the archive says, null when it says nothing.
export interface MissingMarker {
  missing: number;
  name: string | null;
  workflow: string | null;
}

export interface MissingOperand {
  ref: number;
  field: MissingField;
  name: string | null;
  workflow: string | null;
  // NOTE: the view leaves out what has it ("is not", or inside a `not`), everywhere it is named.
  excluded: boolean;
}

const NAME_MAX = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nameOf = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== ""
    ? value.slice(0, NAME_MAX)
    : null;

// NOTE: an archive can hold any JSON here, so an object that is not a marker still reads as one with
// nothing to say.
export function readMarker(value: unknown): MissingMarker | null {
  if (!isRecord(value)) return null;
  return {
    missing: Number.isSafeInteger(value.missing) ? Number(value.missing) : 0,
    name: nameOf(value.name),
    workflow: nameOf(value.workflow),
  };
}

export const missingMarker = (
  operand: Omit<MissingOperand, "excluded">,
): MissingMarker => ({
  missing: operand.ref,
  name: nameOf(operand.name),
  workflow: nameOf(operand.workflow),
});

function mapOperands(
  node: unknown,
  each: (field: MissingField, value: unknown, excluded: boolean) => unknown,
  negated = false,
): unknown {
  if (!isRecord(node)) return node;
  const inside = (child: unknown) => mapOperands(child, each, negated);
  if (Array.isArray(node.and)) return { ...node, and: node.and.map(inside) };
  if (Array.isArray(node.or)) return { ...node, or: node.or.map(inside) };
  if (node.not !== undefined)
    return { ...node, not: mapOperands(node.not, each, !negated) };
  const field = MISSING_FIELDS.find((name) => name === node.field);
  if (!field || node.value === undefined) return node;
  const excluded = (node.op === "neq" || node.op === "nin") !== negated;
  return {
    ...node,
    value: Array.isArray(node.value)
      ? [...new Set(node.value.map((value) => each(field, value, excluded)))]
      : each(field, node.value, excluded),
  };
}

export function missingOperands(filter: unknown): MissingOperand[] {
  const found = new Map<string, MissingOperand>();
  mapOperands(filter, (field, value, excluded) => {
    const marker = readMarker(value);
    if (marker) {
      const key = missingKey({ field, ref: marker.missing });
      found.set(key, {
        ref: marker.missing,
        field,
        name: marker.name,
        workflow: marker.workflow,
        excluded: excluded && (found.get(key)?.excluded ?? true),
      });
    }
    return value;
  });
  return [...found.values()];
}

export const missingKey = (operand: Pick<MissingOperand, "field" | "ref">) =>
  `${operand.field}:${operand.ref}`;

// NOTE: `chosen` maps `missingKey` to the id picked here; an operand with none keeps its marker.
export function fillMissing(
  filter: unknown,
  chosen: Readonly<Record<string, string>>,
): FilterNode {
  return mapOperands(filter, (field, value) => {
    const marker = readMarker(value);
    if (!marker) return value;
    return chosen[missingKey({ field, ref: marker.missing })] || value;
  }) as FilterNode;
}

// NOTE: every label and status id a filter names, as text.
export function namedOperands(filter: unknown): Record<MissingField, string[]> {
  const ids: Record<MissingField, string[]> = { label: [], status: [] };
  mapOperands(filter, (field, value) => {
    if (typeof value === "string" || typeof value === "number")
      ids[field].push(String(value));
    return value;
  });
  return ids;
}
