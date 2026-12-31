import { type TSchema, Type } from "@sinclair/typebox";
import { findUserIdsByHandles } from "@/api/features/core/principals/principals.service";
import {
  MCP_TOOL_MAX_LIST,
  McpToolError,
} from "@/api/features/mcp/tools/define";
import { REFUSAL_CODES } from "@/api/features/tasks/tasks/refusal-codes";
import { idOfNumber, idsOfNumbers, NO_SUCH_ID } from "@/api/lib/entity-numbers";
import { translate } from "@/api/lib/i18n";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { normalizeHandle } from "@/shared/handles";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { LABEL_TITLE_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: The argument shapes the tools share, and the lookups that turn what a model naturally says
// (`#123`, `@lucas`, a label's title) into what the services take (ids). Everything here is
// published to the model as JSON Schema, so each shape says in its schema what it accepts.

// NOTE: The exact same shape REST accepts (`ID_PATTERN`, up to 40 digits), with an optional leading
// `#`. A schema tighter than this (19 digits, matching a signed bigint's width) used to refuse a
// 20-digit id at validation with `invalid_arguments`, while the SAME id sent to REST is shape-valid
// and answers `404`: two transports asked the identical question and disagreed on which kind of
// mistake it was. The RANGE check (is this bigger than any row could ever be) stays where it always
// was, in `parseId`, so an out-of-range id still ends up `not_found` here too, never a schema refusal.
const ID_TEXT = `^#?${ID_PATTERN.slice(1)}`;

// NOTE: An id as a string (`"123"`, or `"#123"`, the way a task is written everywhere a person reads
// it) or as a JSON number, which is what a model sends when it copies an id it saw. The string is
// the exact form: past 2^53 a JSON number has already lost digits by the time it arrives.
export const IdArg = (description: string) =>
  Type.Union(
    [
      Type.String({ pattern: ID_TEXT }),
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ],
    { description },
  );

export const IdListArg = (
  description: string,
  maxItems: number = MCP_TOOL_MAX_LIST,
) =>
  Type.Array(
    Type.Union([
      Type.String({ pattern: ID_TEXT }),
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ]),
    { maxItems, description },
  );

export const HandleListArg = (description: string) =>
  Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
    maxItems: MCP_TOOL_MAX_LIST,
    description,
  });

export const TitleListArg = (description: string) =>
  Type.Array(Type.String({ minLength: 1, maxLength: LABEL_TITLE_MAX_LENGTH }), {
    maxItems: MCP_TOOL_MAX_LIST,
    description,
  });

export const Nullable = <T extends TSchema>(schema: T, description: string) =>
  Type.Union([schema, Type.Null()], { description });

