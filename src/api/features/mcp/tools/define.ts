import type { Static, TObject } from "@sinclair/typebox";
import type { ProjectChange } from "@/api/features/tasks/projects/projects.service";
import type { TaskChange } from "@/api/features/tasks/tasks/tasks.service";
import type { Principal, Scope } from "@/api/lib/auth";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: What a tool IS, apart from which tools exist (`mcp.tools.ts`) and how a call is run
// (`mcp.server.ts`). A domain adds its tools by writing definitions against this file and listing
// them in the registry; neither the transport nor the runner changes.

// NOTE: The machine-readable half of a refusal. A model reads `message`; a skill branches on `code`,
// so these are a contract and are only ever added to.
export type McpErrorCode =
  | "unknown_tool"
  | "invalid_arguments"
  | "forbidden"
  | "confirmation_required"
  | "not_found"
  | "conflict"
  | "unprocessable"
  | "unavailable"
  // NOTE: a Free stub reached a branch only the Pro edition has (docs/editions.md, section 6).
  | "pro_edition"
  // NOTE: the organization's files fill its storage quota (fazer-ai/projects#694); the result also
  // carries `usedBytes` and `allowedBytes`, as the REST 413 does.
  | "storage_quota"
  // NOTE: the request budget of the calling agent's person is spent (fazer-ai/projects#804); the result also carries
  // `retryAfterSeconds`, `limitPerMinute` and `hint`, as the REST 429 does.
  | "request_budget_exceeded"
  // NOTE: fazer-ai/projects#949: the import's undo is past its 2 days, as the REST 409 `undo_expired`.
  | "undo_expired"
  | "internal";

// NOTE: A refusal the caller can act on (a 404, a 403, a 422 in REST terms). Thrown by a handler,
// it comes back as a result with `isError: true`, never as a protocol exception, so the model can
// read it and correct itself.
export class McpToolError extends Error {
  constructor(
    readonly code: McpErrorCode,
    message: string,
    // NOTE: fazer-ai/projects#1653. The rule by name, as a domain's refusal carries it (docs/api.md).
    readonly reason?: string,
  ) {
    super(message);
    this.name = "McpToolError";
  }
}

// NOTE: The longest id or name list a tool takes, the same cap the REST bodies put on theirs.
export const MCP_TOOL_MAX_LIST = 200;

// NOTE: A domain's reading of its own errors, `{ status, error }` exactly as its REST routes answer
// them, so a refusal says the same thing through both transports. The runner turns the status into
// a `code`. The registry (`mcp.tools.ts`) lists one per domain.
// NOTE: `extra` goes into the refusal beside `code` and `message`, as REST puts it beside `error`
// (a `told_today` nudge's `nudgeAvailableAt`).
export type McpRefusal = (error: unknown) => {
  status: number;
  error: string;
  extra?: Record<string, unknown>;
} | null;

export interface McpToolContext<P = undefined, G = undefined> {
  principal: Principal;
  // NOTE: Set for every write: the transaction the idempotency ledger commits in. A write handler
  // passes it to every service it calls, so the mutation, its activity and the recorded response
  // commit together; reaching for the singleton instead would wait on a connection this
  // transaction may be holding.
  client?: TransactionClient;
  // NOTE: Where a write's services put what the realtime topic must hear. The runner publishes it
  // only after the ledger's transaction commits, and never for a replay, exactly as the REST
  // wrapper (`taskWrite`) does.
  changes: TaskChange[];
  // NOTE: The same for the project writes' `projects.changed` (fazer-ai/projects#59).
  projectChanges: ProjectChange[];
  // NOTE: Any other announcement a write owes once it commits (a workflow's statuses replaced:
  // `statuses.changed`), run by the runner on the same terms as the two lists above.
  afterCommit: Array<() => void>;
  // NOTE: What `prepare` returned for this call.
  prepared: P;
  // NOTE: What `stage` returned for this call (undefined for a tool without one).
  staged: G;
}

export interface McpToolDefinition<
  S extends TObject,
  P = undefined,
  G = undefined,
