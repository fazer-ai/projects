import { beforeEach, describe, expect, test } from "bun:test";
import type { Principal } from "@/api/lib/auth";
import {
  mockFindMany,
  mockIdempotencyCreate,
  mockLabelFindMany,
  mockProjectFindFirst,
  mockTaskCount,
  mockTaskCreate,
  mockTaskFindFirst,
  mockTaskUpdate,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { callTool, listTools } = await import("@/api/features/mcp/mcp.server");
const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");
const { McpToolError } = await import("@/api/features/mcp/tools/define");
const { idsOfHandles, idsOfLabelTitles, mergeIdSets, oneOf, toolId } =
  await import("@/api/features/mcp/tools/args");

const principal = (scopes: Principal["scopes"]): Principal => ({
  user: {
    id: mockUser.id,
    handle: mockUser.handle,
    name: mockUser.name,
    email: mockUser.email,
    kind: mockUser.kind,
    role: mockUser.role,
    timezone: "America/Sao_Paulo",
    ownerId: null,
    googlePictureUrl: null,
    photoId: null,
  },
  via: "MCP",
  scopes,
  keyId: 10n,
  orgId: 1n,
});

const call = (
  name: string,
  args: Record<string, unknown>,
  scopes: Principal["scopes"] = ["read", "write"],
) => callTool(MCP_TOOLS, name, args, principal(scopes));

const errorOf = (result: Awaited<ReturnType<typeof callTool>>) => {
  expect(result.isError).toBe(true);
  return result.structuredContent as { code: string; message: string };
};

// NOTE: fazer-ai/projects#654. The bug report tools whose `confirm` is the template's preview switch:
// without it the call answers the record it would store and stores nothing, so it is no gate on a
// destructive write and carries no `destructiveHint`.
const PREVIEW_CONFIRM = [
  "bug_report_create",
  "bug_report_reply",
  "bug_report_admin_reply",
];

describe("the domain tools", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("exactly project_archive, project_merge, task_delete and attachment_delete demand confirm, and they are the destructive ones", () => {
    const listed = listTools(MCP_TOOLS);
    const withConfirm = listed
      .filter((tool) =>
        Object.hasOwn(
          (tool.inputSchema as { properties: object }).properties,
          "confirm",
        ),
      )
      .map((tool) => tool.name)
      .filter((name) => !PREVIEW_CONFIRM.includes(name));
    expect(withConfirm).toEqual([
      "organization_agent_instructions_set",
      "project_archive",
      "project_merge",
      "project_delete",
      "task_delete",
      "task_purge",
      "attachment_delete",
      "saved_view_delete",
      "webhook_secret_replace",
      "webhook_delete",
      "label_delete",
      "workflow_delete",
      // NOTE: fazer-ai/projects#979: it e-mails every member, which nothing takes back.
      "personal_export_request_send",
      // NOTE: fazer-ai/projects#969 and #949: an import writes into the organization, and its undo
      // trashes what it wrote.
      "import_apply",
      "import_undo",
      // NOTE: fazer-ai/projects#654. A report, and a destination with its deliveries, go for good.
      "bug_report_delete",
      "bug_report_destination_delete",
      // NOTE: fazer-ai/projects#887 (Codex r3 on #895). The members' unsent offline changes do not
      // come back with a reactivation.
      "operator_organization_suspend",
      // NOTE: fazer-ai/projects#1053. Nothing turns a verified account back into a pending one.
      "operator_pending_account_verify",
      // NOTE: fazer-ai/projects#1032. A refused pending account goes for good.
      "operator_pending_account_reject",
    ]);
    expect(
      listed
        .filter((tool) => tool.annotations?.destructiveHint)
        .map((tool) => tool.name),
    ).toEqual(withConfirm);
  });

  test("every tool publishes a closed object schema and a description, and every write takes an idempotencyKey", () => {
    for (const tool of listTools(MCP_TOOLS)) {
      const schema = tool.inputSchema as {
        type: string;
        additionalProperties: boolean;
        properties: object;
      };
      // NOTE: only the session hook's tool is open, so a newer plugin's hook keeps working against a
      // server rolled back past one of its fields (fazer-ai/projects#1121).
      const open =
        tool.name === "agent_session_touch" ||
        tool.name === "agent_session_news";
      expect(
        `${tool.name}: ${schema.type} ${schema.additionalProperties}`,
      ).toBe(`${tool.name}: object ${open}`);
      expect(tool.description?.length ?? 0).toBeGreaterThan(40);
      // NOTE: the ledger's argument follows the runner's mode, not the published hint: a
      // `writesAsRead` tool (the session touch, fazer-ai/projects#1033) is announced as writing
      // but runs outside the ledger.
      const registered = MCP_TOOLS.find((entry) => entry.name === tool.name);
      const isWrite = registered?.mode === "write";
      expect(tool.annotations?.readOnlyHint).toBe(
        !(isWrite || registered?.writesAsRead === true),
      );
      expect(
        `${tool.name}: ${Object.hasOwn(schema.properties, "idempotencyKey")}`,
      ).toBe(`${tool.name}: ${isWrite}`);
    }
  });

  test("a read-only key is refused every write tool before anything is read or written", async () => {
    // NOTE: a tool of a feature switched off (the bug reports' by default) is no tool at all here.
    const writes = MCP_TOOLS.filter(
      (tool) =>
        tool.mode === "write" &&
        typeof tool.scope === "string" &&
        (tool.enabled?.() ?? true),
    );
    expect(writes.map((tool) => tool.name)).toEqual([
      "organization_agent_instructions_set",
      "organization_deletion_cancel",
      "profile_update",
      "owner_profile_update",
      "account_deletion_cancel",
      "project_create",
      "project_update",
      "project_move",
      "project_archive",
      "project_unarchive",
      "project_merge",
      "project_delete",
      "task_create",
      "task_update",
      "task_checklist_toggle",
      "task_complete",
      "task_reopen",
      "task_move",
      "task_merge",
      "task_unmerge",
      "task_delete",
      "task_restore",
      "task_purge",
      "task_comment",
      "project_comment",
      "comment_update",
      "comment_checklist_toggle",
      "comment_delete",
      "comment_react",
      "task_link",
      "task_unlink",
      "task_subscribe",
      "project_subscribe",
      "attachment_upload_begin",
      "attachment_upload_complete",
      "attachment_upload",
      "attachment_delete",
      "attachment_restore",
      "task_recurrence_set",
      "task_recurrence_remove",
      "task_reminder_add",
      "task_reminder_remove",
      "task_reminder_update",
      "agent_session_remove",
      "task_review_request",
      "task_review_approve",
      "task_review_request_changes",
      "task_review_cancel",
      "task_review_nudge",
      "saved_view_create",
      "saved_view_update",
      "saved_view_delete",
      "webhook_create",
      "webhook_update",
      "webhook_secret_replace",
      "webhook_delete",
      "webhook_redeliver",
      "label_create",
      "label_update",
      "label_delete",
      "workflow_create",
      "workflow_update",
      "project_set_workflow",
      "workflow_delete",
      "notifications_read",
      "notifications_unread",
      "notifications_archive",
      "notification_preferences_update",
      "personal_export_request_send",
      "operator_organization_suspend",
      "operator_organization_reactivate",
      "operator_pending_account_verify",
      "operator_pending_account_reject",
      "operator_user_organization_limit_set",
    ]);
    for (const tool of writes) {
      const error = errorOf(await call(tool.name, {}, ["read"]));
      expect(`${tool.name}: ${error.code}`).toBe(`${tool.name}: forbidden`);
    }
    expect(mockIdempotencyCreate).not.toHaveBeenCalled();
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockTaskFindFirst).not.toHaveBeenCalled();
    expect(mockTaskCount).not.toHaveBeenCalled();
  });

  test("archive, merge and delete without confirm: true are refused before the target is even looked up", async () => {
    for (const [name, args] of [
      ["project_archive", { projectId: "5" }],
      ["project_merge", { projectId: "5", intoId: 6 }],
      ["task_delete", { taskId: "#12" }],
      ["task_delete", { taskId: "#12", confirm: false }],
    ] as const) {
      const error = errorOf(await call(name, args));
      expect(`${name}: ${error.code}`).toBe(`${name}: confirmation_required`);
    }
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockTaskCount).not.toHaveBeenCalled();
    expect(mockTaskFindFirst).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  test("each confirm-gated tool says what undoes it, and only the final ones say nothing does (#466)", () => {
    const undo: Record<string, RegExp> = {
      task_delete: /trash.*task_restore.*30 days/,
      organization_agent_instructions_set: /text in `before`/,
      attachment_delete: /attachment_restore.*7 days/,
      project_archive: /unarchive/,
      task_purge: /cannot be undone/,
      project_merge: /cannot be undone/,
      label_delete: /cannot be undone/,
      project_delete: /cannot be undone/,
      saved_view_delete: /cannot be undone/,
      webhook_secret_replace: /cannot be undone.*old secret stops signing/,
      webhook_delete: /cannot be undone.*another secret/,
      workflow_delete: /cannot be undone/,
      import_apply: /import_undo.*trash.*for good/,
      import_undo: /30 days.*do not/,
      personal_export_request_send: /cannot be undone.*24 hours/,
      bug_report_delete: /Nothing brings a deleted report back/,
      bug_report_destination_delete: /new webhook secret/,
      operator_organization_suspend:
        /operator_organization_reactivate.*offline.*do not come back/,
      operator_pending_account_reject: /nothing brings the account back/,
      operator_pending_account_verify: /nothing turns a verified account back/,
    };
    const listed = listTools(MCP_TOOLS).filter(
      (tool) =>
        "confirm" in (tool.inputSchema.properties ?? {}) &&
        !PREVIEW_CONFIRM.includes(tool.name),
    );
    expect(listed.map((tool) => tool.name).sort()).toEqual(
      Object.keys(undo).sort(),
    );
    for (const tool of listed) {
      const confirm = tool.inputSchema.properties?.confirm as {
        description: string;
      };
      expect(
        `${tool.name}: ${undo[tool.name]?.test(confirm.description)}`,
      ).toBe(`${tool.name}: true`);
      if (
        ![
          "task_purge",
          "project_merge",
          "label_delete",
          "project_delete",
          "saved_view_delete",
          "webhook_secret_replace",
          "webhook_delete",
          "workflow_delete",
          "personal_export_request_send",
        ].includes(tool.name)
      )
        expect(`${tool.name}: ${confirm.description}`).not.toMatch(
          /cannot be undone/,
        );
    }
  });

  test("the confirmation refusal does not call every confirm-gated tool irreversible (#466)", async () => {
    const error = errorOf(await call("task_delete", { taskId: "#12" }));
    expect(error.code).toBe("confirmation_required");
    expect(error.message).toContain("confirm: true");
    expect(error.message).not.toMatch(/cannot be undone/);
  });

  test("an id is a JSON integer, a digit string or #123, and nothing looser", async () => {
    for (const taskId of ["12a", "", "-1", 0, 1.5, "#", "##12"]) {
      const error = errorOf(await call("task_get", { taskId }, ["read"]));
      expect(`${JSON.stringify(taskId)}: ${error.code}`).toBe(
        `${JSON.stringify(taskId)}: invalid_arguments`,
      );
    }
    expect(mockTaskFindFirst).not.toHaveBeenCalled();
  });

  test("task_create refuses due and dueAt together, naming both, and creates nothing", async () => {
    const error = errorOf(
      await call("task_create", {
        title: "x",
        due: "amanhã",
        dueAt: "2026-09-24",
      }),
    );
    expect(error.code).toBe("invalid_arguments");
    expect(error.message).toContain("due, dueAt");
    expect(mockTaskCreate).not.toHaveBeenCalled();
  });

  test("task_update refuses a handle nobody has, by name, and changes nothing", async () => {
    mockTaskCount.mockResolvedValue(1);
    mockTaskFindFirst.mockResolvedValue(null as never);
    mockFindMany.mockResolvedValue([] as never);
    const error = errorOf(
      await call("task_update", {
        taskId: 12,
        addAssigneeHandles: ["@ghost"],
      }),
    );
    expect(error).toMatchObject({ code: "unprocessable" });
    expect(error.message).toContain("@ghost");
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  test("task_recurrence_preview takes a task or a rule, not both", async () => {
    const error = errorOf(
      await call("task_recurrence_preview", { taskId: 1, spec: "daily" }, [
        "read",
      ]),
    );
    expect(error.code).toBe("invalid_arguments");
    expect(error.message).toContain("spec");
    expect(mockTaskFindFirst).not.toHaveBeenCalled();
  });

  test("tasks_search answers a filter it cannot read with the node that is wrong", async () => {
    const error = errorOf(
      await call(
        "tasks_search",
        { filter: { and: [{ field: "nope", op: "eq", value: 1 }] } },
        ["read"],
      ),
    );
    expect(error.code).toBe("unprocessable");
    expect(error.message).toContain("/filter/and/0");
    const tz = errorOf(
      await call("views_today", { tz: "Mars/Olympus" }, ["read"]),
    );
    expect(tz.code).toBe("unprocessable");
    expect(tz.message).toContain("/tz");
  });
});

describe("the argument helpers", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test('toolId reads 12, "12" and "#12" alike, and null past the bigint ceiling', () => {
    expect(toolId(12)).toBe(12n);
    expect(toolId("12")).toBe(12n);
    expect(toolId("#12")).toBe(12n);
    expect(toolId("9223372036854775808")).toBeNull();
  });

  test("oneOf takes either spelling, keeps null as a value and refuses both", () => {
    expect(oneOf(["due", "dueAt"], undefined, "amanhã")).toBe("amanhã");
    expect(oneOf(["due", "dueAt"], null, undefined)).toBeNull();
    expect(oneOf(["due", "dueAt"], undefined, undefined)).toBeUndefined();
    expect(() => oneOf(["due", "dueAt"], "hoje", null)).toThrow(McpToolError);
  });

  test("mergeIdSets is undefined when no set was given and a union without repeats otherwise", () => {
    expect(mergeIdSets(undefined, undefined)).toBeUndefined();
    expect(mergeIdSets([1n, 2n], undefined, [2n, 3n])).toEqual([1n, 2n, 3n]);
    expect(mergeIdSets([], undefined)).toEqual([]);
  });

  test("idsOfHandles reads @handle and handle without case, in one query, in the order given", async () => {
    mockFindMany.mockResolvedValue([
      { id: 3n, handle: "nicolli" },
      { id: 2n, handle: "lucas" },
    ] as never);
    expect(await idsOfHandles(["@Lucas", " nicolli "])).toEqual([2n, 3n]);
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    expect(mockFindMany.mock.calls[0]?.[0]).toMatchObject({
      where: { handle: { in: ["lucas", "nicolli"] } },
    });
    expect(await idsOfHandles(undefined)).toBeUndefined();
  });

  test("idsOfLabelTitles matches titles without case and never creates one", async () => {
    mockLabelFindMany.mockResolvedValue([
      { id: 5n, title: "Urgente" },
      { id: 6n, title: "cliente" },
    ] as never);
    expect(await idsOfLabelTitles(["urgente", "Cliente "], 1n)).toEqual([
      5n,
      6n,
    ]);
    expect(mockLabelFindMany.mock.calls[0]?.[0]).toMatchObject({
      where: { orgId: 1n },
    });
    const refused = idsOfLabelTitles(["urgente", "typo"], 1n);
    await expect(refused).rejects.toBeInstanceOf(McpToolError);
    await expect(refused).rejects.toThrow('"typo"');
  });
});
