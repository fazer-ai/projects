// The filter DSL behind task search, the My tasks/Today/Upcoming views, their counters and saved
// views: the grammar, the validation that turns any JSON into a filter or names the first invalid
// node, the resolution of its dates in the caller's time zone, and the schema published in the
// OpenAPI document. Isomorphic and free of application imports (see `src/shared/handles.ts`), so
// the client can build and check the same filters; compiling one into a Prisma `where` is the API's
// job (`tasks.filter.ts`).
//
// A node is `{ and: [...] }`, `{ or: [...] }`, `{ not: node }` or a condition
// `{ field, op, value }`. Which operators a field takes, and what its value looks like, is declared
// once in `FILTER_FIELDS`: the validator and the published schema are both derived from it.

import { type TSchema, Type } from "@sinclair/typebox";
import {
  parseDateValue,
  type RelativeDateContext,
  resolveDateValue,
} from "@/shared/dates";
import { docText } from "@/shared/doc-text";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";

export const FILTER_OPERATORS = [
  "eq",
  "neq",
  "in",
  "nin",
  "lt",
  "lte",
  "gt",
  "gte",
  "between",
  "empty",
  "notEmpty",
  "contains",
] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export const STATUS_CATEGORIES = [
  "BACKLOG",
  "TODO",
  "IN_PROGRESS",
  "DONE",
  "CANCELED",
] as const;
export const CREATOR_KINDS = ["HUMAN", "AGENT"] as const;

// NOTE: Bounds that keep one request from costing more than a page of results: a filter is at
// most this deep and this large, and a list operand at most as long as the largest page.
export const FILTER_MAX_DEPTH = 10;
export const FILTER_MAX_NODES = 200;
export const FILTER_MAX_LIST = 200;
export const FILTER_TEXT_MAX_LENGTH = 200;
export const FILTER_STRING_MAX_LENGTH = 255;

type ValueKind =
  | "id"
  | "user"
  | "enum"
  | "bool"
  | "int"
  | "date"
  | "string"
  | "text";

interface FieldSpec {
  kind: ValueKind;
  ops: readonly FilterOperator[];
  description: string;
  values?: readonly string[];
  min?: number;
  max?: number;
  includeChildren?: true;
}

const SET = ["eq", "neq", "in", "nin"] as const;
const PRESENCE = ["empty", "notEmpty"] as const;
const RANGE = ["lt", "lte", "gt", "gte", "between"] as const;

