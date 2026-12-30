import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import type { TaskChange } from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import {
  mockIdempotencyCreate,
  mockIdempotencyFindUnique,
  mockIdempotencyUpdateMany,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { ProEditionError, RequestOrganizationError, ServiceUnavailableError } =
  await import("@/api/lib/errors");

const { callTool, listTools } = await import("@/api/features/mcp/mcp.server");
const { defineTool, McpToolError } = await import(
  "@/api/features/mcp/tools/define"
);
const { encryptJson } = await import("@/api/lib/crypto");
const { setPublisher, TOPICS } = await import(
  "@/api/features/realtime/realtime.service"
);
const { TaskNotFoundError, TaskRuleError } = await import(
  "@/api/features/tasks/tasks/tasks.service"
);
const { ProjectRuleError } = await import(
  "@/api/features/tasks/projects/projects.service"
);
const { LabelTitleTakenError } = await import(
  "@/api/features/tasks/labels/labels.service"
);
const { CommentForbiddenError } = await import(
  "@/api/features/tasks/comments/comments.service"
);
const { RecurrenceRuleError } = await import(
  "@/api/features/tasks/recurrence/recurrence.rules"
);
const { SearchInputError } = await import(
  "@/api/features/tasks/views/views.service"
);

const principal = (scopes: Principal["scopes"]): Principal => ({
  user: {
    id: mockUser.id,
    handle: mockUser.handle,
    name: mockUser.name,
    email: mockUser.email,
    kind: mockUser.kind,
    role: mockUser.role,
    timezone: mockUser.timezone,
    ownerId: null,
    googlePictureUrl: null,
    photoId: null,
  },
  via: "MCP",
  scopes,
  keyId: 10n,
  orgId: 1n,
});

const readHandler = mock(async (args: { n?: number }) => ({
  echoed: args.n ?? null,
}));
const writeHandler = mock(
  async (args: { value: string }, _context?: object) => ({
    before: null,
    after: { value: args.value, id: 7n },
  }),
);
const confirmHandler = mock(async (_args: { id: string }) => ({
  before: {},
  after: null,
}));
const scopedHandler = mock(async () => ({ ok: true }));
const phasedPrepare = mock(async (args: { id: string }) => ({
  id: BigInt(args.id),
  before: { title: "old" },
}));
const phasedHandler = mock(
  async (
    _args: { id: string },
    context: {
      prepared: { id: bigint; before: object };
      changes: TaskChange[];
    },
  ) => {
    context.changes.push({
      taskId: context.prepared.id,
      projectId: 3n,
      action: "updated",
      audience: { orgId: 1n, everyone: true },
    });
    return { before: context.prepared.before, after: { title: "recorded" } };
  },
);
const phasedPresent = mock(
  async (recorded: Record<string, unknown>, _context: object) => ({
    before: recorded.before,
    after: { title: "re-read" },
  }),
);

const TOOLS = [
  defineTool({
    name: "fake_read",
    description: "reads",
    mode: "read",
    scope: "read",
    input: Type.Object({ n: Type.Optional(Type.Integer({ minimum: 1 })) }),
    handler: readHandler,
  }),
  defineTool({
    name: "fake_write",
    description: "writes",
    mode: "write",
    scope: "write",
    input: Type.Object({ value: Type.String({ minLength: 1 }) }),
    handler: writeHandler,
  }),
  defineTool({
    name: "fake_destroy",
    description: "destroys",
    mode: "write",
    scope: "write",
    requiresConfirm: { undo: "Undone by nothing." },
    input: Type.Object({ id: Type.String() }),
    handler: confirmHandler,
  }),
  defineTool({
    name: "fake_phased",
    description: "prepares, writes, presents",
    mode: "write",
    scope: "write",
    input: Type.Object({ id: Type.String() }),
    prepare: phasedPrepare,
    handler: phasedHandler,
    present: phasedPresent,
  }),
  defineTool({
    name: "fake_scoped",
    description: "admin when it names someone else",
    mode: "read",
    scope: (args: { other?: string }) => (args.other ? "admin" : "read"),
    input: Type.Object({ other: Type.Optional(Type.String()) }),
    handler: scopedHandler,
  }),
];

function errorOf(result: Awaited<ReturnType<typeof callTool>>) {
  expect(result.isError).toBe(true);
  const text = (result.content[0] as { text: string }).text;
  expect(JSON.parse(text)).toEqual(result.structuredContent);
  return result.structuredContent as { code: string; message: string };
}

describe("callTool", () => {
  beforeEach(() => {
    resetPrismaMocks();
    for (const handler of [
      readHandler,
      writeHandler,
      confirmHandler,
      scopedHandler,
      phasedPrepare,
      phasedHandler,
      phasedPresent,
    ]) {
      handler.mockClear();
    }
  });

  test("a successful result carries the payload as structuredContent and the same JSON as text, with bigint as a string", async () => {
    const result = await callTool(
      TOOLS,
      "fake_write",
      { value: "x" },
      principal(["read", "write"]),
    );
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      before: null,
      after: { value: "x", id: "7" },
    });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(
      result.structuredContent,
    );
  });

  test("an unknown tool is an error result, not a protocol exception", async () => {
    const error = errorOf(
      await callTool(TOOLS, "nope", {}, principal(["read"])),
    );
    expect(error.code).toBe("unknown_tool");
    expect(error.message).toContain("nope");
  });

  test("arguments that do not match the schema are refused before the handler runs", async () => {
    for (const args of [{ n: "3" }, { n: 0 }, { n: 1, extra: true }]) {
      const error = errorOf(
        await callTool(TOOLS, "fake_read", args, principal(["read"])),
      );
      expect(error.code).toBe("invalid_arguments");
    }
    expect(readHandler).not.toHaveBeenCalled();
    const ok = await callTool(
      TOOLS,
      "fake_read",
      undefined,
      principal(["read"]),
    );
    expect(ok.structuredContent).toEqual({ echoed: null });
  });

  test("a key without the tool's scope gets forbidden and the handler never runs", async () => {
    const error = errorOf(
      await callTool(TOOLS, "fake_write", { value: "x" }, principal(["read"])),
    );
    expect(error.code).toBe("forbidden");
    expect(error.message).toContain("write");
    expect(writeHandler).not.toHaveBeenCalled();
    expect(mockIdempotencyCreate).not.toHaveBeenCalled();
  });

  test("a scope that depends on the arguments is checked against those arguments", async () => {
    const own = await callTool(TOOLS, "fake_scoped", {}, principal(["read"]));
    expect(own.isError).toBeUndefined();
    const other = errorOf(
      await callTool(
        TOOLS,
        "fake_scoped",
        { other: "ops-bot" },
        principal(["read", "write"]),
      ),
    );
    expect(other.code).toBe("forbidden");
    expect(scopedHandler).toHaveBeenCalledTimes(1);
    const admin = await callTool(
      TOOLS,
      "fake_scoped",
      { other: "ops-bot" },
      principal(["admin"]),
    );
    expect(admin.isError).toBeUndefined();
  });

  test("a destructive tool without confirm: true is refused without running; with it, it runs", async () => {
    const write = principal(["read", "write"]);
    for (const args of [{ id: "1" }, { id: "1", confirm: false }]) {
      const error = errorOf(await callTool(TOOLS, "fake_destroy", args, write));
      expect(error.code).toBe("confirmation_required");
    }
    expect(confirmHandler).not.toHaveBeenCalled();
    const done = await callTool(
      TOOLS,
      "fake_destroy",
      { id: "1", confirm: true },
      write,
    );
    expect(done.isError).toBeUndefined();
    expect(confirmHandler).toHaveBeenCalledTimes(1);
    // NOTE: the handler sees its own arguments, not the transport's.
    expect(confirmHandler.mock.calls[0]?.[0]).toEqual({ id: "1" });
  });

  test("a domain refusal thrown by the handler keeps its code and message", async () => {
    writeHandler.mockImplementationOnce(async () => {
      throw new McpToolError("not_found", "Task not found");
    });
    const error = errorOf(
      await callTool(
        TOOLS,
        "fake_write",
        { value: "x" },
        principal(["read", "write"]),
      ),
    );
    expect(error).toEqual({ code: "not_found", message: "Task not found" });
  });

  test("an unexpected failure is an internal error that does not repeat the exception's message", async () => {
    readHandler.mockImplementationOnce(async () => {
      throw new Error("postgres://user:secret@db/projects exploded");
    });
    const error = errorOf(
      await callTool(TOOLS, "fake_read", {}, principal(["read"])),
    );
    expect(error.code).toBe("internal");
    expect(error.message).not.toContain("secret");
  });

  test("a feature the edition does not carry is refused as pro_edition, not as an internal error", async () => {
    readHandler.mockImplementationOnce(async () => {
      throw new ProEditionError();
    });
    const error = errorOf(
      await callTool(TOOLS, "fake_read", {}, principal(["read"])),
    );
    expect(error).toEqual({
      code: "pro_edition",
      message: "Available in the Pro edition",
    });
  });

  // NOTE: Codex r30 on #982. A write that reads the organization's suspension again under its lock
  // refuses as the REST door does, never as an internal error.
  test("an organization suspended after the key was resolved is refused as forbidden, with the reason", async () => {
    readHandler.mockImplementationOnce(async () => {
      throw new RequestOrganizationError(403, "organization_suspended", 1n);
    });
    const error = errorOf(
      await callTool(TOOLS, "fake_read", {}, principal(["read"])),
    );
    expect(error).toEqual({
      code: "forbidden",
      message: "This organization is suspended. Contact support for help.",
      reason: "organization_suspended",
    } as typeof error);
  });

  // NOTE: Codex r31 on #982. The organization hidden by its purge after the key was resolved.
  test("an organization hidden after the key was resolved is refused as not_found, with the reason", async () => {
    readHandler.mockImplementationOnce(async () => {
      throw new RequestOrganizationError(404, "organization_not_found", 1n);
    });
    const error = errorOf(
      await callTool(TOOLS, "fake_read", {}, principal(["read"])),
    );
    expect(error).toEqual({
      code: "not_found",
      message: "Organization not found",
      reason: "organization_not_found",
    } as typeof error);
  });

  test("a transient database failure is reported as unavailable", async () => {
    readHandler.mockImplementationOnce(async () => {
      throw new ServiceUnavailableError();
    });
    const error = errorOf(
      await callTool(TOOLS, "fake_read", {}, principal(["read"])),
    );
    expect(error.code).toBe("unavailable");
  });

  test("a database lost past the auth lookup is reported as unavailable", async () => {
    // NOTE: fazer-ai/projects#38: a raw driver error from inside the tool, not the auth wrapper.
    readHandler.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Database error. Code: `57P01`"), {
        code: "P2039",
        meta: { driverAdapterError: { cause: { originalCode: "57P01" } } },
      });
    });
    const error = errorOf(
      await callTool(TOOLS, "fake_read", {}, principal(["read"])),
    );
    expect(error.code).toBe("unavailable");
  });

  describe("the phases of a write: prepare, the ledger, present, publish", () => {
    const published: Array<{ topic: string; data: string }> = [];
    beforeEach(() => {
      published.length = 0;
      setPublisher((topic, data) => {
        published.push({ topic, data });
      });
    });

    test("a fresh write prepares outside the ledger, hands prepare's result to the handler, presents the recorded payload and publishes its changes after the commit", async () => {
      const result = await callTool(
        TOOLS,
        "fake_phased",
        { id: "12" },
        principal(["read", "write"]),
      );
      expect(result.structuredContent).toEqual({
        before: { title: "old" },
        after: { title: "re-read" },
      });
      expect(phasedPrepare.mock.calls[0]?.[0]).toEqual({ id: "12" });
      expect(phasedHandler.mock.calls[0]?.[1].prepared).toEqual({
        id: 12n,
        before: { title: "old" },
      });
      expect(phasedPresent.mock.calls[0]?.[0]).toEqual({
        before: { title: "old" },
        after: { title: "recorded" },
      });
      expect(published).toEqual([
        {
          topic: TOPICS.tasks(1n),
          data: JSON.stringify({
            type: "tasks.changed",
            taskId: "12",
            projectId: "3",
            action: "updated",
          }),
        },
      ]);
    });

    test("a replay still prepares (the key asking now is reauthorized) and presents, but neither writes nor publishes", async () => {
      const { requestHashOf } = await import("@/api/lib/idempotency");
      mockIdempotencyCreate.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("dup"), { code: "P2002" })),
      );
      mockIdempotencyFindUnique.mockImplementationOnce(() =>
        Promise.resolve({
          requestHash: requestHashOf("MCP", "fake_phased", { id: "12" }),
          responseStatus: 200,
          responseBody: encryptJson({
            before: { title: "old" },
            after: { title: "recorded" },
          }),
          completedAt: new Date(),
        }),
      );
      const result = await callTool(
        TOOLS,
        "fake_phased",
        { id: "12", idempotencyKey: "k1" },
        principal(["read", "write"]),
      );
      expect(phasedPrepare).toHaveBeenCalledTimes(1);
      expect(phasedHandler).not.toHaveBeenCalled();
      expect(phasedPresent).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toEqual({
        before: { title: "old" },
        after: { title: "re-read" },
      });
      expect(result._meta).toEqual({ idempotentReplayed: true });
      expect(published).toEqual([]);
    });

    test("a refusal in prepare never reaches the ledger", async () => {
      phasedPrepare.mockImplementationOnce(async () => {
        throw new TaskNotFoundError("task");
      });
      const error = errorOf(
        await callTool(
          TOOLS,
          "fake_phased",
          { id: "12", idempotencyKey: "k1" },
          principal(["read", "write"]),
        ),
      );
      expect(error).toEqual({ code: "not_found", message: "Task not found" });
      expect(mockIdempotencyCreate).not.toHaveBeenCalled();
      expect(phasedHandler).not.toHaveBeenCalled();
    });

    test("a write whose reservation a retry took over publishes none of its changes and answers what the retry recorded", async () => {
      const { requestHashOf } = await import("@/api/lib/idempotency");
      // NOTE: the handler runs and collects a change, but completing the reservation finds it gone
      // (a retry took it over after the stale timeout): the ledger rolls this run back and replays
      // the retry's recorded answer.
      mockIdempotencyUpdateMany.mockResolvedValueOnce({ count: 0 } as never);
      mockIdempotencyFindUnique.mockResolvedValueOnce({
        requestHash: requestHashOf("MCP", "fake_phased", { id: "12" }),
        responseStatus: 200,
        responseBody: encryptJson({
          before: { title: "old" },
          after: { title: "by the retry" },
        }),
        completedAt: new Date(),
      } as never);
      const result = await callTool(
        TOOLS,
        "fake_phased",
        { id: "12", idempotencyKey: "k1" },
        principal(["read", "write"]),
      );
      expect(phasedHandler).toHaveBeenCalledTimes(1);
      expect(result._meta).toEqual({ idempotentReplayed: true });
      expect(published).toEqual([]);
    });

    test("a write that fails after collecting changes publishes none of them", async () => {
      phasedHandler.mockImplementationOnce(async (_args, context) => {
        context.changes.push({
          taskId: 12n,
          projectId: 3n,
          action: "updated",
          audience: { orgId: 1n, everyone: true },
        });
        throw new TaskRuleError("title_blank");
      });
      const error = errorOf(
        await callTool(
          TOOLS,
          "fake_phased",
          { id: "12" },
          principal(["read", "write"]),
        ),
      );
      expect(error.code).toBe("unprocessable");
      expect(published).toEqual([]);
      expect(phasedPresent).not.toHaveBeenCalled();
    });
  });

  test("domain errors are answered with their REST sentence and the code of their REST status", async () => {
    const cases: Array<[Error, string, string]> = [
      [new TaskNotFoundError("project"), "not_found", "Project not found"],
      [
        new ProjectRuleError("merge_self"),
        "unprocessable",
        "A project cannot be merged into itself",
      ],
      [new LabelTitleTakenError(), "conflict", "A label with this title"],
      [new CommentForbiddenError(), "forbidden", "Only the comment's author"],
      [
        new RecurrenceRuleError("no_recurrence"),
        "not_found",
        "This task has no recurrence",
      ],
      [
        new SearchInputError("invalidSort", "/sort/0/field", "unknown field"),
        "unprocessable",
        "(/sort/0/field): unknown field",
      ],
    ];
    for (const [thrown, code, message] of cases) {
      readHandler.mockImplementationOnce(async () => {
        throw thrown;
      });
      const error = errorOf(
        await callTool(TOOLS, "fake_read", {}, principal(["read"])),
      );
      expect(`${thrown.name}: ${error.code}`).toBe(`${thrown.name}: ${code}`);
      expect(error.message).toContain(message);
    }
  });

  describe("writes go through the idempotency ledger", () => {
    test("without a key the write runs once inside a transaction and the ledger is not touched", async () => {
      await callTool(
        TOOLS,
        "fake_write",
        { value: "x" },
        principal(["read", "write"]),
      );
      expect(writeHandler).toHaveBeenCalledTimes(1);
      expect(mockIdempotencyCreate).not.toHaveBeenCalled();
      // NOTE: the handler was handed the transaction client, so its writes and the ledger commit
      // together.
      const context = writeHandler.mock.calls[0]?.[1] as unknown as {
        client?: unknown;
      };
      expect(context.client).toBeDefined();
    });

    test("with a key the reservation is taken for this principal, and the recorded response is the payload", async () => {
      const result = await callTool(
        TOOLS,
        "fake_write",
        { value: "x", idempotencyKey: "k1" },
        principal(["read", "write"]),
      );
      expect(result.isError).toBeUndefined();
      const reserved = mockIdempotencyCreate.mock.calls[0]?.[0] as {
        data: { principalUserId: bigint; key: string };
      };
      expect(reserved.data.principalUserId).toBe(mockUser.id);
      expect(reserved.data.key).toBe("k1");
      // NOTE: the key itself is not an argument of the tool.
      expect(writeHandler.mock.calls[0]?.[0]).toEqual({ value: "x" });
      const completed = mockIdempotencyUpdateMany.mock.calls[0]?.[0] as {
        data: { responseStatus: number };
      };
      expect(completed.data.responseStatus).toBe(200);
    });

    test("the same key replays the recorded payload without running the handler, flagged in _meta", async () => {
      const { requestHashOf } = await import("@/api/lib/idempotency");
      const recorded = { before: null, after: { value: "x", id: "7" } };
      mockIdempotencyCreate.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("dup"), { code: "P2002" })),
      );
      mockIdempotencyFindUnique.mockImplementationOnce(() =>
        Promise.resolve({
          requestHash: requestHashOf("MCP", "fake_write", { value: "x" }),
          responseStatus: 200,
          responseBody: encryptJson(recorded),
          completedAt: new Date(),
        }),
      );
      const result = await callTool(
        TOOLS,
        "fake_write",
        { value: "x", idempotencyKey: "k1" },
        principal(["read", "write"]),
      );
      expect(writeHandler).not.toHaveBeenCalled();
      expect(result.structuredContent).toEqual(recorded);
      expect(result._meta).toEqual({ idempotentReplayed: true });
    });

    test("the same key for different arguments is unprocessable, and one still running is a conflict", async () => {
      mockIdempotencyCreate.mockImplementation(() =>
        Promise.reject(Object.assign(new Error("dup"), { code: "P2002" })),
      );
      mockIdempotencyFindUnique.mockImplementationOnce(() =>
        Promise.resolve({
          requestHash: "something else",
          responseStatus: 200,
          responseBody: null,
          completedAt: new Date(),
        }),
      );
      const mismatch = errorOf(
        await callTool(
          TOOLS,
          "fake_write",
          { value: "y", idempotencyKey: "k1" },
          principal(["read", "write"]),
        ),
      );
      expect(mismatch.code).toBe("unprocessable");

      const { requestHashOf } = await import("@/api/lib/idempotency");
      mockIdempotencyFindUnique.mockImplementation(() =>
        Promise.resolve({
          requestHash: requestHashOf("MCP", "fake_write", { value: "y" }),
          responseStatus: null,
          responseBody: null,
          completedAt: null,
        }),
      );
      const inFlight = errorOf(
        await callTool(
          TOOLS,
          "fake_write",
          { value: "y", idempotencyKey: "k1" },
          principal(["read", "write"]),
        ),
      );
      expect(inFlight.code).toBe("conflict");
      expect(writeHandler).not.toHaveBeenCalled();
    });

    test("a key the ledger refuses (blank) is unprocessable and nothing runs", async () => {
      const error = errorOf(
        await callTool(
          TOOLS,
          "fake_write",
          { value: "x", idempotencyKey: "   " },
          principal(["read", "write"]),
        ),
      );
      expect(error.code).toBe("unprocessable");
      expect(writeHandler).not.toHaveBeenCalled();
    });
  });
});