// NOTE: `null` for a value no row can have (past the signed-bigint ceiling), which every caller turns
// into the refusal its REST twin gives for the same id.
export function toolId(value: string | number): bigint | null {
  return parseId(String(value).replace(/^#/, ""));
}

export function requireToolId(value: string | number, refuse: () => Error) {
  const id = toolId(value);
  if (id === null) throw refuse();
  return id;
}

// NOTE: a task or a project is named by its number in the caller's organization, its id on the
// wire (S4b, docs/organizations.md section 4.2): `123`, `"123"` or `"#123"`. A number nobody there
// has resolves to an id no row has, so the tool refuses it as it refuses an id that does not exist.
export async function requireTaskToolId(
  orgId: bigint,
  value: string | number,
  refuse: () => Error,
): Promise<bigint> {
  const id = await idOfNumber("task", orgId, requireToolId(value, refuse));
  return id ?? NO_SUCH_ID;
}

// NOTE: the same for a list, in its order and in one query (fazer-ai/projects#1356).
export async function requireTaskToolIds(
  orgId: bigint,
  values: ReadonlyArray<string | number>,
  refuse: () => Error,
): Promise<bigint[]> {
  const numbers = values.map((value) => requireToolId(value, refuse));
  return idsOfNumbers("task", orgId, numbers);
}

export async function requireProjectToolId(
  orgId: bigint,
  value: string | number,
  refuse: () => Error,
): Promise<bigint> {
  const id = await idOfNumber("project", orgId, requireToolId(value, refuse));
  return id ?? NO_SUCH_ID;
}

export function toolIds(
  values: ReadonlyArray<string | number> | undefined,
  refuse: () => Error,
): bigint[] | undefined {
  return values?.map((value) => requireToolId(value, refuse));
}

// NOTE: The union of a set given by id and the same set given by name, so a model can mix the two
// (`assigneeIds` it copied and `assigneeHandles` it was told). `undefined` when neither was given,
// which to a PATCH means "leave the set alone".
export function mergeIdSets(
  ...sets: Array<bigint[] | undefined>
): bigint[] | undefined {
  const given = sets.filter((set): set is bigint[] => set !== undefined);
  if (given.length === 0) return undefined;
  return [...new Set(given.flat())];
}

const bareHandle = (handle: string) =>
  normalizeHandle(handle.trim().replace(/^@/, ""));

const titleKey = (title: string) => title.trim().toLowerCase();

// NOTE: `@lucas` and `lucas` are the same person, whatever the case. A handle nobody has is refused
// by name, with the same sentence the task service uses for an unknown id. The tools resolve names
// inside the write's transaction, so a replay answers what was recorded even if a name changed since.
export async function idsOfHandles(
  handles: readonly string[] | undefined,
  client: TransactionClient = prisma,
): Promise<bigint[] | undefined> {
  if (handles === undefined) return undefined;
  const found = await findUserIdsByHandles(handles.map(bareHandle), client);
  const missing = handles.filter((handle) => !found.has(bareHandle(handle)));
  if (missing.length > 0) {
    throw new McpToolError(
      "unprocessable",
      `${translate(
        "errors.taskUnknownAssignee",
        "Every assignee must be an existing, active user",
      )}: ${missing.join(", ")}`,
      REFUSAL_CODES.task.unknown_assignee,
    );
  }
  return handles.map((handle) => found.get(bareHandle(handle)) as bigint);
}

// NOTE: One person by handle, for an argument that names exactly one (a review's approver): the id,
// or `null` for a handle nobody has, which the caller refuses in its own words. The same lookup and
// the same reading of a handle as `idsOfHandles`; whatever the lookup itself throws (a database
// that is not there) is the caller's to let through, never to read as "nobody has it".
export async function idOfHandle(
  handle: string,
  client: TransactionClient = prisma,
): Promise<bigint | null> {
  const found = await findUserIdsByHandles([bareHandle(handle)], client);
  return found.get(bareHandle(handle)) ?? null;
}

// NOTE: Labels by title, compared without case like the unique index on them. A title nobody has is
// refused, not created: a typo would otherwise leave a new label behind, and creating labels is a
// deliberate act (`POST /labels`).
export async function idsOfLabelTitles(
  titles: readonly string[] | undefined,
  orgId: bigint,
  client: TransactionClient = prisma,
): Promise<bigint[] | undefined> {
  if (titles === undefined) return undefined;
  const byTitle = new Map(
    (
      await client.label.findMany({
        where: { orgId },
        select: { id: true, title: true },
      })
    ).map((label) => [titleKey(label.title), label.id]),
  );
  const missing = titles.filter((title) => !byTitle.has(titleKey(title)));
  if (missing.length > 0) {
    throw new McpToolError(
      "unprocessable",
      `${translate(
        "errors.taskUnknownLabel",
        "Every label must be an existing label",
      )}: ${missing.map((title) => `"${title}"`).join(", ")}`,
      REFUSAL_CODES.task.unknown_label,
    );
  }
  return titles.map((title) => byTitle.get(titleKey(title)) as bigint);
}

// NOTE: Two spellings of one argument (`due` and `dueAt`): either is taken, both at once is refused
// rather than one silently winning.
export function oneOf<T>(
  names: [string, string],
  first: T | undefined,
  second: T | undefined,
): T | undefined {
  if (first !== undefined && second !== undefined) {
    throw new McpToolError(
      "invalid_arguments",
      `${translate(
        "errors.mcpAliasTwice",
        "Two spellings of the same argument were given; send one",
      )}: ${names[0]}, ${names[1]}`,
    );
  }
  // NOTE: Not `??`: `null` is a value here (it clears a date), not an absence.
  return first !== undefined ? first : second;
}