export const FILTER_FIELDS = {
  project: {
    kind: "id",
    ops: SET,
    includeChildren: true,
    description: docText(
      "openapi.filters.projectIdIncludechildrenTrueAlso",
      "Project id. `includeChildren: true` also matches every descendant of the project(s).",
    ),
  },
  status: {
    kind: "id",
    ops: SET,
    description: docText("openapi.filters.taskStatusId", "Task status id."),
  },
  statusCategory: {
    kind: "enum",
    values: STATUS_CATEGORIES,
    ops: SET,
    description: docText(
      "openapi.filters.categoryOfTheTaskS",
      "Category of the task's status.",
    ),
  },
  done: {
    kind: "bool",
    ops: ["eq"],
    description: docText(
      "openapi.filters.whetherTheTaskIsClosed",
      "Whether the task is closed.",
    ),
  },
  assignee: {
    kind: "user",
    ops: [...SET, ...PRESENCE],
    description: docText(
      "openapi.filters.eqMeansAmongTheAssignees",
      '`eq` means "among the assignees", `neq` "not among them"; `empty` means no assignee. `"me"` is the caller.',
    ),
  },
  creator: {
    kind: "user",
    ops: SET,
    description: docText(
      "openapi.filters.whoCreatedTheTaskMe",
      'Who created the task. `"me"` is the caller and their agents: a task one of your agents created counts as yours (for an agent, `"me"` is its owner and the owner\'s agents).',
    ),
  },
  creatorKind: {
    kind: "enum",
    values: CREATOR_KINDS,
    ops: SET,
    description: docText(
      "openapi.filters.whetherTheCreatorIsA",
      "Whether the creator is a human or an agent.",
    ),
  },
  label: {
    kind: "id",
    ops: [...SET, ...PRESENCE],
    description: docText(
      "openapi.filters.eqMeansHasTheLabel",
      '`eq` means "has the label"; `empty` means no label at all.',
    ),
  },
  priority: {
    kind: "int",
    min: 0,
    max: 5,
    ops: [...SET, ...RANGE],
    description: docText(
      "openapi.filters.priority0NoneTo5",
      "Priority, 0 (none) to 5.",
    ),
  },
  dueAt: {
    kind: "date",
    ops: ["eq", "neq", ...RANGE, ...PRESENCE],
    description: docText("openapi.filters.dueDate", "Due date."),
  },
  startAt: {
    kind: "date",
    ops: ["eq", "neq", ...RANGE, ...PRESENCE],
    description: docText("openapi.filters.startDate", "Start date."),
  },
  doneAt: {
    kind: "date",
    ops: ["eq", "neq", ...RANGE, ...PRESENCE],
    description: docText(
      "openapi.filters.whenTheTaskWasCompleted",
      "When the task was completed.",
    ),
  },
  createdAt: {
    kind: "date",
    ops: ["eq", "neq", ...RANGE],
    description: docText(
      "openapi.filters.whenTheTaskWasCreated",
      "When the task was created.",
    ),
  },
  updatedAt: {
    kind: "date",
    ops: ["eq", "neq", ...RANGE],
    description: docText(
      "openapi.filters.whenTheTaskLastChanged",
      "When the task last changed.",
    ),
  },
  projectArchived: {
    kind: "bool",
    ops: ["eq"],
    description: docText(
      "openapi.filters.whetherTheTaskSOwn",
      "Whether the task's own project is archived (not its parent's). The personal views take `false`.",
    ),
  },
  recurring: {
    kind: "bool",
    ops: ["eq"],
    description: docText(
      "openapi.filters.whetherTheTaskHasA",
      "Whether the task has a recurrence.",
    ),
  },
  externalId: {
    kind: "string",
    ops: [...SET, ...PRESENCE],
    description: docText(
      "openapi.filters.idOfTheTaskIn",
      "Id of the task in the system it was imported from.",
    ),
  },
  text: {
    kind: "text",
    ops: ["contains"],
    description: docText(
      "openapi.filters.fullTextSearchOverThe",
      "Full-text search over the title and the description.",
    ),
  },
  mentions: {
    kind: "user",
    ops: [...SET, ...PRESENCE],
    description: docText(
      "openapi.filters.aUserMentionedInThe",
      'A user mentioned in the description. `"me"` is the caller.',
    ),
  },
  reviewer: {
    kind: "user",
    ops: [...SET, ...PRESENCE],
    description: docText(
      "openapi.filters.whoTheTaskSOpen",
      'Who the task\'s open review request is with. `empty` means no open request. `"me"` is the caller and their agents: a request made to one of your agents waits on you.',
    ),
  },
  reviewRequester: {
    kind: "user",
    ops: SET,
    description: docText(
      "openapi.filters.whoAskedForTheTask",
      'Who asked for the task\'s open review. `"me"` is the caller and their agents.',
    ),
  },
} as const satisfies Record<string, FieldSpec>;

export type FilterField = keyof typeof FILTER_FIELDS;
export type FilterScalar = string | number | boolean;
export type FilterValue = FilterScalar | FilterScalar[];

export interface FilterCondition {
  field: FilterField;
  op: FilterOperator;
  value?: FilterValue;
  includeChildren?: boolean;
}
export type FilterNode =
  | { and: FilterNode[] }
  | { or: FilterNode[] }
  | { not: FilterNode }
  | FilterCondition;