describe("listTools", () => {
  test("publishes a JSON Schema per tool, adding idempotencyKey to writes and confirm to destructive ones", () => {
    const listed = listTools(TOOLS);
    expect(listed.map((tool) => tool.name)).toEqual([
      "fake_read",
      "fake_write",
      "fake_destroy",
      "fake_phased",
      "fake_scoped",
    ]);
    const byName = Object.fromEntries(listed.map((tool) => [tool.name, tool]));
    const schemaOf = (name: string) =>
      (byName[name]?.inputSchema ?? {}) as {
        type?: string;
        properties?: object;
        additionalProperties?: boolean;
      };
    const props = (name: string) =>
      Object.keys(schemaOf(name).properties ?? {});
    expect(props("fake_read")).toEqual(["n"]);
    expect(props("fake_write").sort()).toEqual(["idempotencyKey", "value"]);
    expect(props("fake_destroy").sort()).toEqual([
      "confirm",
      "id",
      "idempotencyKey",
    ]);
    expect(schemaOf("fake_read").type).toBe("object");
    expect(schemaOf("fake_read").additionalProperties).toBe(false);
    expect(byName.fake_read?.annotations).toMatchObject({
      readOnlyHint: true,
    });
    expect(byName.fake_write?.annotations).toMatchObject({
      readOnlyHint: false,
    });
    // NOTE: A non-destructive write does not assert `destructiveHint: false` (several MCP writes
    // replace or remove state without needing `confirm`); it leaves the key out so a client falls
    // back to the spec's own conservative default instead of a wrong claim from us.
    expect(byName.fake_write?.annotations).not.toHaveProperty(
      "destructiveHint",
    );
    expect(byName.fake_destroy?.annotations).toMatchObject({
      destructiveHint: true,
    });
    // NOTE: plain JSON, nothing TypeBox-specific survives into what a client receives.
    expect(JSON.parse(JSON.stringify(listed))).toEqual(listed);
  });

  // NOTE: fazer-ai/projects#654 (Codex r3 on #1015). A tool that reaches past the app (an email, a
  // webhook, an issue tracker) says so, and every other keeps `openWorldHint: false`.
  test("openWorldHint is true only for the tools that reach past the app", async () => {
    const { BUG_REPORT_TOOLS } = await import(
      "@/api/features/mcp/tools/bug-reports"
    );
    const open = listTools(BUG_REPORT_TOOLS)
      .filter((tool) => tool.annotations?.openWorldHint === true)
      .map((tool) => tool.name)
      .sort();
    expect(open).toEqual([
      "bug_report_admin_reply",
      "bug_report_admin_update",
      "bug_report_create",
      "bug_report_destination_test",
      "bug_report_issue_create",
      "bug_report_tracker_info",
    ]);
    const fake = defineTool({
      name: "fake_closed",
      description: "x",
      mode: "write",
      scope: "write",
      input: Type.Object({}),
      handler: async () => ({}),
    });
    expect(listTools([fake])[0]?.annotations?.openWorldHint).toBe(false);
  });
});
