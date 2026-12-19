import { api } from "./principals";

// NOTE: JSON-RPC over the MCP transport of the real app, the way a client speaks it: POST with both
// media types in `Accept` (the Streamable HTTP transport refuses a POST that does not accept both)
// and the key in a Bearer header. Every call is a fresh HTTP request, which is exactly what a
// stateless server sees from Claude Code.

export interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

let nextId = 1;

export function mcpRequest(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return api("/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

export async function rpc(
  token: string,
  method: string,
  params?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await mcpRequest(
    { jsonrpc: "2.0", id: nextId++, method, params },
    { Authorization: `Bearer ${token}` },
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

export async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  const { status, body } = await rpc(token, "tools/call", {
    name,
    arguments: args,
  });
  if (status !== 200 || !body.result) {
    throw new Error(
      `tools/call ${name} failed: ${status} ${JSON.stringify(body)}`,
    );
  }
  return body.result as ToolResult;
}

// NOTE: The structured half of a successful result, after checking that the text half says the
// same thing: a client that reads only `content` (older ones do) must see the same payload.
export async function toolData<T = Record<string, unknown>>(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const result = await callTool(token, name, args);
  if (result.isError) {
    throw new Error(`${name} returned an error: ${JSON.stringify(result)}`);
  }
  const text = result.content.find((c) => c.type === "text")?.text ?? "";
  const structured = result.structuredContent;
  if (JSON.stringify(JSON.parse(text)) !== JSON.stringify(structured)) {
    throw new Error(`${name}: text and structuredContent disagree`);
  }
  return structured as T;
}

export async function toolError(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ code: string; message: string }> {
  const result = await callTool(token, name, args);
  if (!result.isError) {
    throw new Error(`${name} did not fail: ${JSON.stringify(result)}`);
  }
  return result.structuredContent as { code: string; message: string };
}

// NOTE: fazer-ai/projects#1239. What a REST answer reads as through MCP's task_get and comment
// writes, which leave out every avatarUrl: for comparing the two transports.
export function withoutAvatars<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, item) =>
      key === "avatarUrl" ? undefined : item,
    ),
  ) as T;
}
