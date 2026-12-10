import { api } from "@/client/lib/api";
import { type Status, unwrap } from "@/client/lib/tasks";

// NOTE: The statuses belong to workflows and every project uses one (docs/data-model.md). The client
// reads every workflow's statuses in one list (`GET /statuses?all=true`), the default workflow's
// first, and a task's statuses are those of its status's workflow.

export function defaultWorkflowOf(
  statuses: readonly Status[],
): string | undefined {
  return statuses[0]?.workflowId;
}

export function statusesOfWorkflow(
  statuses: readonly Status[],
  workflowId: string | undefined,
): Status[] {
  return statuses.filter((status) => status.workflowId === workflowId);
}

// NOTE: What two statuses of different workflows have to share to be one column of a board that
// spans workflows: the category and the name, trimmed and ignoring case. The same reading the
// server's move uses to pick a status in another workflow (`statusInWorkflow`).
export function statusKey(status: Pick<Status, "name" | "category">): string {
  return `${status.category}:${status.name.trim().toLowerCase()}`;
}

export interface StatusColumn {
  // NOTE: the first status of the column, by the order the workflows were given in: its id is the
  // column's, and its name and color are what the column shows.
  status: Status;
  // NOTE: one status per workflow that has it, the column's own included.
  members: Status[];
}

// NOTE: The columns of a board grouped by status, over the workflows given, in order: the first
// workflow's statuses in their order, then each status of the next ones that no earlier workflow
// has, after the column it follows in its own workflow. With one workflow, its statuses as they are.
// Statuses merge only ACROSS workflows: two of one workflow alike keep a column each, the second
// joined by the next workflow's second one like them.
export function statusColumns(
  statuses: readonly Status[],
  workflowIds: readonly string[],
): StatusColumn[] {
  const columns: StatusColumn[] = [];
  const byKey = new Map<string, StatusColumn[]>();
  for (const workflowId of workflowIds) {
    let after = -1;
    for (const status of statusesOfWorkflow(statuses, workflowId).sort(
      (a, b) => a.sortOrder - b.sortOrder,
    )) {
      const key = statusKey(status);
      const alike = byKey.get(key) ?? [];
      const known = alike.find(
        (column) => !column.members.some((m) => m.workflowId === workflowId),
      );
      if (known) {
        known.members.push(status);
        after = columns.indexOf(known);
        continue;
      }
      const column = { status, members: [status] };
      columns.splice(after + 1, 0, column);
      byKey.set(key, [...alike, column]);
      after += 1;
    }
  }
  return columns;
}

// NOTE: The status of `workflowId` a column stands for, undefined when that workflow has none like
// it: a task dropped there cannot take it.
export function columnStatusFor(
  members: readonly Status[] | undefined,
  workflowId: string,
): Status | undefined {
  return members?.find((status) => status.workflowId === workflowId);
}

type Ok<T> = Exclude<NonNullable<T>, { error: string }>;

export type Workflow = Ok<
  Awaited<ReturnType<typeof api.api.v1.workflows.get>>["data"]
>["data"][number];

export type WorkflowRemap = Ok<
  Awaited<
    ReturnType<ReturnType<typeof api.api.v1.projects>["workflow"]["put"]>
  >["data"]
>;

export interface StatusDraft {
  id?: string;
  name: string;
  category: Status["category"];
  color: string | null;
  isDefault: boolean;
  // NOTE: the status's id in another system: sent back as it was, or saving the list clears it.
  externalId?: string | null;
}

const idempotent = (key: string) => ({ headers: { "idempotency-key": key } });

export async function fetchWorkflows(): Promise<Workflow[]> {
  return unwrap(await api.api.v1.workflows.get()).data;
}

export async function createWorkflow(
  body: { name: string; copyFromId?: string },
  key: string,
): Promise<Workflow> {
  return unwrap(await api.api.v1.workflows.post(body, idempotent(key)));
}

export async function renameWorkflow(
  id: string,
  name: string,
  key: string,
): Promise<Workflow> {
  return unwrap(
    await api.api.v1.workflows({ id }).patch({ name }, idempotent(key)),
  );
}

export async function replaceWorkflowStatuses(
  id: string,
  statuses: readonly StatusDraft[],
  key: string,
): Promise<Workflow> {
  return unwrap(
    await api.api.v1.workflows({ id }).statuses.put(
      statuses.map(({ id: statusId, ...rest }) =>
        statusId === undefined ? rest : { id: statusId, ...rest },
      ),
      idempotent(key),
    ),
  );
}

export async function deleteWorkflow(id: string, key: string): Promise<void> {
  unwrap(await api.api.v1.workflows({ id }).delete(undefined, idempotent(key)));
}

export async function setProjectWorkflow(
  projectId: string,
  workflowId: string,
  dryRun: boolean,
  key: string,
): Promise<WorkflowRemap> {
  return unwrap(
    await api.api.v1
      .projects({ id: projectId })
      .workflow.put({ workflowId, dryRun }, idempotent(key)),
  );
}
