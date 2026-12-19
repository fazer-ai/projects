import type { Scope } from "@/api/lib/auth";
import { parseId } from "@/shared/ids";

// NOTE: fazer-ai/projects#1033 (docs/agent-sessions.md). Reading what a client's hook says about one
// tool call: which tool it was and which tasks it named. Pure, so it is tested without a database.

// NOTE: what a tool of this server looks like to the linker: whether it writes, and how it names a
// task. Built from the registry by the tool (`tools/agent-sessions.ts`), so a tool added later is
// read the same way with no list to keep.
export interface LinkableTool {
  mode: "read" | "write";
  // NOTE: the scope a key needs to have run it: the touch records nothing for a key that could not
  // have made the call it reports (Codex r9 on #1037).
  scope: Scope;
  // NOTE: its arguments carry `taskId`, `taskIds` or both.
  taskId: boolean;
  taskIds: boolean;
  // NOTE: the task it names is in its answer, not its arguments (`task_create`'s `created.id`).
  createdTask: boolean;
}

export type ToolLookup = (bareName: string) => LinkableTool | null;

// NOTE: `mcp__projects__task_update`, `mcp__plugin_x_projects__task_update` or `task_update`: the
// tool's own name is what follows the last `__`, whatever the person named the server.
export function bareToolName(raw: string): string {
  const at = raw.lastIndexOf("__");
  return at === -1 ? raw : raw.slice(at + 2);
}

function asJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// NOTE: the payload a tool answered, from any of the shapes a hook hands over: the MCP result
// (`{ content, structuredContent, isError }`), its `content` list alone (Claude Code), or the
// payload itself. `null` for a refusal (`isError`, or the `{ code, message }` a refusal carries):
// a call this server refused touched nothing.
export function toolPayload(response: unknown): Record<string, unknown> | null {
  const value = asJson(response);
  let payload: unknown = value;
  if (isRecord(value) && value.isError === true) return null;
  if (isRecord(value) && isRecord(value.structuredContent)) {
    payload = value.structuredContent;
  } else if (isRecord(value) && Array.isArray(value.content)) {
    payload = textOf(value.content);
  } else if (Array.isArray(value)) {
    payload = textOf(value);
  }
  if (!isRecord(payload)) return null;
  // NOTE: a refusal's payload is `{ ...extra, code, message }` (`errorResult` in mcp.server.ts); no
  // answer of a tool that succeeded carries both at its top level.
  if (typeof payload.code === "string" && typeof payload.message === "string") {
    return null;
  }
  return payload;
}

function textOf(content: unknown[]): unknown {
  for (const item of content) {
    if (
      isRecord(item) &&
      item.type === "text" &&
      typeof item.text === "string"
    ) {
      return asJson(item.text);
    }
  }
  return undefined;
}

function numberOf(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return BigInt(value);
  }
  // NOTE: `#12` as well as `12`, as every tool's id argument takes it (`toolId`).
  if (typeof value === "string") return parseId(value.trim().replace(/^#/, ""));
  return null;
}

// NOTE: the task numbers one tool call named: from its arguments for a tool that takes them, from
// its answer for one that creates the task. A call that failed names none.
export function taskNumbersOf(
  tool: LinkableTool,
  input: unknown,
  response: unknown,
  max: number,
): bigint[] {
  const payload = toolPayload(response);
  const responded = response !== undefined && asJson(response) !== undefined;
  if (responded && payload === null) return [];
  const numbers: bigint[] = [];
  const args = asJson(input);
  if (isRecord(args)) {
    if (tool.taskId) {
      const one = numberOf(args.taskId);
      if (one !== null) numbers.push(one);
    }
    if (tool.taskIds && Array.isArray(args.taskIds)) {
      for (const raw of args.taskIds) {
        const one = numberOf(raw);
        if (one !== null) numbers.push(one);
      }
    }
  }
  // NOTE: task_create answers { task } since fazer-ai/projects#1239; { created } is a client of an
  // older server that still reports it.
  const made =
    payload && (isRecord(payload.task) ? payload.task : payload.created);
  if (tool.createdTask && isRecord(made)) {
    const created = numberOf(made.id);
    if (created !== null) numbers.push(created);
  }
  return [...new Set(numbers)].slice(0, max);
}
