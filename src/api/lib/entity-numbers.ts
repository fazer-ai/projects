import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { MAX_BIGINT_ID, parseId } from "@/shared/ids";

// NOTE: docs/organizations.md, section 4.2 (slice S4b). On the wire the id of a task or a project is
// its number in the organization (`tasks.number`, `projects.number`); the global id never leaves
// the server. This file is the conversion, in both directions, for the sites that have only an id
// or only a number: a serializer that has the row selects `number` beside `id` instead.
//
// Every other entity (comments, labels, statuses, workflows, attachments, notifications, activities,
// saved views, keys) keeps its global id on the wire.

export type NumberedKind = "task" | "project";

// NOTE: what a number that names nothing in the caller's organization becomes: an id no row has
// (rows are signed bigints, and the sequence never gets near the ceiling), so the route answers
// exactly what it answers for an id that exists nowhere today, a 404 or the rule it names. A number
// of another organization is that same number, unknown here.
export const NO_SUCH_ID = MAX_BIGINT_ID;

type Client = TransactionClient;

// NOTE: number to id, in the caller's organization. `null` when the value is not a number at all
// (the caller's own invalid-id answer); `NO_SUCH_ID` when it is one nobody in the organization has.
// A deleted task keeps its number (soft delete), so the trash and the restore find it.
export async function idOfNumber(
  kind: NumberedKind,
  orgId: bigint,
  raw: string | bigint,
  client: Client = prisma,
): Promise<bigint | null> {
  const number = typeof raw === "bigint" ? raw : parseId(raw);
  if (number === null) return null;
  const [resolved] = await idsOfNumbers(kind, orgId, [number], client);
  return resolved ?? NO_SUCH_ID;
}

// NOTE: the same for a list, in its order; each entry the id or `NO_SUCH_ID`.
export async function idsOfNumbers(
  kind: NumberedKind,
  orgId: bigint,
  numbers: readonly bigint[],
  client: Client = prisma,
): Promise<bigint[]> {
  if (numbers.length === 0) return [];
  const unique = [...new Set(numbers)];
  const rows =
    kind === "task"
      ? await client.$queryRaw<Array<{ id: bigint; number: bigint }>>`
          SELECT id, number FROM tasks WHERE org_id = ${orgId} AND number = ANY(${unique}::bigint[])`
      : await client.$queryRaw<Array<{ id: bigint; number: bigint }>>`
          SELECT id, number FROM projects WHERE org_id = ${orgId} AND number = ANY(${unique}::bigint[])`;
  const byNumber = new Map(rows.map((row) => [row.number, row.id]));
  return numbers.map((number) => byNumber.get(number) ?? NO_SUCH_ID);
}

// NOTE: id to number, for the sites that have only the id (a foreign key, a polymorphic
// `entity_id`, an id inside an activity's JSON). Ids are global, so no organization is needed. An id
// whose row is gone (a purged task, a deleted project) is absent from the map: the caller decides
// what that reads as.
export async function numbersOfIds(
  kind: NumberedKind,
  ids: Iterable<bigint>,
  client: Client = prisma,
): Promise<Map<bigint, bigint>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows =
    kind === "task"
      ? await client.$queryRaw<Array<{ id: bigint; number: bigint }>>`
          SELECT id, number FROM tasks WHERE id = ANY(${unique}::bigint[])`
      : await client.$queryRaw<Array<{ id: bigint; number: bigint }>>`
          SELECT id, number FROM projects WHERE id = ANY(${unique}::bigint[])`;
  return new Map(rows.map((row) => [row.id, row.number]));
}

// NOTE: a lookup built once for a page of answers: register every id first, resolve once (one query
// per kind), then read. `wire` answers the string the wire carries, or null for an id whose row is
// gone.
export class NumberLookup {
  private readonly wanted: Record<NumberedKind, Set<bigint>> = {
    task: new Set(),
    project: new Set(),
  };
  private resolved: Record<NumberedKind, Map<bigint, bigint>> = {
    task: new Map(),
    project: new Map(),
  };

  want(kind: NumberedKind, id: bigint | string | null | undefined): this {
    const value = toBigint(id);
    if (value !== null) this.wanted[kind].add(value);
    return this;
  }

  async resolve(client: Client = prisma): Promise<this> {
    // NOTE: one after the other: `client` may be a transaction, one connection.
    const task = await numbersOfIds("task", this.wanted.task, client);
    const project = await numbersOfIds("project", this.wanted.project, client);
    this.resolved = { task, project };
    return this;
  }

  wire(
    kind: NumberedKind,
    id: bigint | string | null | undefined,
  ): string | null {
    const value = toBigint(id);
    if (value === null) return null;
    return this.resolved[kind].get(value)?.toString() ?? null;
  }
}

function toBigint(value: bigint | string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  return parseId(value);
}

// NOTE: a task for a purge, which may be one that a first try already purged: its number is then on
// the purge's own activity (`entity_number`), not on a row, and the replay of that first try's
// answer authorizes through the activity (`authorizeTrashedTask`), as it did by id. A purge the
// release before S4a recorded has no number; it can only be organization 1's, whose number is the
// id. Only the purge
// asks, so no other route pays for the activity scan; a number with neither is `NO_SUCH_ID`.
export async function idOfTrashedTask(
  orgId: bigint,
  raw: string,
  client: Client = prisma,
): Promise<bigint | null> {
  const id = await idOfNumber("task", orgId, raw, client);
  if (id === null || id !== NO_SUCH_ID) return id;
  const [purged] = await client.$queryRaw<Array<{ id: bigint }>>`
    SELECT entity_id AS id FROM activities
    WHERE org_id = ${orgId} AND entity_type = 'TASK' AND action = 'task.purged'
      AND (
        entity_number = ${parseId(raw)}
        OR (${orgId} = 1 AND entity_number IS NULL AND entity_id = ${parseId(raw)})
      )
    ORDER BY id DESC LIMIT 1`;
  return purged?.id ?? NO_SUCH_ID;
}