export type ResolvedFilterValue = FilterValue | Date | Date[];
export interface ResolvedFilterCondition
  extends Omit<FilterCondition, "value"> {
  value?: ResolvedFilterValue;
}
export type ResolvedFilterNode =
  | { and: ResolvedFilterNode[] }
  | { or: ResolvedFilterNode[] }
  | { not: ResolvedFilterNode }
  | ResolvedFilterCondition;

export type FilterErrorCode =
  | "invalidNode"
  | "unknownKey"
  | "unknownField"
  | "unknownOperator"
  | "operatorNotAllowed"
  | "invalidValue"
  | "tooDeep"
  | "tooManyNodes"
  | "invalidSort";

// NOTE: `path` is the JSON Pointer of the invalid NODE inside the filter ("" is the root), and
// `key` the member of that node that is wrong, when there is one. The API prefixes `path` with
// where the filter sits in the request.
export interface FilterError {
  code: FilterErrorCode;
  path: string;
  key?: string;
  message: string;
}

export type FilterValidation =
  | { ok: true; filter: FilterNode }
  | { ok: false; error: FilterError };

class FilterInvalid extends Error {
  constructor(readonly error: FilterError) {
    super(error.message);
  }
}

function fail(
  code: FilterErrorCode,
  path: string,
  message: string,
  key?: string,
): never {
  throw new FilterInvalid(
    key ? { code, path, key, message } : { code, path, message },
  );
}

