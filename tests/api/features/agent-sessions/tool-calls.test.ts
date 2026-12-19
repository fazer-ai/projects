import { describe, expect, test } from "bun:test";
import {
  bareToolName,
  type LinkableTool,
  taskNumbersOf,
  toolPayload,
} from "@/api/features/agent-sessions/tool-calls";

// NOTE: fazer-ai/projects#1033. What a client's PostToolUse hook hands over, in the two shapes
// measured: Claude Code sends JSON text (the result's `content` list as the response), Codex objects
// (the whole MCP result).

const UPDATE: LinkableTool = {
  mode: "write",
  scope: "write",
  taskId: true,
  taskIds: false,
  createdTask: false,
};
const MOVE: LinkableTool = {
  mode: "write",
  scope: "write",
  taskId: false,
  taskIds: true,
  createdTask: false,
};
const CREATE: LinkableTool = {
  mode: "write",
  scope: "write",
  taskId: false,
  taskIds: false,
  createdTask: true,
};

const claudeAnswer = (payload: unknown) =>
  JSON.stringify([{ type: "text", text: JSON.stringify(payload) }]);
const codexAnswer = (payload: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(payload) }],
  structuredContent: payload,
  ...(isError ? { isError: true } : {}),
});

describe("reading a hooked tool call", () => {
  test("the tool's own name, whatever the server was named", () => {
    expect(bareToolName("mcp__projects__task_update")).toBe("task_update");
    expect(bareToolName("mcp__plugin_fz_projects__task_get")).toBe("task_get");
    expect(bareToolName("task_get")).toBe("task_get");
  });

  test("the task from the arguments, as text or object, with or without #", () => {
    expect(
      taskNumbersOf(
        UPDATE,
        '{"taskId":"#12"}',
        claudeAnswer({ after: {} }),
        10,
      ),
    ).toEqual([12n]);
    expect(taskNumbersOf(UPDATE, { taskId: 12 }, codexAnswer({}), 10)).toEqual([
      12n,
    ]);
    expect(
      taskNumbersOf(MOVE, { taskIds: ["#3", 4, "3", "x", -1] }, undefined, 10),
    ).toEqual([3n, 4n]);
  });

  test("the created task from task_create's answer, in both shapes", () => {
    const created = { created: { id: "40", title: "Nova" } };
    expect(taskNumbersOf(CREATE, "{}", claudeAnswer(created), 10)).toEqual([
      40n,
    ]);
    expect(taskNumbersOf(CREATE, {}, codexAnswer(created), 10)).toEqual([40n]);
  });

  // NOTE: fazer-ai/projects#1239: task_create answers { task }; { created } stays for a client
  // still talking to an older server.
  test("task_create's answer as { task } links the task too", () => {
    const answer = { task: { id: "41", title: "Nova" } };
    expect(taskNumbersOf(CREATE, "{}", claudeAnswer(answer), 10)).toEqual([
      41n,
    ]);
    expect(taskNumbersOf(CREATE, {}, codexAnswer(answer), 10)).toEqual([41n]);
  });

  test("a refused call names nothing, in both shapes", () => {
    const refusal = { code: "not_found", message: "Task not found" };
    expect(
      taskNumbersOf(UPDATE, { taskId: 12 }, claudeAnswer(refusal), 10),
    ).toEqual([]);
    expect(
      taskNumbersOf(UPDATE, { taskId: 12 }, codexAnswer(refusal, true), 10),
    ).toEqual([]);
    expect(toolPayload(codexAnswer({ created: {} }, true))).toBeNull();
  });

  test("empty or unreadable hook fields name nothing and never throw", () => {
    expect(taskNumbersOf(UPDATE, "", "", 10)).toEqual([]);
    expect(taskNumbersOf(UPDATE, "{not json", "[", 10)).toEqual([]);
    expect(taskNumbersOf(UPDATE, ["#1"], undefined, 10)).toEqual([]);
  });

  test("stops at the cap", () => {
    expect(
      taskNumbersOf(MOVE, { taskIds: ["1", "2", "3"] }, undefined, 2),
    ).toEqual([1n, 2n]);
  });
});