> {
  name: string;
  // NOTE: Written for a model: what it does, what it returns, what to call first. English, like
  // every other string a model reads here.
  description: string;
  // NOTE: `write` runs inside `withRequestIdempotency` and publishes an `idempotencyKey` argument.
  mode: "read" | "write";
  // NOTE: A function when the answer depends on the arguments: naming someone else's keys needs
  // `admin`, one's own does not. Checked before the handler runs, so a refusal writes nothing.
  // NOTE: A function may answer null for a tool whose access is the resource's own, decided by its
  // service (the exports, fazer-ai/projects#677); a fixed scope is always checked here.
  scope: Scope | ((args: Static<S>) => Scope | null);
  // NOTE: fazer-ai/projects#887. A tool of the instance operator: listed and run only when the
  // agent's owner is the instance operator (`users.role = ADMIN`) and the credential, an API key or an
  // OAuth grant, was given these tools on purpose, on top of `scope` (`reachesOperatorTools`).
  operatorOnly?: true;
  // NOTE: fazer-ai/projects#887. A write of the instance, not of the credential's organization: its
  // handler and the idempotency ledger share one transaction of the system client
  // (`withRequestIdempotency`'s `instanceWide`), so the write commits with its replayable answer.
  instanceWide?: true;
  // NOTE: fazer-ai/projects#654. A tool of a feature the deployment switches off (BUG_REPORTS_ENABLED):
  // read on every call, so while it answers false the tool is neither in tools/list nor callable, the
  // same `unknown_tool` as a name that never existed.
  enabled?: () => boolean;
  // NOTE: For the writes a person should approve first (archive, merge, delete, purge): the call is
  // refused unless it carries `confirm: true`, which is published as an argument whose description
  // ends with `undo`, what undoes this tool or that nothing does (#466). Not every one is final.
  requiresConfirm?: { undo: string };
  // NOTE: fazer-ai/projects#654, Codex r1 on #1015. A write whose own `confirm` input is a preview
  // switch (a bug report or a reply is shown before it is sent): the runner hands `confirm` to the
  // handler, and a call without `confirm: true` runs as a read, outside the idempotency ledger, so
  // a preview is never recorded and never reserves the key the stored call will use.
  previewSwitch?: true;
  // NOTE: fazer-ai/projects#654 (Codex r3 on #1015). The tool reaches past this app (sends an email,
  // calls a webhook, reads or writes an issue tracker): published as `openWorldHint: true`.
  openWorld?: true;
  // NOTE: fazer-ai/projects#1033 (Codex r7 on #1037). A tool registered as a `read` for the runner
  // (no idempotency ledger) that still writes: published with `readOnlyHint: false`, so a client
  // never auto-approves it as a read.
  writesAsRead?: true;
  // NOTE: fazer-ai/projects#1121. Arguments it does not know are accepted and dropped instead of
  // refused, for a tool a client's hook calls: a hook a newer plugin installs keeps working against
  // a server rolled back to a version that lacks one of its fields.
  acceptsUnknownArguments?: true;
  // NOTE: The tool's own arguments, built with TypeBox's own `Type`, never Elysia's `t`: Elysia
  // widens `t.Integer`/`t.Number` to "a number or a numeric string" (measured: `t.Integer()` is
  // `anyOf [string format integer, integer]` with `default: 0`), which is right for a query string
  // and wrong here, where the arguments are already JSON and the schema is published to the model
  // as is. `idempotencyKey` and `confirm` are added by the runner and never reach the handler, except a
  // `previewSwitch` tool's own `confirm`.
  input: S;
  // NOTE: A write's first phase, the REST routes' `prepare`: it runs on EVERY call, a replay
  // included, OUTSIDE the ledger's transaction, and is where ids are parsed and authorized for the
  // key asking NOW (a replay must not be authorized by whoever recorded it) and where `before` is
  // read. What it returns reaches `handler` and `present` as `context.prepared`.
  prepare?: (args: Static<S>, context: { principal: Principal }) => Promise<P>;
  // NOTE: The work. For a write it runs only on a fresh execution, inside the ledger's transaction,
  // and what it returns is what the ledger records and a replay answers. Returns a JSON object
  // (bigint and Date are serialized on the way out); a write returns `before` and `after`, or
  // `created`.
  // NOTE: A write's network phase, for work that must not run inside the ledger's transaction nor
  // twice: bucket I/O (fazer-ai/projects#210). It runs only on a fresh execution, after the key is
  // reserved and before the transaction opens, and what it returns reaches `handler` as
  // `context.staged`. A replay never runs it.
  stage?: (
    args: Static<S>,
    context: { principal: Principal; prepared: P },
  ) => Promise<G>;
  handler: (args: Static<S>, context: McpToolContext<P, G>) => Promise<object>;
  // NOTE: A write's last phase, the REST routes' `reauthorize`: on a success, fresh or replayed,
  // it may rebuild what the caller receives from what was recorded, for a payload with fields that
  // depend on who reads it (a project's `path` names the ancestors the reader can see).
  present?: (
    recorded: Record<string, unknown>,
    context: { principal: Principal; prepared: P },
  ) => Promise<object>;
}

export type McpTool = McpToolDefinition<TObject, unknown, unknown>;

// NOTE: The ledger's transaction, for a service that takes one as a required argument. A write
// handler always has it; its absence is a tool registered as `read` that writes, a programming
// error rather than something a caller can cause.
export function writeClient(context: {
  client?: TransactionClient;
}): TransactionClient {
  if (!context.client) {
    throw new Error("a write tool ran outside the idempotency ledger");
  }
  return context.client;
}

// NOTE: Keeps each definition checked against its own schema while the registry holds them as one
// list; the erasure is safe because the runner validates the arguments against `input` first.
export function defineTool<S extends TObject, P = undefined, G = undefined>(
  tool: McpToolDefinition<S, P, G>,
): McpTool {
  return tool as unknown as McpTool;
}