export function validateFilter(input: unknown): FilterValidation {
  try {
    return { ok: true, filter: validateNode(input, "", 1, { nodes: 0 }) };
  } catch (error) {
    if (error instanceof FilterInvalid) {
      return { ok: false, error: error.error };
    }
    throw error;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateNode(
  node: unknown,
  path: string,
  depth: number,
  state: { nodes: number },
): FilterNode {
  if (depth > FILTER_MAX_DEPTH) {
    fail("tooDeep", path, `A filter nests at most ${FILTER_MAX_DEPTH} levels`);
  }
  state.nodes += 1;
  if (state.nodes > FILTER_MAX_NODES) {
    fail(
      "tooManyNodes",
      path,
      `A filter has at most ${FILTER_MAX_NODES} nodes`,
    );
  }
  if (!isPlainObject(node)) {
    fail("invalidNode", path, "A filter node must be an object");
  }
  const keys = Object.keys(node);
  const logical = keys.filter(
    (key) => key === "and" || key === "or" || key === "not",
  );
  if (logical.length > 1 || (logical.length === 1 && "field" in node)) {
    fail(
      "invalidNode",
      path,
      "A filter node is exactly one of and, or, not, or a condition",
    );
  }
  const [kind] = logical;
  if (kind === undefined) {
    if (!("field" in node)) {
      fail(
        "invalidNode",
        path,
        "A filter node is { and: [...] }, { or: [...] }, { not: {...} } or a condition { field, op, value }",
      );
    }
    return validateCondition(node, path);
  }
  const extra = keys.find((key) => key !== kind);
  if (extra !== undefined) {
    fail(
      "unknownKey",
      path,
      `Unexpected key "${extra}" next to "${kind}"`,
      extra,
    );
  }
  if (kind === "not") {
    return { not: validateNode(node.not, `${path}/not`, depth + 1, state) };
  }
  const children = node[kind];
  if (!Array.isArray(children)) {
    fail("invalidNode", path, `"${kind}" takes an array of filter nodes`, kind);
  }
  const validated = children.map((child, index) =>
    validateNode(child, `${path}/${kind}/${index}`, depth + 1, state),
  );
  return kind === "and" ? { and: validated } : { or: validated };
}

function validateCondition(
  node: Record<string, unknown>,
  path: string,
): FilterCondition {
  const { field, op } = node;
  if (typeof field !== "string" || !Object.hasOwn(FILTER_FIELDS, field)) {
    fail(
      "unknownField",
      path,
      `Unknown field ${JSON.stringify(field)}; fields are ${Object.keys(FILTER_FIELDS).join(", ")}`,
      "field",
    );
  }
  const spec: FieldSpec = FILTER_FIELDS[field as FilterField];
  if (
    typeof op !== "string" ||
    !(FILTER_OPERATORS as readonly string[]).includes(op)
  ) {
    fail(
      "unknownOperator",
      path,
      `Unknown operator ${JSON.stringify(op)}; operators are ${FILTER_OPERATORS.join(", ")}`,
      "op",
    );
  }
  if (!spec.ops.includes(op as FilterOperator)) {
    fail(
      "operatorNotAllowed",
      path,
      `Operator "${op}" is not allowed for field "${field}"; it takes ${spec.ops.join(", ")}`,
      "op",
    );
  }
  for (const key of Object.keys(node)) {
    if (key === "field" || key === "op" || key === "value") continue;
    if (key === "includeChildren" && spec.includeChildren) continue;
    fail(
      "unknownKey",
      path,
      `Unexpected key "${key}" in a "${field}" condition`,
      key,
    );
  }
  const condition: FilterCondition = {
    field: field as FilterField,
    op: op as FilterOperator,
  };
  const value = validateOperand(
    spec,
    field,
    op as FilterOperator,
    node.value,
    path,
  );
  if (value !== undefined) condition.value = value;
  if (node.includeChildren !== undefined) {
    if (typeof node.includeChildren !== "boolean") {
      fail(
        "invalidValue",
        path,
        "includeChildren is a boolean",
        "includeChildren",
      );
    }
    condition.includeChildren = node.includeChildren;
  }
  return condition;
}

function validateOperand(
  spec: FieldSpec,
  field: string,
  op: FilterOperator,
  value: unknown,
  path: string,
): FilterValue | undefined {
  const invalid = (message: string): never =>
    fail("invalidValue", path, `${field} ${op}: ${message}`, "value");
  if (op === "empty" || op === "notEmpty") {
    if (value !== undefined && value !== null) invalid("takes no value");
    return undefined;
  }
  if (value === undefined) invalid("a value is required");
  if (op === "in" || op === "nin") {
    if (
      !Array.isArray(value) ||
      value.length < 1 ||
      value.length > FILTER_MAX_LIST
    ) {
      invalid(`takes a list of 1 to ${FILTER_MAX_LIST} values`);
    }
    return (value as unknown[]).map((item, index) =>
      validateScalar(spec, item, (message) =>
        invalid(`item ${index}: ${message}`),
      ),
    );
  }
  if (op === "between") {
    if (!Array.isArray(value) || value.length !== 2) {
      invalid("takes a list of exactly two bounds, [from, to], both inclusive");
    }
    return (value as unknown[]).map((item, index) =>
      validateScalar(spec, item, (message) =>
        invalid(`bound ${index}: ${message}`),
      ),
    );
  }
  if (Array.isArray(value)) invalid("takes a single value, not a list");
  return validateScalar(spec, value, invalid);
}

function validateScalar(
  spec: FieldSpec,
  value: unknown,
  invalid: (message: string) => never,
): FilterScalar {
  switch (spec.kind) {
    case "user":
      if (value === "me") return value;
      return validateId(value, invalid, 'an id or "me"');
    case "id":
      return validateId(value, invalid, "an id");
    case "enum":
      if (typeof value === "string" && spec.values?.includes(value)) {
        return value;
      }
      return invalid(`expected one of ${spec.values?.join(", ")}`);
    case "bool":
      if (typeof value === "boolean") return value;
      return invalid("expected true or false");
    case "int":
      if (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= (spec.min ?? Number.MIN_SAFE_INTEGER) &&
        value <= (spec.max ?? Number.MAX_SAFE_INTEGER)
      ) {
        return value;
      }
      return invalid(`expected an integer from ${spec.min} to ${spec.max}`);
    case "date":
      if (typeof value === "string" && parseDateValue(value)) return value;
      return invalid(
        "expected a relative date (today, tomorrow+2d, endOfWeek...), a calendar date (YYYY-MM-DD) or an ISO 8601 instant with an offset",
      );
    case "string":
      if (
        typeof value === "string" &&
        value.length >= 1 &&
        value.length <= FILTER_STRING_MAX_LENGTH
      ) {
        return value;
      }
      return invalid(
        `expected a string of 1 to ${FILTER_STRING_MAX_LENGTH} characters`,
      );
    case "text":
      if (
        typeof value === "string" &&
        value.trim().length >= 1 &&
        value.length <= FILTER_TEXT_MAX_LENGTH
      ) {
        return value;
      }
      return invalid(
        `expected a search text of 1 to ${FILTER_TEXT_MAX_LENGTH} characters`,
      );
  }
}

// NOTE: Ids travel as strings, like everywhere else in the API; a JSON number is taken too and
// normalized, since writing a filter by hand is exactly where `3` instead of `"3"` happens. The
// range is `parseId`'s, so a value no row can have is a 422 here instead of a 500 in PostgreSQL.
function validateId(
  value: unknown,
  invalid: (message: string) => never,
  expected: string,
): string {
  const raw =
    typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : value;
  if (typeof raw === "string" && parseId(raw) !== null) return raw;
  return invalid(`expected ${expected}`);
}

// NOTE: Returns a copy of the filter with every date operand turned into the `Date` it denotes in
// `ctx`, and `resolved`: each relative expression or calendar date, as the caller wrote it, mapped
// to the instant it became, in ISO with the offset of `ctx.timeZone` (the API returns it as
// `meta.resolved`). An instant written with its own offset needs no resolving and is not listed.
export function resolveFilterDates(
  filter: FilterNode,
  ctx: RelativeDateContext,
): { filter: ResolvedFilterNode; resolved: Record<string, string> } {
  const resolved: Record<string, string> = {};
  const resolveDate = (raw: FilterScalar): Date => {
    const value = resolveDateValue(String(raw), ctx);
    if (!value) throw new Error(`Unvalidated date operand: ${String(raw)}`);
    if (value.kind !== "instant") resolved[String(raw)] = value.iso;
    return value.date;
  };
  const walk = (node: FilterNode): ResolvedFilterNode => {
    if ("and" in node) return { and: node.and.map(walk) };
    if ("or" in node) return { or: node.or.map(walk) };
    if ("not" in node) return { not: walk(node.not) };
    if (FILTER_FIELDS[node.field].kind !== "date" || node.value === undefined) {
      return { ...node };
    }
    const value = Array.isArray(node.value)
      ? node.value.map(resolveDate)
      : resolveDate(node.value);
    return { ...node, value };
  };
  return { filter: walk(filter), resolved };
}

// NOTE: The OpenAPI component the routes' `filter` refers to. Route bodies accept any JSON there
// and leave the checking to `validateFilter`, because TypeBox reports a failing union at the union
// itself, never at the node inside it that is wrong; this schema is what the document shows.
export const FILTER_NODE_REF = "#/components/schemas/FilterNode";

const IdSchema = Type.Union([
  Type.String({ pattern: ID_PATTERN }),
  Type.Integer({ minimum: 1 }),
]);
const DateSchema = Type.String({
  description: docText(
    "openapi.filters.aRelativeDateNowToday",
    "A relative date (`now`, `today`/`hoje`, `tomorrow`/`amanh\u00e3`, `yesterday`/`ontem`, `startOfWeek`, `endOfWeek`, `startOfMonth`, `endOfMonth`, optionally followed by `+N` or `-N` and `d`, `w` or `m`), a calendar date `YYYY-MM-DD` (the start of that day in the caller's time zone), or an ISO 8601 instant with an offset.",
  ),
});

function scalarSchema(spec: FieldSpec): TSchema {
  switch (spec.kind) {
    case "id":
      return IdSchema;
    case "user":
      return Type.Union([Type.Literal("me"), IdSchema]);
    case "enum":
      return literalUnion(spec.values ?? []);
    case "bool":
      return Type.Boolean();
    case "int":
      return Type.Integer({ minimum: spec.min, maximum: spec.max });
    case "date":
      return DateSchema;
    case "string":
      return Type.String({ minLength: 1, maxLength: FILTER_STRING_MAX_LENGTH });
    case "text":
      return Type.String({ minLength: 1, maxLength: FILTER_TEXT_MAX_LENGTH });
  }
}

function valueSchema(spec: FieldSpec): TSchema {
  const scalar = scalarSchema(spec);
  const options: TSchema[] = [];
  if (
    spec.ops.some(
      (op) =>
        op !== "in" &&
        op !== "nin" &&
        op !== "between" &&
        op !== "empty" &&
        op !== "notEmpty",
    )
  ) {
    options.push(scalar);
  }
  if (spec.ops.includes("in")) {
    options.push(
      Type.Array(scalar, { minItems: 1, maxItems: FILTER_MAX_LIST }),
    );
  } else if (spec.ops.includes("between")) {
    options.push(Type.Array(scalar, { minItems: 2, maxItems: 2 }));
  }
  if (spec.ops.includes("empty")) options.push(Type.Null());
  return options.length === 1 ? (options[0] as TSchema) : Type.Union(options);
}

const Self = Type.Ref(FILTER_NODE_REF);

export const FilterNodeSchema = Type.Union(
  [
    Type.Object(
      { and: Type.Array(Self) },
      {
        additionalProperties: false,
        description: docText(
          "openapi.filters.everyChildMatches",
          "Every child matches.",
        ),
      },
    ),
    Type.Object(
      { or: Type.Array(Self) },
      {
        additionalProperties: false,
        description: docText(
          "openapi.filters.atLeastOneChildMatches",
          "At least one child matches.",
        ),
      },
    ),
    Type.Object(
      { not: Self },
      {
        additionalProperties: false,
        description: docText(
          "openapi.filters.theChildDoesNotMatch",
          "The child does not match.",
        ),
      },
    ),
    ...Object.entries(FILTER_FIELDS).map(([field, spec]: [string, FieldSpec]) =>
      Type.Object(
        {
          field: Type.Literal(field),
          op: literalUnion(spec.ops),
          value: Type.Optional(valueSchema(spec)),
          ...(spec.includeChildren
            ? { includeChildren: Type.Optional(Type.Boolean()) }
            : {}),
        },
        { additionalProperties: false, description: spec.description },
      ),
    ),
  ],
  {
    description: docText(
      "openapi.filters.aTaskFilterAndOr",
      "A task filter: `{ and: [...] }`, `{ or: [...] }`, `{ not: node }` or a condition `{ field, op, value }`. At most {{maxDepth}} levels deep and {{maxNodes}} nodes. `between` is inclusive at both ends.",
      { maxDepth: FILTER_MAX_DEPTH, maxNodes: FILTER_MAX_NODES },
    ),
  },
);

// NOTE: The orders a search can ask for. Every one of them puts the tasks without a value LAST in
// both directions, and the id breaks ties, so a page boundary never shuffles. `sortOrder` (the
// manual order of each project) is the default. `relevance` (fazer-ai/projects#582) is a whole
// order of its own, best match first: it stands alone, ascending, and only a search with a `text`
// condition takes it (the default there).
export const SORT_FIELDS = [
  "dueAt",
  "startAt",
  "priority",
  "createdAt",
  "updatedAt",
  "title",
  "sortOrder",
  "relevance",
] as const;
export type SortField = (typeof SORT_FIELDS)[number];
export type SortDirection = "asc" | "desc";
export interface SortSpec {
  field: SortField;
  dir: SortDirection;
}

export type SortValidation =
  | { ok: true; sort: SortSpec[] }
  | { ok: false; error: FilterError };

function sortError(path: string, message: string): SortValidation {
  return { ok: false, error: { code: "invalidSort", path, message } };
}

const SORT_HELP = `sort fields are ${SORT_FIELDS.join(", ")}, each at most once`;

// NOTE: The body form, `[{ field, dir }]` with `dir` defaulting to `asc`. Paths are relative to the
// list, like `validateFilter`'s are to the filter.
export function validateSort(input: unknown): SortValidation {
  if (!Array.isArray(input) || input.length > SORT_FIELDS.length) {
    return sortError("", `A sort is a list of { field, dir }; ${SORT_HELP}`);
  }
  const sort: SortSpec[] = [];
  for (const [index, item] of input.entries()) {
    if (!isPlainObject(item)) {
      return sortError(`/${index}`, "A sort item is { field, dir }");
    }
    const extra = Object.keys(item).find(
      (key) => key !== "field" && key !== "dir",
    );
    if (extra !== undefined) {
      return sortError(
        `/${index}/${extra}`,
        `Unexpected key "${extra}" in a sort item`,
      );
    }
    const { field, dir = "asc" } = item;
    if (
      typeof field !== "string" ||
      !(SORT_FIELDS as readonly string[]).includes(field) ||
      sort.some((spec) => spec.field === field)
    ) {
      return sortError(
        `/${index}/field`,
        `Cannot sort by ${JSON.stringify(field)}: ${SORT_HELP}`,
      );
    }
    if (dir !== "asc" && dir !== "desc") {
      return sortError(`/${index}/dir`, 'dir is "asc" or "desc"');
    }
    if (field === "relevance" && (input.length > 1 || dir !== "asc")) {
      return sortError(
        `/${index}`,
        'relevance is a whole order, best match first: it is the only sort item, with dir "asc"',
      );
    }
    sort.push({ field: field as SortField, dir });
  }
  return { ok: true, sort };
}

// NOTE: The query-string form of `GET /tasks`: `dueAt,-priority` (a leading `-` is descending),
// with `field:asc`/`field:desc` also taken, or the body's JSON list as is. A path points at the
// item by its position in the comma list.
export function parseSortParam(raw: string): SortValidation {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      return validateSort(JSON.parse(trimmed));
    } catch {
      return sortError("", "The sort is not valid JSON");
    }
  }
  const items = trimmed === "" ? [] : trimmed.split(",");
  const specs: Array<{ field: string; dir: string }> = [];
  for (const [index, item] of items.entries()) {
    const match = /^([+-]?)([A-Za-z]+)(?::(asc|desc))?$/.exec(item.trim());
    if (!match || (match[1] && match[3])) {
      return sortError(
        `/${index}`,
        `Cannot read sort item ${JSON.stringify(item)}: ${SORT_HELP}`,
      );
    }
    specs.push({
      field: match[2] as string,
      dir: match[1] === "-" ? "desc" : (match[3] ?? "asc"),
    });
  }
  const result = validateSort(specs);
  if (result.ok) return result;
  return sortError(
    result.error.path.replace(/^(\/\d+).*$/, "$1"),
    result.error.message,
  );
}

export const TASK_SORT_REF = "#/components/schemas/TaskSort";

export const TaskSortSchema = Type.Array(
  Type.Object(
    {
      field: literalUnion(SORT_FIELDS),
      dir: Type.Optional(
        Type.Union([Type.Literal("asc"), Type.Literal("desc")], {
          default: "asc",
        }),
      ),
    },
    { additionalProperties: false },
  ),
  {
    maxItems: SORT_FIELDS.length,
    description: docText(
      "openapi.filters.theOrderOfTheResults",
      "The order of the results, most significant first. Tasks without a value for a field come last in both directions; the id breaks ties. Default: `sortOrder`, the manual order, or `relevance` when the filter has a `text` condition. `relevance` is a whole order of its own and stands alone (ascending, best match first): a task whose id is the text, then titles that start with the text (accents and case ignored), then the full text rank (title above description), open before closed, most recently updated first. Only a search with a `text` condition takes it.",
    ),
  },
);
